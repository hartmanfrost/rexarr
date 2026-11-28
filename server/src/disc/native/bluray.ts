/**
 * Reading a decrypted Blu-ray folder or image into the title list the rest of Rexarr works with.
 *
 * Folder: BDMV/PLAYLIST and BDMV/CLIPINF are read where they are, nothing is written beside them. Image: those
 * files (and BDMV/META/DL for the disc name) are extracted to a temporary folder first (isoRead.ts), read, and
 * the folder removed. Clip sizes come from BDMV/STREAM (folder) or the image's listing.
 *
 * Titles are built the way MakeMKV lists them, so a disc scanned either way looks the same downstream:
 *   - a playlist is a title when it runs at least `minLengthSeconds`;
 *   - playlists with the identical play-item sequence (same clips, same IN/OUT) collapse into the lowest-numbered;
 *   - a playlist that plays one clip over and over (the obfuscation loop: hundreds of playlists, each a different
 *     shuffle of the same short segments, or one clip repeated many times) is dropped;
 *   - a playlist without primary video, or whose clips are missing, is dropped;
 *   - what is kept is numbered 0..N-1 in playlist-number order: DiscTitle.id = index.
 *
 * Each DiscTitle (built with model.ts nativeTitle()):
 *   id          index after filtering (display order only - the rip never uses it)
 *   name        the disc name (BDMV/META/DL/bdmt_*.xml, else the volume label), else "Playlist 00800"
 *   sourceFile  "00800.mpls" - the stable key the rip addresses the title by, and the one MakeMKV reports
 *   sourceTitleId  not set (a DVD field)
 *   fileName    title_tNN.mkv, from nativeTitle()
 *   durationSeconds  the playlist's duration, truncated
 *   sizeBytes   sum over play items of the clip's size x the item's share of the clip's duration (CLPI
 *               SequenceInfo); the whole clip size when the CLPI cannot say. Never 0 for a title with video.
 *   chapters    number of chapter starts
 *   video / audio / subtitles  from the STN: the first primary video; every primary audio stream; every PG
 *               stream. Secondary streams, IG and TextST are left out (and said so in DiscInfo.messages),
 *               because the rip does not map them: audioTracks[N] must be the Nth audio track of the MKV.
 *
 * DiscInfo: type 'bluray', name = disc name, volumeName = the image's volume label (readIsoVolumeLabel) or ''
 * for a folder (a folder has none; the rip's label then stands in for it), messages = one line per dropped
 * playlist group and per stream left out, in words.
 *
 * Pure parts (choosePlaylists, blurayTitle, discNameFromMeta) are unit tested in
 * bluray.test.ts with BdPlaylist objects; the readers are tested against the synthetic discs.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DiscInfo } from '../makemkv.js';
import type { DiscTitle } from '../../../../shared/types.js';
import { bounded as boundedCall, withTempDir } from './exec.js';
import { extractBlurayMetadata, extractIsoFiles, listIso, readIsoVolumeLabel } from './isoRead.js';
import { CODEC, nativeTitle, playlistFile, type AudioParts } from './model.js';
import { parseClpi, parseMpls } from './mpls.js';
import { unreadable } from './source.js';
import type { BdClipInfo, BdDropReason, BdPlaylist, BdPlaylistChoice, BdStream, IsoEntry, NativeSource, NativeToolsInfo } from './types.js';

export interface BlurayScanOptions {
  minLengthSeconds: number;
  tools: NativeToolsInfo;
  signal?: AbortSignal;
}

/** A playlist or clip information file is a few KiB; anything this big is not one, and is not read. */
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
/**
 * A disc name file (BDMV/META/DL/bdmt_*.xml) is a few KiB. Its parser is linear, but a file this size is still
 * all that is read of one: it comes from the source, which is a download.
 */
const MAX_META_XML_BYTES = 64 * 1024;
/**
 * Used only when neither the clip files nor their CLPI give a size: 30 Mbit/s, a typical average for a 1080p
 * Blu-ray feature. It keeps the size estimate from dividing by zero; it is not meant to be right.
 */
const NOMINAL_BYTES_PER_SECOND = 30_000_000 / 8;
/** Longest list of playlist names one message line names before it says "and N more". */
const LIST_LIMIT = 12;

// ---- choosing titles (pure) ---------------------------------------------------------------------------

/**
 * The streams the rip maps, in STN order: the first primary video (not the MVC dependent view of a 3D disc),
 * every primary audio stream and every primary PG subtitle stream. The scan builds DiscTitle.audioTracks from
 * exactly this list, so the rip must map exactly this list too - that is what makes audioTracks[N] the Nth
 * audio track of the MKV.
 */
