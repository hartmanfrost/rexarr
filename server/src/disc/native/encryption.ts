/**
 * Is this source still encrypted? The native backend never decrypts, so an encrypted source is refused with a
 * message that says so, rather than ripped into a file of noise.
 *
 * Blu-ray (AACS): an AACS/ folder beside BDMV/ is only a marker - many decrypted backups keep it - so the
 * content decides. A .m2ts is a run of 6144-byte aligned units of 32 source packets of 192 bytes (a 4-byte
 * TP_extra_header, then a 188-byte transport packet starting 0x47). AACS encrypts each unit after its first
 * 16 bytes and sets the copy_permission_indicator (the top two bits of the first TP_extra_header). So in a
 * clear unit the sync byte 0x47 sits at offset 4 + 192k for every k; in an encrypted one only the first packet
 * keeps it, and the indicator is non-zero. A sample of units from the largest clips, read from a few places in
 * the file (not only its start, which can be clear padding), says which. A unit whose indicator is still set
 * counts as scrambled even when its packets sync: libbluray refuses such a unit without a decryption library,
 * so the rip would fail on it either way.
 *
 * DVD (CSS): VOB sectors are 2048-byte MPEG-2 program stream packs. A scrambled sector has the PES scrambling
 * control bits set (byte 0x14 & 0x30 of the sector, as libdvdcss checks it). Sectors are sampled from the
 * largest title set's VOBs; the menu VOB (VIDEO_TS.VOB) is often clear even on a protected disc and is not used.
 * Only audio / video PES packs are judged: on a navigation, system header or padding pack that byte is not PES
 * flags. Pack and PES headers stay clear on a CSS disc, so FFmpeg demuxes and "rips" one with exit 0 - this
 * check is the only thing that stops a file of noise.
 *
 * Folders are read with plain file reads at a few offsets. Images: DVD sectors are read straight out of the
 * image at the VOBs' extents from its ISO 9660 directory (or, without one, at fixed fractions of the image,
 * which is nearly all VOB); Blu-ray clips through isoRead.ts readIsoFileHead(), so only their start. Never more
 * than a few MiB per source, and never a write.
 *
 * The verdict thresholds (bdVerdict, dvdVerdict): too small a sample is `unknown`; `encrypted` needs at least
 * two scrambled units or sectors and a share that no damaged-but-clear stream reaches (10 % of the units, 1 %
 * of the sectors - a real AACS clip or CSS title is scrambled throughout, a decrypted one not at all).
 *
 * The pure inspectors are unit tested in encryption.test.ts with synthetic buffers.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EncryptionVerdict, IsoEntry, NativeSource, NativeToolsInfo } from './types.js';
import { listIso, readIso9660Directory, readIsoFileHead } from './isoRead.js';
import { ToolError } from './exec.js';

const UNIT = 6144;
const PACKET = 192;
const SECTOR = 2048;
const TIME_LIMIT_MS = 60_000;
/** Per Blu-ray folder clip: four reads of 32 aligned units (192 KiB each), from the three largest clips. */
const BD_READ_UNITS = 32;
const BD_CLIPS = 3;
const BD_POSITIONS = [0, 0.25, 0.5, 0.75];
/** Per Blu-ray image clip: its first 1 MiB (168 units), from the two largest clips. */
const BD_ISO_HEAD_BYTES = 168 * UNIT;
const BD_ISO_CLIPS = 2;
/** DVD: eight reads of 64 sectors (128 KiB) spread over the largest title set. */
const DVD_READ_SECTORS = 64;
const DVD_POSITIONS = 8;
/** Folders beside BDMV/ that say something about the disc's protection or where it came from. */
const MARKERS = ['AACS', 'BDSVM', 'MAKEMKV'];

/**
 * Aligned units in a buffer that starts at a unit boundary: how many were looked at, how many are clear (every
 * packet syncs, indicator zero) and how many scrambled (first packet syncs, the indicator is set or the rest do
 * not sync). Units that are neither - not transport stream at all - count in neither.
 */
export function inspectBdUnits(buf: Buffer): { units: number; clear: number; scrambled: number } {
  const units = Math.floor(buf.length / UNIT);
  let clear = 0;
  let scrambled = 0;
  for (let u = 0; u < units; u++) {
    const base = u * UNIT;
    if (buf[base + 4] !== 0x47) continue;
    const cpi = buf[base] >> 6;
    let synced = 0;
    for (let k = 1; k < 32; k++) if (buf[base + 4 + k * PACKET] === 0x47) synced++;
    if (cpi === 0 && synced === 31) clear++;
    // encrypted payload syncs by chance (1 in 256); a mostly-syncing unit with a clear indicator is a damaged
    // clear unit, and counts in neither
    else if (cpi !== 0 || synced < 16) scrambled++;
  }
  return { units, clear, scrambled };
}

/** 2048-byte sectors of a VOB: how many start with a pack header, and how many of those are scrambled. */
export function inspectDvdSectors(buf: Buffer): { sectors: number; packs: number; scrambled: number } {
  const sectors = Math.floor(buf.length / SECTOR);
  let packs = 0;
  let scrambled = 0;
  for (let s = 0; s < sectors; s++) {
    const b = s * SECTOR;
    // MPEG-2 pack header: 00 00 01 BA, then '01' marker bits; 14 bytes plus its stuffing
    if (buf[b] !== 0 || buf[b + 1] !== 0 || buf[b + 2] !== 1 || buf[b + 3] !== 0xba) continue;
    packs++;
    if ((buf[b + 4] & 0xc0) !== 0x40) continue;
    const pes = b + 14 + (buf[b + 13] & 0x07);
    if (buf[pes] !== 0 || buf[pes + 1] !== 0 || buf[pes + 2] !== 1) continue;
    const sid = buf[pes + 3];
    // video (E0-EF), MPEG audio (C0-DF), private stream 1 (AC-3, DTS, LPCM, subpictures); not the system
    // header (BB), padding (BE) or the navigation packets (BF)
    const av = (sid >= 0xe0 && sid <= 0xef) || (sid >= 0xc0 && sid <= 0xdf) || sid === 0xbd;
    if (!av) continue;
    const flags = buf[pes + 6];
    if ((flags & 0xc0) === 0x80 && (flags & 0x30) !== 0) scrambled++;
  }
  return { sectors, packs, scrambled };
}

const markerText = (markers: string[]) => (markers.length ? `${markers.map((m) => `${m}/`).join(', ')} present; ` : '');

/** The Blu-ray verdict from the units sampled in `where` (clip names), with the thresholds from the head of this file. */
export function bdVerdict(t: { clear: number; scrambled: number }, markers: string[], where: string): EncryptionVerdict {
  const examined = t.clear + t.scrambled;
  const bdplus = markers.includes('BDSVM') ? '; BD+ (BDSVM/) is there too, and whether its stream fixes were applied cannot be checked' : '';
  if (examined < 4) return { state: 'unknown', markers, detail: `${markerText(markers)}only ${examined} transport stream units could be sampled${where ? ` in ${where}` : ''}` };
  const detail = `${markerText(markers)}${t.scrambled} of ${examined} aligned units scrambled in ${where}`;
  if (t.scrambled >= 2 && t.scrambled * 10 >= examined) return { state: 'encrypted', scheme: 'aacs', markers, detail };
  return { state: 'clear', markers, detail: detail + bdplus };
}

/** The DVD verdict from the sectors sampled in `where` (the title set). */
export function dvdVerdict(t: { packs: number; scrambled: number }, markers: string[], where: string): EncryptionVerdict {
  if (t.packs < 8) return { state: 'unknown', markers, detail: `${markerText(markers)}only ${t.packs} program stream packs could be sampled${where ? ` in ${where}` : ''}` };
  const detail = `${markerText(markers)}${t.scrambled} of ${t.packs} sampled sectors CSS-scrambled in ${where}`;
  if (t.scrambled >= 2 && t.scrambled * 100 >= t.packs) return { state: 'encrypted', scheme: 'css', markers, detail };
  return { state: 'clear', markers, detail };
}