export function rippedStreams(pl: Pick<BdPlaylist, 'streams'>): BdStream[] {
  let video = false;
  const out: BdStream[] = [];
  for (const s of pl.streams) {
    if (s.secondary) continue;
    if (s.kind === 'video') {
      if (video || s.codec === CODEC.mvc) continue;
      video = true;
      out.push(s);
    } else if (s.kind === 'audio' || s.kind === 'subtitle') out.push(s);
  }
  return out;
}

/** The STN entries the rip leaves out: secondary audio and video, IG menus, TextST, further video. */
export function leftOutStreams(pl: Pick<BdPlaylist, 'streams'>): BdStream[] {
  const kept = new Set(rippedStreams(pl));
  return pl.streams.filter((s) => !kept.has(s));
}

/**
 * Two playlists with the same key rip to the same file: the same play items (clip, IN, OUT, other angles) and
 * the same ripped streams. Marks are not part of it - a playlist that differs only in its chapter marks (00803
 * beside 00800 on the test disc) is the same title. The ripped streams are, because a disc can carry one
 * playlist per audio language over the same clips, and merging those would lose the tracks of all but one.
 */
export function playlistKey(pl: Pick<BdPlaylist, 'playItems' | 'streams'>): string {
  const items = pl.playItems.map((i) => `${i.clip.toLowerCase()}@${i.inTime}-${i.outTime}${i.angleClips?.length ? `+${i.angleClips.join('+').toLowerCase()}` : ''}`);
  // a set, not a list: playlists that list the same streams in another order (one per menu language) rip the
  // same tracks; the lowest-numbered one stays, and its order is the one ripped
  const streams = rippedStreams(pl)
    .map((s) => `${s.kind}:${s.pid}:${s.codingType}:${s.language}`)
    .sort();
  return `${items.join(',')}|${streams.join(',')}`;
}

/**
 * Whether a playlist is a loop: it plays one clip more than twice (libbluray's line, which filters
 * playlists that repeat an item more than twice), and what it actually covers of its clips - the union of the
 * IN/OUT ranges per clip - is less than half of how long it runs. That is the obfuscation playlist that plays
 * one five-second segment forty times and so looks longer than the feature. A play-all playlist that shows the
 * same opening before every episode repeats a clip too, but its distinct content is most of its running time,
 * so it stays.
 */
export function playlistLoop(pl: Pick<BdPlaylist, 'playItems' | 'durationSeconds'>): { clip: string; times: number; distinctSeconds: number } | null {
  const uses = new Map<string, number>();
  const ranges = new Map<string, [number, number][]>();
  for (const it of pl.playItems) {
    const clip = it.clip.toLowerCase();
    uses.set(clip, (uses.get(clip) ?? 0) + 1);
    if (it.outTime > it.inTime) {
      let list = ranges.get(clip);
      if (!list) ranges.set(clip, (list = []));
      list.push([it.inTime, it.outTime]);
    }
  }
  let worst: [string, number] = ['', 0];
  for (const [clip, n] of uses) if (n > worst[1]) worst = [clip, n];
  if (worst[1] <= 2) return null;
  let distinctTicks = 0;
  for (const list of ranges.values()) {
    list.sort((a, b) => a[0] - b[0]);
    let [start, end] = list[0];
    for (const [s, e] of list.slice(1)) {
      if (s <= end) end = Math.max(end, e);
      else {
        distinctTicks += end - start;
        [start, end] = [s, e];
      }
    }
    distinctTicks += end - start;
  }
  const distinctSeconds = distinctTicks / 45000;
  if (pl.durationSeconds <= 0 || distinctSeconds >= pl.durationSeconds / 2) return null;
  const clip = pl.playItems.find((i) => i.clip.toLowerCase() === worst[0])?.clip ?? worst[0];
  return { clip, times: worst[1], distinctSeconds };
}

const hasVideo = (pl: Pick<BdPlaylist, 'streams'>) => rippedStreams(pl).some((s) => s.kind === 'video');

/** Which playlists are titles: the filtering and de-duplication described at the top, in playlist-number order. */
export function choosePlaylists(playlists: BdPlaylist[], minLengthSeconds: number): BdPlaylistChoice {
  // readdir order is not playlist order (and libbluray's own index is not either): sort, one entry per number
  const sorted = [...playlists].sort((a, b) => a.number - b.number || a.file.localeCompare(b.file));
  const kept: BdPlaylist[] = [];
  const dropped: BdPlaylistChoice['dropped'] = [];
  const seen = new Map<string, BdPlaylist>();
  const numbers = new Set<number>();
  for (const pl of sorted) {
    if (numbers.has(pl.number)) {
      dropped.push({ file: pl.file, reason: 'duplicate', detail: playlistFile(pl.number) });
      continue;
    }
    numbers.add(pl.number);
    // the order matters only for which reason a message gives: a loop is a loop at any minimum length
    if (!hasVideo(pl)) {
      dropped.push({ file: pl.file, reason: 'no-video' });
      continue;
    }
    const loop = playlistLoop(pl);
    if (loop) {
      dropped.push({ file: pl.file, reason: 'loop', detail: `clip ${loop.clip} ${loop.times} times, ${clock(loop.distinctSeconds)} of distinct content in ${clock(pl.durationSeconds)}` });
      continue;
    }
    // truncated, as the duration downstream is: a 59.97 s playlist does not pass a 60 s minimum there either.
    // A playlist that plays nothing is never a title, not even with no minimum.
    if (pl.durationSeconds <= 0 || Math.trunc(pl.durationSeconds) < minLengthSeconds) {
      dropped.push({ file: pl.file, reason: 'short', detail: clock(pl.durationSeconds) });
      continue;
    }
    const key = playlistKey(pl);
    const first = seen.get(key);
    if (first) {
      dropped.push({ file: pl.file, reason: 'duplicate', detail: playlistFile(first.number) });
      continue;
    }
    seen.set(key, pl);
    kept.push(pl);
  }
  return { kept, dropped };
}

// ---- one title (pure) -----------------------------------------------------------------------------------

export interface BlurayTitleContext {
  /** The disc's name, when it has one. */
  discName?: string;
  /** Clip ("00001") -> size of its .m2ts in bytes. */
  clipSizes: Map<string, number>;
  /** Clip -> its parsed CLPI, when it could be read. */
  clipInfo: Map<string, BdClipInfo>;
}

/**
 * What a playlist's clips hold for it, in bytes: per play item the clip's size times the item's share of the
 * clip's whole presentation time (every STC sequence in its CLPI - the file holds all of them), or the whole clip
 * when there is no CLPI to say. A clip without a known size counts at its CLPI's TS_recording_rate, and a title
 * with nothing to go on at a nominal rate, so the estimate is never 0.
 */
export function playlistSizeBytes(pl: Pick<BdPlaylist, 'playItems' | 'durationSeconds'>, clipSizes: Map<string, number>, clipInfo: Map<string, BdClipInfo>): number {
  let total = 0;
  for (const it of pl.playItems) {
    const ticks = Math.max(0, it.outTime - it.inTime);
    const size = clipSizes.get(it.clip) ?? 0;
    const info = clipInfo.get(it.clip);
    const clipTicks = info ? info.sequences.reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0) : 0;
    if (size > 0) total += clipTicks > 0 ? size * Math.min(1, ticks / clipTicks) : size;
    else if (info?.recordingRate) total += (info.recordingRate * ticks) / 45000;
  }
  return total > 0 ? total : Math.max(0, pl.durationSeconds) * NOMINAL_BYTES_PER_SECOND;
}

/**
 * The playlist's streams with each blank STN language taken from the first play item's clip (its CLPI
 * ProgramInfo, same PID). The scan shows these languages and the rip writes them, so both read them here.
 */
export function withClipLanguages(streams: BdStream[], firstClip: BdClipInfo | undefined): BdStream[] {
  const program = new Map((firstClip?.streams ?? []).map((s) => [s.pid, s]));
  return streams.map((s) => (s.language || !program.get(s.pid)?.language ? s : { ...s, language: program.get(s.pid)!.language }));
}

/** One kept playlist as the DiscTitle with this id, through model.ts nativeTitle(). */
export function blurayTitle(pl: BdPlaylist, id: number, ctx: BlurayTitleContext): DiscTitle {
  const firstClip = ctx.clipInfo.get(pl.playItems[0]?.clip ?? '');
  const streams = rippedStreams({ streams: withClipLanguages(pl.streams, firstClip) });
  // the STN leaves some attributes unset; the first clip's ProgramInfo has them for the same PID
  const program = new Map((firstClip?.streams ?? []).map((s) => [s.pid, s]));
  const video = streams.find((s) => s.kind === 'video');
  const vp = video ? program.get(video.pid) : undefined;
  const audio: AudioParts[] = streams.filter((s) => s.kind === 'audio').map((s) => ({ codec: s.codec, language: s.language, channels: s.channels ?? program.get(s.pid)?.channels }));
  const subtitles = streams.filter((s) => s.kind === 'subtitle').map((s) => ({ codec: s.codec, language: s.language }));
  const file = playlistFile(pl.number);
  return nativeTitle({
    id,
    name: ctx.discName?.trim() || `Playlist ${file.replace(/\.mpls$/, '')}`,
    durationSeconds: pl.durationSeconds,
    sizeBytes: playlistSizeBytes(pl, ctx.clipSizes, ctx.clipInfo),
    chapters: pl.chapters.length,
    sourceFile: file,
    video: video ? { codec: video.codec, resolution: video.resolution ?? vp?.resolution, frameRate: video.frameRate ?? vp?.frameRate } : undefined,
    audio,
    subtitles,
  });
}