function unknown(markers: string[], why: string): EncryptionVerdict {
  return { state: 'unknown', markers, detail: `${markerText(markers)}${why}` };
}

function cancelled(): ToolError {
  return new ToolError('The encryption check was cancelled', 'aborted');
}

/** A child of `dir` by name, whatever its case (async, so a slow share does not hold the event loop). */
async function findChild(dir: string, name: string): Promise<string | null> {
  try {
    const hit = (await fs.promises.readdir(dir)).find((e) => e.toLowerCase() === name.toLowerCase());
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

/** Offsets spread over `size`, aligned down to `align`, each leaving room for `chunk` bytes where it can. */
function spread(size: number, fractions: number[], align: number, chunk: number): number[] {
  const last = Math.max(0, Math.floor((size - chunk) / align) * align);
  return [...new Set(fractions.map((f) => Math.min(Math.floor((size * f) / align) * align, last)))];
}

/** Read `length` bytes at `offset` of an open file, or fewer at its end. */
async function readAt(fh: fs.promises.FileHandle, offset: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, offset);
  return buf.subarray(0, bytesRead);
}

/** What the sampling has found so far, so a verdict given at the time limit still carries the markers. */
interface Progress {
  markers: string[];
}

async function sampleBlurayFolder(root: string, seen: Progress, signal: AbortSignal): Promise<EncryptionVerdict> {
  for (const m of MARKERS) if (await findChild(root, m)) seen.markers.push(m);
  const bdmv = await findChild(root, 'BDMV');
  const stream = bdmv && (await findChild(bdmv, 'STREAM'));
  if (!stream) return unknown(seen.markers, 'there is no BDMV/STREAM folder to sample');
  const clips: { file: string; size: number }[] = [];
  for (const name of await fs.promises.readdir(stream)) {
    if (!/\.m2ts$/i.test(name)) continue;
    const file = path.join(stream, name);
    // a FIFO or a device would block the read for ever; only plain files are opened
    const st = await fs.promises.stat(file).catch(() => null);
    if (st?.isFile() && st.size >= UNIT) clips.push({ file, size: st.size });
  }
  if (!clips.length) return unknown(seen.markers, 'BDMV/STREAM holds no clips to sample');
  clips.sort((a, b) => b.size - a.size);
  const total = { clear: 0, scrambled: 0 };
  const names: string[] = [];
  for (const clip of clips.slice(0, BD_CLIPS)) {
    if (signal.aborted) break;
    const fh = await fs.promises.open(clip.file, 'r');
    try {
      for (const at of spread(clip.size, BD_POSITIONS, UNIT, BD_READ_UNITS * UNIT)) {
        if (signal.aborted) break;
        const r = inspectBdUnits(await readAt(fh, at, BD_READ_UNITS * UNIT));
        total.clear += r.clear;
        total.scrambled += r.scrambled;
      }
    } finally {
      await fh.close();
    }
    names.push(path.basename(clip.file));
  }
  return bdVerdict(total, seen.markers, names.join(', '));
}

async function sampleBlurayIso(iso: string, tools: NativeToolsInfo, seen: Progress, signal: AbortSignal): Promise<EncryptionVerdict> {
  let entries: IsoEntry[];
  try {
    entries = await listIso(iso, tools, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    return unknown(seen.markers, `the image could not be listed (${(err as Error).message})`);
  }
  for (const m of MARKERS) if (entries.some((e) => e.dir && e.path.toLowerCase() === m.toLowerCase())) seen.markers.push(m);
  const clips = entries.filter((e) => !e.dir && e.size >= UNIT && /^bdmv\/stream\/[^/]+\.m2ts$/i.test(e.path)).sort((a, b) => b.size - a.size);
  if (!clips.length) return unknown(seen.markers, 'the image holds no BDMV/STREAM clips to sample');
  const total = { clear: 0, scrambled: 0 };
  const names: string[] = [];
  for (const clip of clips.slice(0, BD_ISO_CLIPS)) {
    if (signal.aborted) break;
    let head: Buffer;
    try {
      head = await readIsoFileHead(iso, clip.path, Math.min(BD_ISO_HEAD_BYTES, clip.size), tools, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      continue;
    }
    if (!head.length) continue;
    const r = inspectBdUnits(head);
    total.clear += r.clear;
    total.scrambled += r.scrambled;
    names.push(`the start of ${path.basename(clip.path)}`);
  }
  if (!names.length) return unknown(seen.markers, 'no clip could be read out of the image');
  return bdVerdict(total, seen.markers, names.join(', '));
}

/** One title set's VOBs (VTS_nn_1.VOB ...) in order, as segments of one stream. */
interface VobSet {
  vts: string;
  parts: { name: string; size: number; at: number }[];
  size: number;
}

/** The title set with the most VOB data, from (name, size, where its bytes start) triples. Pure. */
export function largestTitleSet(files: { name: string; size: number; at: number }[]): VobSet | null {
  const sets = new Map<string, VobSet>();
  for (const f of files) {
    const m = /^VTS_(\d{2})_([1-9])\.VOB$/i.exec(f.name);
    if (!m || f.size < SECTOR) continue;
    const s = sets.get(m[1]) ?? { vts: m[1], parts: [], size: 0 };
    s.parts.push(f);
    s.size += f.size;
    sets.set(m[1], s);
  }
  const best = [...sets.values()].sort((a, b) => b.size - a.size)[0];
  if (!best) return null;
  best.parts.sort((a, b) => a.name.localeCompare(b.name));
  return best;
}

/** Sample a title set spread over its VOBs; `read(part, offset, length)` reads from wherever the part lives. */
async function sampleVobSet(set: VobSet, read: (part: VobSet['parts'][number], offset: number, length: number) => Promise<Buffer>, signal: AbortSignal) {
  const chunk = DVD_READ_SECTORS * SECTOR;
  const total = { packs: 0, scrambled: 0 };
  const fractions = Array.from({ length: DVD_POSITIONS }, (_, i) => (i + 0.5) / DVD_POSITIONS);
  for (const f of fractions) {
    if (signal.aborted) break;
    // a position in the whole set, then the part it falls in
    let pos = Math.floor(set.size * f);
    let part = set.parts[set.parts.length - 1];
    for (const p of set.parts) {
      if (pos < p.size) {
        part = p;
        break;
      }
      pos -= p.size;
    }
    const offset = Math.max(0, Math.min(Math.floor(pos / SECTOR) * SECTOR, Math.floor((part.size - chunk) / SECTOR) * SECTOR));
    const r = inspectDvdSectors(await read(part, offset, Math.min(chunk, part.size)));
    total.packs += r.packs;
    total.scrambled += r.scrambled;
  }
  return total;
}

async function sampleDvdFolder(root: string, seen: Progress, signal: AbortSignal): Promise<EncryptionVerdict> {
  const videoTs = await findChild(root, 'VIDEO_TS');
  if (!videoTs) return unknown(seen.markers, 'there is no VIDEO_TS folder to sample');
  const files: { name: string; size: number; at: number }[] = [];
  for (const name of await fs.promises.readdir(videoTs)) {
    if (!/^VTS_\d{2}_[1-9]\.VOB$/i.test(name)) continue;
    const st = await fs.promises.stat(path.join(videoTs, name)).catch(() => null);
    if (st?.isFile()) files.push({ name, size: st.size, at: 0 });
  }
  const set = largestTitleSet(files);
  if (!set) return unknown(seen.markers, 'VIDEO_TS holds no title set VOBs to sample');
  const total = await sampleVobSet(
    set,
    async (part, offset, length) => {
      const fh = await fs.promises.open(path.join(videoTs, part.name), 'r');
      try {
        return await readAt(fh, offset, length);
      } finally {
        await fh.close();
      }
    },
    signal,
  );
  return dvdVerdict(total, seen.markers, `VTS_${set.vts}`);
}

async function sampleDvdIso(iso: string, seen: Progress, signal: AbortSignal): Promise<EncryptionVerdict> {
  const fh = await fs.promises.open(iso, 'r');
  try {
    const records = await readIso9660Directory(iso, ['VIDEO_TS']).catch(() => null);
    const set = records ? largestTitleSet(records.filter((r) => !r.dir).map((r) => ({ name: r.name, size: r.size, at: r.lba * SECTOR }))) : null;
    if (set) {
      const total = await sampleVobSet(set, (part, offset, length) => readAt(fh, part.at + offset, length), signal);
      return dvdVerdict(total, seen.markers, `VTS_${set.vts}`);
    }
    // no ISO 9660 directory to find the VOBs by: the image is nearly all VOB, and sectors that are not packs
    // are not counted, so fixed places in it serve
    const { size } = await fh.stat();
    const chunk = DVD_READ_SECTORS * SECTOR;
    const total = { packs: 0, scrambled: 0 };
    for (const at of spread(size, [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9], SECTOR, chunk)) {
      if (signal.aborted) break;
      const r = inspectDvdSectors(await readAt(fh, at, chunk));
      total.packs += r.packs;
      total.scrambled += r.scrambled;
    }
    return dvdVerdict(total, seen.markers, 'the image (sampled at fixed places)');
  } finally {
    await fh.close();
  }
}

async function sample(src: NativeSource, tools: NativeToolsInfo, seen: Progress, signal: AbortSignal): Promise<EncryptionVerdict> {
  if (src.kind === 'bluray') return src.container === 'iso' ? sampleBlurayIso(src.path, tools, seen, signal) : sampleBlurayFolder(src.path, seen, signal);
  return src.container === 'iso' ? sampleDvdIso(src.path, seen, signal) : sampleDvdFolder(src.path, seen, signal);
}

/**
 * Sample the source and say whether it is encrypted. Resolves `unknown` (with the reason in `detail`) rather
 * than rejecting when nothing could be sampled; rejects only when cancelled. Time limit: 60 seconds in all.
 * A read stuck on a share that stopped answering cannot be cancelled, so the limit is a race, not a signal:
 * the verdict is given at the limit and the stuck read is left to finish on its own.
 */
export async function detectEncryption(src: NativeSource, opts: { tools: NativeToolsInfo; signal?: AbortSignal; timeLimitMs?: number }): Promise<EncryptionVerdict> {
  if (opts.signal?.aborted) throw cancelled();
  const limit = opts.timeLimitMs ?? TIME_LIMIT_MS;
  const seen: Progress = { markers: [] };
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeUp = new Promise<EncryptionVerdict>((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      resolve(unknown(seen.markers, `sampling did not finish within ${Math.round(limit / 1000)}s (a slow or stalled share?)`));
    }, limit);
  });
  const cancel = new Promise<never>((_, reject) => {
    onAbort = () => {
      stop.abort();
      reject(cancelled());
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
  const work = sample(src, opts.tools, seen, stop.signal).catch((err: Error): EncryptionVerdict => {
    if (opts.signal?.aborted) throw cancelled();
    return unknown(seen.markers, `could not sample it: ${err.message}`);
  });
  // the losers of the race may settle later; they must not surface as unhandled rejections
  work.catch(() => undefined);
  cancel.catch(() => undefined);
  try {
    return await Promise.race([work, timeUp, cancel]);
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
  }
}