/**
 * The text of the first `<local>` element (any namespace prefix) in `text`, or undefined. Linear in the length of
 * the text, whatever is in it: each tag pattern stops at the next '<' or '>', and the closing tag is looked for
 * once, from the end of the opening one. The file comes from the source, and the lazy-match regex this replaces
 * held the event loop for minutes on a hostile one.
 */
function elementText(text: string, local: 'title' | 'name'): string | undefined {
  const open = new RegExp(`<(?:[\\w.-]+:)?${local}(?:\\s[^<>]*)?>`, 'i');
  const o = open.exec(text);
  if (!o) return undefined;
  const close = new RegExp(`</(?:[\\w.-]+:)?${local}\\s*>`, 'gi');
  close.lastIndex = o.index + o[0].length;
  const c = close.exec(text);
  return c ? text.slice(o.index + o[0].length, c.index) : undefined;
}

/** The disc name from a BDMV/META/DL/bdmt_*.xml (its di:name element), or undefined. */
export function discNameFromMeta(xml: string): string | undefined {
  const text = xml.replace(/^\uFEFF/, '');
  // the name of the disc's title block, else the first name element anywhere (the prefix is usually "di:")
  const title = elementText(text, 'title');
  const raw = (title !== undefined ? elementText(title, 'name') : undefined) ?? elementText(text, 'name');
  if (raw === undefined) return undefined;
  const name = decodeXml(raw).replace(/\s+/g, ' ').trim();
  return name || undefined;
}

function decodeXml(s: string): string {
  const t = s.trim();
  if (t.startsWith('<![CDATA[') && t.endsWith(']]>')) return t.slice(9, -3);
  return s
    .replace(/<[^<>]*>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (m, h: string) => codePoint(parseInt(h, 16), m))
    .replace(/&#(\d+);/g, (m, d: string) => codePoint(Number(d), m))
    .replace(/&(lt|gt|quot|apos|amp);/g, (_m, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e as 'lt']);
}

function codePoint(n: number, fallback: string): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback;
}

// ---- messages (pure) ------------------------------------------------------------------------------------

/** "3:10" for 190.02 s, "1:02:03" past the hour. */
function clock(seconds: number): string {
  const s = Math.max(0, Math.trunc(seconds));
  const hms = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  return hms[0] ? `${hms[0]}:${String(hms[1]).padStart(2, '0')}:${String(hms[2]).padStart(2, '0')}` : `${hms[1]}:${String(hms[2]).padStart(2, '0')}`;
}

function nameList(items: string[]): string {
  const shown = items.slice(0, LIST_LIMIT).join(', ');
  return items.length > LIST_LIMIT ? `${shown} and ${items.length - LIST_LIMIT} more` : shown;
}

const hex = (pid: number) => `0x${pid.toString(16).toUpperCase().padStart(4, '0')}`;

function streamWords(s: BdStream): string {
  const what =
    s.kind === 'interactive' ? 'interactive graphics (menus)' : s.kind === 'text' ? 'text subtitles (TextST)' : s.secondary ? `secondary ${s.kind}` : s.codec === CODEC.mvc ? 'the 3D (MVC) view' : `another ${s.kind}`;
  return `${what} ${hex(s.pid)}${s.language ? ` ${s.language}` : ''}`;
}

/**
 * The scan log's lines about the playlists that are not titles: one line per reason, or per duplicated title,
 * with the names listed (an obfuscated disc has hundreds of playlists, so the lists are cut short).
 */
export function droppedMessages(dropped: BdPlaylistChoice['dropped'], minLengthSeconds: number): string[] {
  const by = (r: BdDropReason) => dropped.filter((d) => d.reason === r);
  const out: string[] = [];
  const unreadable = by('unreadable');
  if (unreadable.length) out.push(`${unreadable.length} playlist(s) could not be read and were left out: ${nameList(unreadable.map((d) => (d.detail ? `${d.file} (${d.detail})` : d.file)))}`);
  const missing = by('missing-clip');
  if (missing.length) out.push(`${missing.length} playlist(s) play clips that are not in BDMV/STREAM and were left out: ${nameList(missing.map((d) => (d.detail ? `${d.file} (${d.detail})` : d.file)))}`);
  const noVideo = by('no-video');
  if (noVideo.length) out.push(`${noVideo.length} playlist(s) without a video stream were left out: ${nameList(noVideo.map((d) => d.file))}`);
  const loops = by('loop');
  if (loops.length) out.push(`${loops.length} looping playlist(s) were left out - one clip played over and over, the trick some discs use to hide the real title: ${nameList(loops.map((d) => (d.detail ? `${d.file} (${d.detail})` : d.file)))}`);
  const short = by('short');
  if (short.length) out.push(`${short.length} playlist(s) shorter than the ${minLengthSeconds}s minimum: ${nameList(short.map((d) => (d.detail ? `${d.file} (${d.detail})` : d.file)))}`);
  const dupes = new Map<string, string[]>();
  for (const d of by('duplicate')) {
    let files = dupes.get(d.detail ?? '');
    if (!files) dupes.set(d.detail ?? '', (files = []));
    files.push(d.file);
  }
  for (const [of, files] of dupes) out.push(`${nameList(files)} play${files.length === 1 ? 's' : ''} the same as ${of || 'another playlist'} and ${files.length === 1 ? 'was' : 'were'} merged into it`);
  return out;
}

/** One line for a title whose playlist lists streams the rip leaves out, or null when it leaves none out. */
export function leftOutMessage(pl: BdPlaylist): string | null {
  const left = leftOutStreams(pl).map(streamWords);
  // listed only from a later play item on: the rip maps the first play item's table
  const later = (pl.laterStreams ?? []).map((s) => `${streamWords(s).replace(/^another /, '')} (listed from a later play item on)`);
  if (!left.length && !later.length) return null;
  return `${playlistFile(pl.number)}: not ripped: ${[...left, ...later].join(', ')}`;
}

const REASON_WORDS: Record<BdDropReason, string> = {
  unreadable: 'unreadable',
  'missing-clip': 'with missing clips',
  'no-video': 'without video',
  loop: 'looping',
  short: 'shorter than the minimum',
  duplicate: 'duplicates',
};

/** The scan's last line: how many playlists, which became titles, and how many were left out for what. */
export function scanSummary(files: number, kept: Pick<BdPlaylist, 'number'>[], dropped: BdPlaylistChoice['dropped']): string {
  const counts = (Object.keys(REASON_WORDS) as BdDropReason[]).map((r) => [r, dropped.filter((d) => d.reason === r).length] as const).filter(([, n]) => n > 0);
  const left = counts.length ? `; left out: ${counts.map(([r, n]) => `${n} ${REASON_WORDS[r]}`).join(', ')}` : '';
  const titles = kept.length ? `${kept.length} kept as titles (${nameList(kept.map((pl) => playlistFile(pl.number)))})` : 'none kept as a title';
  return `Blu-ray playlists: ${files} found, ${titles}${left}`;
}

// ---- reading the disc -----------------------------------------------------------------------------------

function cancelled(): Error {
  return new Error('Scan cancelled');
}

/** A file system call with a time limit and the scan's signal (exec.ts bounded): a hung share must not hold the scan open. */
function bounded<T>(p: Promise<T>, what: string, signal?: AbortSignal): Promise<T> {
  return boundedCall(p, what, signal).catch((err: unknown) => {
    throw signal?.aborted ? cancelled() : err;
  });
}

async function readSmallFile(file: string, signal?: AbortSignal, maxBytes = MAX_METADATA_BYTES): Promise<Buffer> {
  const st = await bounded(fs.promises.stat(file), `Reading ${file}`, signal);
  if (!st.isFile()) throw new Error('not a file');
  if (st.size > maxBytes) throw new Error(`${st.size >= 1024 * 1024 ? `${Math.round(st.size / 1024 / 1024)} MiB` : `${Math.round(st.size / 1024)} KiB`} is too big for one`);
  return bounded(fs.promises.readFile(file), `Reading ${file}`, signal);
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * A disc folder (or an image's extract) as one scan reads it. Names are matched in any case - a disc copied
 * through a case-folding filesystem can end up as bdmv/playlist - and each folder is listed once, however many
 * files are looked up in it: an obfuscated disc has thousands of playlists.
 */
class DiscFolder {
  private listings = new Map<string, Promise<Map<string, string>>>();

  constructor(
    readonly root: string,
    private readonly signal?: AbortSignal,
  ) {}

  /**
   * Lowercased name -> real name, for the entries of `dir`; empty when it is not there. Rejects when it is there
   * and cannot be read (permission, a stale or hung share), so that is what the scan says rather than "incomplete".
   */
  entries(dir: string | null): Promise<Map<string, string>> {
    if (!dir) return Promise.resolve(new Map());
    let hit = this.listings.get(dir);
    if (!hit) {
      hit = bounded(fs.promises.readdir(dir), `Listing ${dir}`, this.signal).then(
        (names) => new Map(names.map((n) => [n.toLowerCase(), n])),
        (err: NodeJS.ErrnoException) => {
          if (this.signal?.aborted) throw err;
          if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return new Map<string, string>();
          throw unreadable(dir, err);
        },
      );
      this.listings.set(dir, hit);
    }
    return hit;
  }

  /** A path under the root by its components, in any case, or null when one of them is not there. */
  async find(...parts: string[]): Promise<string | null> {
    let at = this.root;
    for (const part of parts) {
      const real = (await this.entries(at)).get(part.toLowerCase());
      if (!real) return null;
      at = path.join(at, real);
    }
    return at;
  }

  /** Parse BDMV/<dir>/<name>, or the BACKUP copy when the main one is missing or does not parse. */
  async parseWithBackup<T>(dir: string, name: string, parse: (buf: Buffer) => T): Promise<T> {
    let firstError: unknown = new Error('not on the disc');
    let tried = false;
    for (const parts of [['BDMV', dir, name], ['BDMV', 'BACKUP', dir, name]]) {
      const file = await this.find(...parts);
      if (!file) continue;
      try {
        return parse(await readSmallFile(file, this.signal));
      } catch (err) {
        if (this.signal?.aborted) throw cancelled();
        if (!tried) firstError = err;
        tried = true;
      }
    }
    throw firstError;
  }

  /** Playlist number -> file name, from BDMV/PLAYLIST and its BACKUP copy. */
  async playlistNames(): Promise<Map<number, string>> {
    const names = new Map<number, string>();
    for (const dir of [await this.find('BDMV', 'PLAYLIST'), await this.find('BDMV', 'BACKUP', 'PLAYLIST')]) {
      for (const e of (await this.entries(dir)).values()) {
        const m = /^(\d{5})\.mpls$/i.exec(e);
        if (m && !names.has(Number(m[1]))) names.set(Number(m[1]), e);
      }
    }
    return new Map([...names.entries()].sort((a, b) => a[0] - b[0]));
  }

  /** The disc name from BDMV/META/DL/bdmt_*.xml, English first. */
  async discName(): Promise<string | undefined> {
    let dl: string | null;
    let names: Map<string, string>;
    try {
      dl = await this.find('BDMV', 'META', 'DL');
      names = await this.entries(dl);
    } catch {
      // the name is a nicety: a META folder that cannot be read does not stop the scan
      if (this.signal?.aborted) throw cancelled();
      return undefined;
    }
    const files = [...names.values()].filter((e) => /^bdmt_\w+\.xml$/i.test(e));
    files.sort((a, b) => Number(!/^bdmt_eng\.xml$/i.test(a)) - Number(!/^bdmt_eng\.xml$/i.test(b)) || a.localeCompare(b));
    for (const f of files) {
      try {
        const name = discNameFromMeta((await readSmallFile(path.join(dl!, f), this.signal, MAX_META_XML_BYTES)).toString('utf8'));
        if (name) return name;
      } catch {
        if (this.signal?.aborted) throw cancelled();
      }
    }
    return undefined;
  }

  /** Clip -> .m2ts size for the clips asked about that are in BDMV/STREAM. A symbolic link counts as its target. */
  async clipSizes(clips: Iterable<string>): Promise<Map<string, number>> {
    const stream = await this.find('BDMV', 'STREAM');
    const names = await this.entries(stream);
    const sizes = new Map<string, number>();
    for (const clip of clips) {
      const real = names.get(`${clip}.m2ts`.toLowerCase());
      if (!real) continue;
      const file = path.join(stream!, real);
      const st = await bounded(fs.promises.stat(file), `Reading ${file}`, this.signal).catch((err: Error) => {
        if (this.signal?.aborted) throw err;
        return null;
      });
      if (st?.isFile()) sizes.set(clip, st.size);
    }
    return sizes;
  }
}

interface MetadataRead {
  /** Every playlist that parsed. */
  playlists: BdPlaylist[];
  /** The ones that did not, as 'unreadable'. */
  unreadable: BdPlaylistChoice['dropped'];
  /** How many .mpls files there were at all. */
  files: number;
  clipInfo: Map<string, BdClipInfo>;
  discName?: string;
}

/** Playlists, clip information and the disc name, from a folder that holds BDMV/ (the disc, or an image's extract). */
async function readMetadata(disc: DiscFolder, signal?: AbortSignal): Promise<MetadataRead> {
  const names = await disc.playlistNames();
  const playlists: BdPlaylist[] = [];
  const unreadable: BdPlaylistChoice['dropped'] = [];
  for (const name of names.values()) {
    if (signal?.aborted) throw cancelled();
    try {
      playlists.push(await disc.parseWithBackup('PLAYLIST', name, (buf) => parseMpls(buf, name)));
    } catch (err) {
      if (signal?.aborted) throw cancelled();
      unreadable.push({ file: name, reason: 'unreadable', detail: errorText(err) });
    }
  }
  const clipInfo = new Map<string, BdClipInfo>();
  for (const clip of referencedClips(playlists)) {
    if (signal?.aborted) throw cancelled();
    try {
      clipInfo.set(clip, await disc.parseWithBackup('CLIPINF', `${clip}.clpi`, (buf) => parseClpi(buf, clip)));
    } catch {
      // without it the size falls back to the whole clip and the ProgramInfo attributes go unused
      if (signal?.aborted) throw cancelled();
    }
  }
  return { playlists, unreadable, files: names.size, clipInfo, discName: await disc.discName() };
}

const referencedClips = (playlists: BdPlaylist[]) => new Set(playlists.flatMap((pl) => pl.playItems.map((i) => i.clip)));

/** Clip -> .m2ts size, from an image's listing. */
export function isoClipSizes(entries: IsoEntry[]): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const e of entries) {
    const m = /^\/?BDMV\/STREAM\/(\d{5})\.m2ts$/i.exec(e.path);
    if (m && !e.dir) sizes.set(m[1], e.size);
  }
  return sizes;
}

/** The first clip of a playlist that is not on the disc (or is empty), or null when every clip is there. */
export function missingClip(pl: Pick<BdPlaylist, 'playItems'>, clipSizes: Map<string, number>): string | null {
  for (const it of pl.playItems) if (!(clipSizes.get(it.clip) ?? 0)) return it.clip;
  return null;
}

/** Read a Blu-ray source into a DiscInfo. Rejects only when the disc as a whole cannot be read (no playlists at all). */
export async function scanBluray(src: NativeSource, opts: BlurayScanOptions): Promise<DiscInfo> {
  const { signal } = opts;
  if (signal?.aborted) throw cancelled();
  let meta: MetadataRead;
  let clipSizes: Map<string, number>;
  let volumeName = '';
  if (src.container === 'iso') {
    volumeName = (await bounded(readIsoVolumeLabel(src.path), `Reading ${src.path}`, signal).catch((err: Error) => {
      if (signal?.aborted) throw err;
      return undefined;
    })) ?? '';
    const entries = await listIso(src.path, opts.tools, signal);
    clipSizes = isoClipSizes(entries);
    meta = await withTempDir('bd-scan', async (dir) => {
      await extractBlurayMetadata(src.path, dir, opts.tools, signal);
      return readMetadata(new DiscFolder(dir, signal), signal);
    });
    if (!meta.files) {
      const tool = opts.tools.iso.path ? path.basename(opts.tools.iso.path) : 'the image reader';
      throw new Error(
        `${path.basename(src.path)}: ${tool} listed ${entries.length} entries but no playlists in BDMV/PLAYLIST. Blu-ray images are UDF 2.50, which bsdtar cannot read and 7-Zip reads only from version 26; ` +
          'install 7-Zip 26 or later (7zz), or check that the image is complete',
      );
    }
  } else {
    const disc = new DiscFolder(src.path, signal);
    meta = await readMetadata(disc, signal);
    clipSizes = await disc.clipSizes(referencedClips(meta.playlists));
    if (!meta.files) throw new Error(`${src.path} has no playlists in BDMV/PLAYLIST (or BDMV/BACKUP/PLAYLIST): the folder is incomplete`);
  }
  if (!meta.playlists.length) {
    throw new Error(`None of the ${meta.files} playlist(s) of ${path.basename(src.path)} could be read: ${meta.unreadable[0]?.file} ${meta.unreadable[0]?.detail ?? ''}`.trim());
  }
  if (signal?.aborted) throw cancelled();

  const present: BdPlaylist[] = [];
  const missing: BdPlaylistChoice['dropped'] = [];
  for (const pl of meta.playlists) {
    const clip = missingClip(pl, clipSizes);
    if (clip) missing.push({ file: pl.file, reason: 'missing-clip', detail: `${clip}.m2ts` });
    else present.push(pl);
  }
  const choice = choosePlaylists(present, opts.minLengthSeconds);
  const ctx: BlurayTitleContext = { discName: meta.discName ?? (volumeName || undefined), clipSizes, clipInfo: meta.clipInfo };
  const titles = choice.kept.map((pl, i) => blurayTitle(pl, i, ctx));

  const messages = [
    ...droppedMessages([...meta.unreadable, ...missing, ...choice.dropped], opts.minLengthSeconds),
    ...choice.kept.map(leftOutMessage).filter((m): m is string => m !== null),
    // last, because an empty scan's note quotes the last line
    scanSummary(meta.files, choice.kept, [...meta.unreadable, ...missing, ...choice.dropped]),
  ];
  const fallbackName = path.basename(src.path).replace(/\.(iso|img)$/i, '');
  return { type: 'bluray', name: meta.discName ?? (volumeName || fallbackName), volumeName, titles, messages };
}

/** The playlist with the languages its STN leaves blank taken from its first clip (withClipLanguages). */
function withFirstClipLanguages(pl: BdPlaylist, clip: BdClipInfo | undefined): BdPlaylist {
  return clip ? { ...pl, streams: withClipLanguages(pl.streams, clip) } : pl;
}

/**
 * One playlist, read again for the rip: its streams (PIDs, languages, in STN order) and chapters. The first play
 * item's clip information is read too, for the languages the STN leaves blank, so the rip tags every track as the
 * scan listed it; without it the STN's own languages stand. For an image only that .mpls and that .clpi (and
 * their BACKUP copies) are extracted. Rejects when the playlist is not on the disc.
 */
export async function readBlurayPlaylist(src: NativeSource, playlist: number, opts: { tools: NativeToolsInfo; signal?: AbortSignal }): Promise<BdPlaylist> {
  const { signal } = opts;
  const name = playlistFile(playlist);
  if (src.container === 'folder') {
    const disc = new DiscFolder(src.path, signal);
    let pl: BdPlaylist;
    try {
      pl = await disc.parseWithBackup('PLAYLIST', name, (buf) => parseMpls(buf, name));
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Error(`Playlist ${name} of ${src.path} could not be read: ${errorText(err)}`);
    }
    const clip = pl.playItems[0]?.clip;
    const info = clip
      ? await disc.parseWithBackup('CLIPINF', `${clip}.clpi`, (buf) => parseClpi(buf, clip)).catch((err: unknown) => {
          if (signal?.aborted) throw err;
          return undefined;
        })
      : undefined;
    return withFirstClipLanguages(pl, info);
  }
  const entries = await listIso(src.path, opts.tools, signal);
  const find = (...parts: string[]) => {
    const w = parts.join('/').toLowerCase();
    return entries.find((e) => !e.dir && e.path.replace(/^\/+/, '').toLowerCase() === w);
  };
  const found = [find('BDMV', 'PLAYLIST', name), find('BDMV', 'BACKUP', 'PLAYLIST', name)].filter((e): e is IsoEntry => !!e);
  if (!found.length) throw new Error(`Playlist ${name} is not in ${path.basename(src.path)}`);
  return withTempDir('bd-playlist', async (dir) => {
    let firstError: unknown;
    let pl: BdPlaylist | undefined;
    for (const entry of found) {
      try {
        const [file] = await extractIsoFiles(src.path, [entry.path], dir, opts.tools, { signal, maxBytes: MAX_METADATA_BYTES, listing: entries });
        if (!file) throw new Error('it was not extracted');
        pl = parseMpls(await readSmallFile(file, signal), name);
        break;
      } catch (err) {
        if (signal?.aborted) throw err;
        firstError ??= err;
      }
    }
    if (!pl) throw new Error(`Playlist ${name} of ${path.basename(src.path)} could not be read: ${errorText(firstError)}`);
    const clip = pl.playItems[0]?.clip;
    let info: BdClipInfo | undefined;
    for (const entry of clip ? [find('BDMV', 'CLIPINF', `${clip}.clpi`), find('BDMV', 'BACKUP', 'CLIPINF', `${clip}.clpi`)] : []) {
      if (!entry || info) continue;
      try {
        const [file] = await extractIsoFiles(src.path, [entry.path], dir, opts.tools, { signal, maxBytes: MAX_METADATA_BYTES, listing: entries });
        if (file) info = parseClpi(await readSmallFile(file, signal), clip!);
      } catch (err) {
        // no languages from the clip, then: the STN's stand
        if (signal?.aborted) throw err;
      }
    }
    return withFirstClipLanguages(pl, info);
  });
}
