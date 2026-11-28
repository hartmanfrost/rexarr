/**
 * Reading a decrypted DVD folder or image into the title list the rest of Rexarr works with.
 *
 * libdvdread opens a VIDEO_TS folder and an image file alike, so both go straight to the readers; nothing is
 * extracted and nothing is written beside the source. Two readers, each for what it is reliable at:
 *   - lsdvd (Debian package lsdvd, `-Oj` JSON) for the title table: every title of TT_SRPT in one run of a few
 *     milliseconds, with its title set, angles, chapter lengths and the sector range of every cell (the size);
 *   - ffprobe -f dvdvideo -title N (FFmpeg 7+) for each title's streams: the demuxer the rip uses, so its stream
 *     order is the rip's stream order by definition. lsdvd lists the title set's streams as the IFO declares
 *     them, and FFmpeg does not: it skips streams the program chain marks as absent, picks a 16:9 title's
 *     subpicture variants (widescreen, letterbox, pan and scan) by their own stream ids, and calls MPEG audio by
 *     its PES start code. The two agree on simple discs and differ on real ones, so ffprobe has the last word.
 * DvdAudioStream.index / DvdSubtitleStream.index are FFmpeg's order: the rip maps streams in that order, and
 * DiscTitle.audioTracks[N] is the Nth audio track of the MKV.
 *
 * Fallbacks, all for machines that lack one of the two:
 *   - no lsdvd (or it fails): ffprobe reads every title. A folder's title table comes from VIDEO_TS.IFO, read
 *     here (TT_SRPT: title set, chapters, angles), and sizes from the title set's VOBs shared out by duration;
 *     an image is probed title 1, 2, ... until FFmpeg says there is no such title, and sized by duration.
 *   - no ffprobe: lsdvd's streams, with the warning that their order is the IFO's and may not be the rip's.
 *
 * Titles: every title of the title table that runs at least `minLengthSeconds`, in title-number order,
 * numbered 0..N-1 after that filter - MakeMKV's numbering, which RexDB's index key relies on. A title that plays
 * exactly the program chain of a lower-numbered one (same title set and the same cells in the same order; or,
 * without lsdvd, the same title set and title number in it) is listed once, as the lower number, and the scan
 * says so. Equal length and equal chapters are not enough: a series disc's episodes often have both.
 *
 * Each DiscTitle (built with model.ts nativeTitle()):
 *   id             index after filtering (display order only - the rip never uses it)
 *   name           "Title 6" - the disc's own number
 *   sourceTitleId  "06" - the disc's own title number, zero-padded: the stable key the rip addresses the title
 *                  by, what MakeMKV reports in TINFO 24 and what TheDiscDB names a DVD title by
 *   sourceFile     NOT set: RexDB keys DVD titles by their index, and a sourceFile would change the key
 *   fileName       title_tNN.mkv, from nativeTitle()
 *   durationSeconds, chapters, video ("Mpeg2", "720x576", "25"), audio ("AC3", "DTS", "LPCM", "MP2"),
 *   subtitles ("VOBSUB" + language)
 *   sizeBytes      the title's cells (sectors x 2048) when lsdvd reads them; otherwise the title set's VOBs
 *                  shared out by duration; otherwise duration x a typical DVD rate - never 0 for a title
 * Languages are stored by the disc as ISO 639-1 and go through model.ts normaliseLanguage().
 *
 * DiscInfo: type 'dvd'; volumeName = the disc's volume label (isoRead's readIsoVolumeLabel for an image, else
 * lsdvd's disc title, which it can only read from an image or a real disc) or '' when there is none, as for a
 * copied folder; name = the volume label, else the folder's or image's own name; messages = what the scan left
 * out and why.
 *
 * Pure parsers are unit tested in dvd.test.ts from captured lsdvd / ffprobe output of the
 * synthetic discs (no copyrighted material); the readers are tested against the synthetic discs.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DiscInfo } from '../makemkv.js';
import type { DiscTitle } from '../../../../shared/types.js';
import type { DvdAudioStream, DvdSubtitleStream, DvdTitleInfo, NativeSource, NativeToolsInfo } from './types.js';
import { CODEC, nativeTitle, normaliseLanguage } from './model.js';
import { ToolError, bounded, runTool, type RunResult } from './exec.js';
import { readIsoVolumeLabel } from './isoRead.js';
import { childPath } from './source.js';

export interface DvdScanOptions {
  minLengthSeconds: number;
  /** Paths come from here: tools.lsdvd.path, tools.ffprobe.path. */
  tools: NativeToolsInfo;
  signal?: AbortSignal;
}

/** lsdvd reads every IFO of the disc in one go, in milliseconds: a minute means a share that stopped answering. */
const LSDVD_TIMEOUT_MS = 60_000;
/** One ffprobe of one title takes about 50 ms on a local disc. */
const PROBE_TIMEOUT_MS = 30_000;
/** ffprobe runs at a time. Each opens the disc on its own, read-only. */
const PROBE_CONCURRENCY = 4;
/** A DVD's title table holds at most 99 titles. */
const MAX_TITLES = 99;
const SECTOR = 2048;
/** VIDEO_TS.IFO is a few sectors; the title table sits near its start. */
const VMG_READ_BYTES = 512 * 1024;
/** DVD-Video's maximum mux rate, 10.08 Mbit/s: no title holds more bytes per second than this. */
const MAX_BYTES_PER_SECOND = 1_260_000;
/** A typical DVD feature's overall rate (about 6 Mbit/s), for a size when nothing on the disc gives one. */
const TYPICAL_BYTES_PER_SECOND = 750_000;

/**
 * What makes two titles the same program chain, beside the titles rather than in them (DvdTitleInfo has no place
 * for it): the title set and its exact cell list when lsdvd read the title, the title set and the title's number
 * in it when VIDEO_TS.IFO did. A title with neither is never merged with another.
 */
const programChain = new WeakMap<DvdTitleInfo, string>();

/** FFmpeg said the disc has no such title: the end of the title table, not a failure. */
class NoSuchTitle extends Error {}

// ---- lsdvd ------------------------------------------------------------------------------------------

const CONTROL = /[\u0000-\u001f\u007f]/g;

/**
 * lsdvd's JSON made parseable. lsdvd prints it with printf and escapes nothing, so a disc or provider name with a
 * quote, a backslash or a control character in it breaks the document, and a damaged IFO can print "nan".
 * Every value is on a line of its own (`"key" : value`, closing brackets after it), so each string value is
 * taken as everything between the first quote after the colon and the last quote on the line, and written
 * again as JSON; trailing commas are dropped. Bytes that were not UTF-8 arrive as U+FFFD already (exec.ts
 * decodes stdout as UTF-8), which JSON carries as it is.
 */
export function repairLsdvdJson(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => {
    const m = /^(\s*"[A-Za-z0-9_]+"\s*:\s*)"(.*)"((?:\s*[,}\]])*\s*)$/.exec(line);
    if (m) return `${m[1]}${JSON.stringify(m[2].replace(CONTROL, ''))}${m[3]}`;
    return line.replace(/(:\s*)[-+]?(?:nan|inf(?:inity)?)\b/gi, (_all, colon: string) => `${colon}0`);
  });
  return dropTrailingCommas(lines.join('\n'));
}

/** `[1, 2, ]` -> `[1, 2 ]`, outside strings only. */
function dropTrailingCommas(s: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      out += c;
      if (c === '\\') out += s[++i] ?? '';
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ',') {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === '}' || s[j] === ']') continue;
    }
    out += c;
  }
  return out;
}

interface LsdvdStream {
  langcode?: unknown;
  format?: unknown;
  frequency?: unknown;
  channels?: unknown;
  content?: unknown;
  streamid?: unknown;
}

interface LsdvdTrack {
  ix?: unknown;
  length?: unknown;
  vts?: unknown;
  ttn?: unknown;
  fps?: unknown;
  aspect?: unknown;
  width?: unknown;
  height?: unknown;
  angles?: unknown;
  audio?: unknown;
  chapter?: unknown;
  cell?: unknown;
  subp?: unknown;
}

function lsdvdDocument(output: string): { title?: unknown; track?: unknown } {
  const start = output.indexOf('{');
  if (start < 0) throw new Error('lsdvd printed no title table');
  const text = output.slice(start);
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    try {
      doc = JSON.parse(repairLsdvdJson(text));
    } catch (e) {
      throw new Error(`lsdvd printed a title table that is not JSON, even repaired (${(e as Error).message})`);
    }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('lsdvd printed no title table');
  return doc as { title?: unknown; track?: unknown };
}

/** lsdvd's audio format names; "mpeg1" is MPEG-1 layer II, "mpeg2ext" its multichannel extension. */
function lsdvdAudioCodec(format: string): string {
  switch (format.toLowerCase()) {
    case 'ac3':
      return CODEC.ac3;
    case 'dts':
      return CODEC.dts;
    case 'lpcm':
      return CODEC.lpcm;
    case 'mpeg1':
    case 'mpeg2':
    case 'mpeg2ext':
      return CODEC.mp2;
    default:
      return format.toUpperCase() || 'Unknown';
  }
}

/** lsdvd's names for the IFO's code extension, as a track name; "Normal" and "Undefined" are no name. */
function lsdvdContent(content: string, kind: 'audio' | 'subtitle'): string | undefined {
  const c = content.toLowerCase();
  if (kind === 'audio') {
    if (c === 'impaired') return 'Visually impaired';
    if (c.startsWith('comments')) return 'Commentary';
    return undefined;
  }
  if (c === 'forced') return 'Forced';
  if (c.includes('director')) return 'Commentary';
  if (c.endsWith('_cc')) return 'Closed captions';
  if (c === 'large') return 'Large';
  if (c === 'children') return 'Children';
  return undefined;
}

/** lsdvd's machine-readable output (`lsdvd -a -c -d -n -s -v -Oj`) as title infos plus the disc title. */
export function parseLsdvd(output: string): { discTitle?: string; titles: DvdTitleInfo[] } {
  const doc = lsdvdDocument(output);
  const seen = new Set<number>();
  const titles: DvdTitleInfo[] = [];
  for (const t of list<LsdvdTrack>(doc.track)) {
    const number = int(t.ix);
    if (!number || number < 1 || number > MAX_TITLES || seen.has(number)) continue;
    seen.add(number);
    const vts = int(t.vts) ?? 0;
    const durationSeconds = Math.max(0, num(t.length) ?? 0);
    const chapterLengths = list<{ length?: unknown }>(t.chapter).map((c) => Math.max(0, num(c.length) ?? 0));
    const cells = list<{ first_sector?: unknown; last_sector?: unknown }>(t.cell)
      .map((c) => [int(c.first_sector), int(c.last_sector)] as const)
      .filter((c): c is readonly [number, number] => c[0] !== undefined && c[1] !== undefined && c[1] >= c[0]);
    const info: DvdTitleInfo = {
      number,
      vts,
      durationSeconds,
      chapters: chapterLengths.length || (durationSeconds > 0 ? 1 : 0),
      ...(chapterLengths.length ? { chapterStarts: startsFromLengths(chapterLengths) } : {}),
      angles: Math.max(1, int(t.angles) ?? 1),
      width: int(t.width) ?? 0,
      height: int(t.height) ?? 0,
      frameRate: rateText(num(t.fps)),
      ...optional('aspect', aspectText(str(t.aspect))),
      // lsdvd's JSON does not say which MPEG video it is; MPEG-1 DVDs exist but are rare, and ffprobe corrects it
      videoCodec: CODEC.mpeg2,
      audio: list<LsdvdStream>(t.audio).map((a, index) =>
        stream<DvdAudioStream>({
          index,
          streamId: hexId(str(a.streamid)),
          codec: lsdvdAudioCodec(str(a.format)),
          language: normaliseLanguage(str(a.langcode)),
          channels: positive(int(a.channels)),
          sampleRate: positive(int(a.frequency)),
          name: lsdvdContent(str(a.content), 'audio'),
        }),
      ),
      subtitles: list<LsdvdStream>(t.subp).map((s, index) =>
        stream<DvdSubtitleStream>({ index, streamId: hexId(str(s.streamid)), language: normaliseLanguage(str(s.langcode)), name: lsdvdContent(str(s.content), 'subtitle') }),
      ),
      sizeBytes: cellBytes(cells),
      reader: 'lsdvd',
    };
    const ttn = int(t.ttn);
    if (cells.length) programChain.set(info, `vts${vts}:cells${cells.map(([a, b]) => `${a}-${b}`).join(',')}`);
    else if (vts && ttn) programChain.set(info, `vts${vts}:ttn${ttn}`);
    titles.push(info);
  }
  titles.sort((a, b) => a.number - b.number);
  const label = cleanLabel(str(doc.title));
  // lsdvd reads the label from the device; for a copied folder there is none and it prints "unknown"
  return { ...(label && label.toLowerCase() !== 'unknown' ? { discTitle: label } : {}), titles };
}

/** Chapter starts from chapter lengths: 0, then the running sum, to the millisecond. */
function startsFromLengths(lengths: number[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const len of lengths) {
    starts.push(round3(at));
    at += len;
  }
  return starts;
}

/** The bytes a title's cells cover: the union of their sector ranges, so a cell played twice counts once. */
function cellBytes(cells: readonly (readonly [number, number])[]): number {
  const sorted = [...cells].sort((a, b) => a[0] - b[0]);
  let sectors = 0;
  let end = -1;
  for (const [first, last] of sorted) {
    const from = Math.max(first, end + 1);
    if (last >= from) sectors += last - from + 1;
    end = Math.max(end, last);
  }
  return sectors * SECTOR;
}

// ---- ffprobe ----------------------------------------------------------------------------------------

interface FfStream {
  codec_type?: string;
  codec_name?: string;
  id?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  avg_frame_rate?: string;
  display_aspect_ratio?: string;
  channels?: number;
  sample_rate?: string;
  duration?: string;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
}

interface FfDoc {
  streams?: FfStream[];
  chapters?: { start_time?: string }[];
  format?: { duration?: string };
}

/** FFmpeg's audio codec names on a DVD; dvdvideo calls MPEG-1 layer II "mp1", and DVD-Video has no layer I. */
function ffAudioCodec(name: string): string {
  switch (name) {
    case 'ac3':
      return CODEC.ac3;
    case 'eac3':
      return CODEC.eac3;
    case 'dts':
      return CODEC.dts;
    case 'mp1':
    case 'mp2':
    case 'mp3':
      return CODEC.mp2;
    default:
      return name.startsWith('pcm_') ? CODEC.lpcm : name.toUpperCase() || 'Unknown';
  }
}

function ffVideoCodec(name: string): string {
  if (name === 'mpeg2video') return CODEC.mpeg2;
  if (name === 'mpeg1video') return CODEC.mpeg1;
  return name.toUpperCase() || CODEC.mpeg2;
}

/** A track name from FFmpeg's dispositions, and for a 16:9 title's subpicture variants which one it is. */
function ffStreamName(s: FfStream, kind: 'audio' | 'subtitle'): string | undefined {
  const parts: string[] = [];
  const viewport = s.tags?.VIEWPORT ?? s.tags?.viewport;
  if (kind === 'subtitle' && viewport && !/^(widescreen|fullscreen)$/i.test(viewport)) parts.push(viewport);
  const d = s.disposition ?? {};
  if (d.forced) parts.push('Forced');
  if (d.comment) parts.push('Commentary');
  if (d.visual_impaired) parts.push('Visually impaired');
  if (d.hearing_impaired) parts.push('Hearing impaired');
  return parts.length ? parts.join(', ') : undefined;
}

/**
 * `ffprobe -f dvdvideo -title N -show_format -show_streams -show_chapters -of json` output as one title info.
 * ffprobe knows nothing of the title set, the angles or the cells: `vts` is 0, `angles` 1 and `sizeBytes` 0,
 * for the caller to fill when it can. It drops the chapter of a single-chapter title, which is still one chapter.
 */
export function parseFfprobeDvd(json: string, titleNumber: number): DvdTitleInfo {
  let doc: FfDoc;
  try {
    doc = JSON.parse(json) as FfDoc;
  } catch {
    throw new Error(`ffprobe printed no readable description of title ${titleNumber}`);
  }
  const streams = Array.isArray(doc?.streams) ? doc.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error(streams.length ? `Title ${titleNumber} has no video stream` : `ffprobe found no title ${titleNumber}`);
  const durationSeconds = Math.max(0, num(doc.format?.duration) ?? num(video.duration) ?? 0);
  const starts = (Array.isArray(doc.chapters) ? doc.chapters : [])
    .map((c) => num(c.start_time))
    .filter((s): s is number => s !== undefined && s >= 0)
    .map(round3)
    .sort((a, b) => a - b);
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const subs = streams.filter((s) => s.codec_type === 'subtitle');
  return {
    number: titleNumber,
    vts: 0,
    durationSeconds,
    chapters: starts.length || (durationSeconds > 0 ? 1 : 0),
    ...(starts.length ? { chapterStarts: starts } : durationSeconds > 0 ? { chapterStarts: [0] } : {}),
    angles: 1,
    width: positive(video.width) ?? 0,
    height: positive(video.height) ?? 0,
    frameRate: rateText(fraction(video.r_frame_rate) ?? fraction(video.avg_frame_rate)),
    ...optional('aspect', aspectText(video.display_aspect_ratio ?? '')),
    videoCodec: ffVideoCodec(video.codec_name ?? ''),
    audio: audio.map((a, index) =>
      stream<DvdAudioStream>({
        index,
        streamId: hexId(a.id ?? ''),
        codec: ffAudioCodec(a.codec_name ?? ''),
        language: normaliseLanguage(a.tags?.language),
        channels: positive(a.channels),
        sampleRate: positive(int(a.sample_rate)),
        name: ffStreamName(a, 'audio'),
      }),
    ),
    subtitles: subs.map((s, index) => stream<DvdSubtitleStream>({ index, streamId: hexId(s.id ?? ''), language: normaliseLanguage(s.tags?.language), name: ffStreamName(s, 'subtitle') })),
    sizeBytes: 0,
    reader: 'ffprobe',
  };
}

// ---- VIDEO_TS.IFO -----------------------------------------------------------------------------------

/** One entry of the title table (TT_SRPT) in VIDEO_TS.IFO. */
export interface DvdTitleTableEntry {
  /** The title number, 1-based: the entry's place in the table. */
  number: number;
  /** The title set (VTS_nn) and the title's number within it. */
  vts: number;
  ttn: number;
  /** Chapters (parts of title) and angles, as the table states them. */
  chapters: number;
  angles: number;
}

/**
 * The title table of a VIDEO_TS.IFO: the sector of TT_SRPT is at 0xC4; TT_SRPT holds the title count, then a
 * 12-byte entry per title (angles at +1, chapters at +2, title set at +6, its title number at +7). Throws when
 * the file is not a video manager IFO or the table is not inside it. Entries that point at no title set are left out.
 */
export function parseVmgTitleTable(buf: Buffer): DvdTitleTableEntry[] {
  if (buf.length < 0xc8 || buf.toString('latin1', 0, 12) !== 'DVDVIDEO-VMG') throw new Error('VIDEO_TS.IFO is not a DVD-Video manager IFO');
  const sector = buf.readUInt32BE(0xc4);
  const at = sector * SECTOR;
  if (!sector || at + 8 > buf.length) throw new Error('VIDEO_TS.IFO holds no title table');
  const count = buf.readUInt16BE(at);
  if (count < 1 || count > MAX_TITLES) throw new Error(`VIDEO_TS.IFO lists ${count} titles`);
  const out: DvdTitleTableEntry[] = [];
  for (let i = 0; i < count; i++) {
    const e = at + 8 + i * 12;
    if (e + 12 > buf.length) break;
    const vts = buf[e + 6];
    const ttn = buf[e + 7];
    if (vts < 1 || vts > 99 || ttn < 1) continue;
    out.push({ number: i + 1, vts, ttn, chapters: buf.readUInt16BE(e + 2), angles: Math.max(1, buf[e + 1]) });
  }
  return out;
}

/**
 * Titles sized from their title set's VOBs (VTS_nn_1.VOB ... VTS_nn_9.VOB), shared out by duration among the
 * titles of that set and never more than DVD-Video's maximum rate allows; a title whose set is unknown keeps its
 * size. An estimate for when the cells are not known: titles of one set can overlap.
 */
export function shareTitleSetBytes(titles: DvdTitleInfo[], setBytes: Map<number, number>): DvdTitleInfo[] {
  const seconds = new Map<number, number>();
  for (const t of titles) if (t.vts) seconds.set(t.vts, (seconds.get(t.vts) ?? 0) + t.durationSeconds);
  return titles.map((t) => {
    const bytes = setBytes.get(t.vts);
    const total = seconds.get(t.vts);
    if (!bytes || !total || t.durationSeconds <= 0) return t;
    return { ...t, sizeBytes: Math.round(Math.min((bytes * t.durationSeconds) / total, t.durationSeconds * MAX_BYTES_PER_SECOND)) };
  });
}

async function readVmgIfo(root: string, signal?: AbortSignal): Promise<Buffer> {
  const dir = await childPath(root, 'VIDEO_TS', signal);
  if (!dir) throw new Error('no VIDEO_TS folder');
  let lastError: Error | undefined;
  // the .BUP is the disc's own backup of the .IFO, byte for byte
  for (const name of ['VIDEO_TS.IFO', 'VIDEO_TS.BUP']) {
    try {
      const file = await childPath(dir, name, signal);
      if (!file) continue;
      return await readHead(file, VMG_READ_BYTES, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      lastError = e as Error;
    }
  }
  throw lastError ?? new Error('no VIDEO_TS.IFO');
}

/** The first bytes of a file in the source; bounded (exec.ts), as every read of the source is. */
async function readHead(file: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
  const read = async () => {
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  };
  return bounded(read(), `Reading ${file}`, signal);
}

/** Bytes of each title set's title VOBs in a folder (not VTS_nn_0.VOB, which is the set's menus). */
async function titleSetBytes(root: string, signal?: AbortSignal): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const dir = await childPath(root, 'VIDEO_TS', signal);
  if (!dir) return out;
  for (const name of await bounded(fs.promises.readdir(dir), `Listing ${dir}`, signal)) {
    const m = /^VTS_(\d{2})_[1-9]\.VOB$/i.exec(name);
    if (!m) continue;
    const st = await bounded(fs.promises.stat(path.join(dir, name)), `Reading ${name}`, signal).catch((e: unknown) => {
      if (signal?.aborted) throw e;
      return null;
    });
    if (st?.isFile()) out.set(Number(m[1]), (out.get(Number(m[1])) ?? 0) + st.size);
  }
  return out;
}

// ---- the title list ---------------------------------------------------------------------------------

/**
 * Titles that play exactly the program chain of a lower-numbered title, which MakeMKV lists once. Pure: the
 * program chain comes from the reader that produced the titles (see programChain); titles without one are kept.
 */
export function dropSameProgramChain(titles: DvdTitleInfo[]): { kept: DvdTitleInfo[]; dropped: { number: number; sameAs: number }[] } {
  const first = new Map<string, number>();
  const kept: DvdTitleInfo[] = [];
  const dropped: { number: number; sameAs: number }[] = [];
  for (const t of [...titles].sort((a, b) => a.number - b.number)) {
    const key = programChain.get(t);
    const sameAs = key === undefined ? undefined : first.get(key);
    if (sameAs !== undefined) {
      dropped.push({ number: t.number, sameAs });
      continue;
    }
    if (key !== undefined) first.set(key, t.number);
    kept.push(t);
  }
  return { kept, dropped };
}

/** Below this, video without sound is a run of still pictures, not a film: 1 Mbit/s. */
const STILL_GALLERY_BYTES_PER_SECOND = 125_000;

/**
 * A still-picture gallery: a title with no audio whose cells hold almost no data for their running time (each
 * cell is one picture held for some seconds). FFmpeg's DVD reader returns one frame of it and stops, so it
 * cannot be ripped, and a failed title stops the titles after it. Pure. A title of unknown size is never one.
 */
export function isStillGallery(t: DvdTitleInfo): boolean {
  return t.audio.length === 0 && t.sizeBytes > 0 && t.durationSeconds > 0 && t.sizeBytes / t.durationSeconds < STILL_GALLERY_BYTES_PER_SECOND;
}

/** The titles that reach the minimum, as DiscTitles numbered 0..N-1 in title-number order. */
export function dvdTitles(titles: DvdTitleInfo[], minLengthSeconds: number): DiscTitle[] {
  const min = Math.max(0, minLengthSeconds || 0);
  return titles
    .filter((t) => t.durationSeconds > 0 && t.durationSeconds >= min)
    .sort((a, b) => a.number - b.number)
    .map((t, id) =>
      nativeTitle({
        id,
        name: `Title ${t.number}`,
        durationSeconds: t.durationSeconds,
        sizeBytes: t.sizeBytes > 0 ? t.sizeBytes : estimateBytes(t.durationSeconds),
        chapters: t.chapters,
        sourceTitleId: t.number,
        video: { codec: t.videoCodec, resolution: t.width && t.height ? `${t.width}x${t.height}` : undefined, frameRate: t.frameRate || undefined },
        audio: t.audio.map((a) => ({ codec: a.codec, language: a.language, channels: a.channels, name: a.name })),
        subtitles: t.subtitles.map((s) => ({ codec: CODEC.vobsub, language: s.language })),
      }),
    );
}

/** A size from the running time alone, at a typical DVD rate: what a title gets when nothing on the disc says more. */
function estimateBytes(seconds: number): number {
  return Math.max(SECTOR, Math.round(seconds * TYPICAL_BYTES_PER_SECOND));
}

// ---- reading ----------------------------------------------------------------------------------------

/** Read a DVD source into a DiscInfo. Rejects only when the disc as a whole cannot be read. */
export async function scanDvd(src: NativeSource, opts: DvdScanOptions): Promise<DiscInfo> {
  const { tools, signal } = opts;
  const min = Math.max(0, opts.minLengthSeconds || 0);
  const messages: string[] = [];
  let table: DvdTitleInfo[] | null = null;
  let discTitle: string | undefined;
  let withStreams = false;
  let lsdvdError = '';
  if (tools.lsdvd.available) {
    try {
      const read = await readLsdvd(src, tools, signal);
      table = read.titles;
      discTitle = read.discTitle;
      messages.push(`lsdvd read ${read.titles.length} title(s) from the title table`);
    } catch (e) {
      if (isAbort(e, signal)) throw e;
      lsdvdError = errorText(e);
      messages.push(`${lsdvdError}${tools.ffprobe.available ? '; reading the titles with ffprobe instead' : ''}`);
    }
  }
  if (!table) {
    if (!tools.ffprobe.available) throw new Error(safeText(`Could not read the titles of ${src.path}${lsdvdError ? ` (${lsdvdError}; ffprobe is not available)` : ': neither lsdvd nor ffprobe is available'}`));
    try {
      table = await titlesFromFfprobe(src, tools, signal, messages);
    } catch (e) {
      if (isAbort(e, signal)) throw e;
      throw new Error(safeText(`Could not read the titles of ${src.path} (${[lsdvdError, `ffprobe: ${errorText(e)}`].filter(Boolean).join('; ')})`));
    }
    withStreams = true;
  }

  const long = table.filter((t) => t.durationSeconds > 0 && t.durationSeconds >= min);
  const empty = table.filter((t) => t.durationSeconds <= 0);
  const short = table.filter((t) => t.durationSeconds > 0 && t.durationSeconds < min);
  if (empty.length) messages.push(`${empty.length} title(s) without a running time left out (${titleList(empty)})`);
  if (short.length) messages.push(`${short.length} title(s) shorter than ${min}s left out (${titleList(short)})`);
  const { kept, dropped } = dropSameProgramChain(long);
  for (const d of dropped) messages.push(`Title ${d.number} plays the same program chain as title ${d.sameAs}: listed once, as title ${d.sameAs}`);

  let titles = kept;
  if (!withStreams && tools.ffprobe.available) titles = await withFfprobeStreams(src, kept, tools, signal, messages);
  else if (!withStreams && kept.length) messages.push('ffprobe is not available: streams are listed as the IFO declares them, which can differ from the order the rip writes them in');

  const stills = titles.filter(isStillGallery);
  if (stills.length) {
    messages.push(`${stills.length} title(s) left out as still-picture galleries, no sound and almost no video data, which FFmpeg's DVD reader cannot rip (${titleList(stills)})`);
    titles = titles.filter((t) => !isStillGallery(t));
  }

  const volumeName = await volumeLabel(src, discTitle, signal);
  return { type: 'dvd', name: volumeName || ownName(src), volumeName, titles: dvdTitles(titles, min), messages };
}

/** One title, read again for the rip: its streams in FFmpeg's order. Rejects when the disc has no such title. */
export async function readDvdTitle(src: NativeSource, titleNumber: number, opts: { tools: NativeToolsInfo; signal?: AbortSignal }): Promise<DvdTitleInfo> {
  const { tools, signal } = opts;
  if (!Number.isInteger(titleNumber) || titleNumber < 1 || titleNumber > MAX_TITLES) throw new Error(`${titleNumber} is not a DVD title number (1-${MAX_TITLES})`);
  if (tools.ffprobe.available) {
    const t = await probeTitle(src, titleNumber, tools, signal);
    if (!tools.lsdvd.available) return t;
    // lsdvd adds what FFmpeg does not say: the title set, the angles, the cells' size, a lone chapter
    try {
      const l = (await readLsdvd(src, tools, signal, titleNumber)).titles.find((x) => x.number === titleNumber);
      if (l) return { ...t, vts: l.vts, chapters: l.chapters, chapterStarts: l.chapterStarts ?? t.chapterStarts, angles: l.angles, sizeBytes: l.sizeBytes };
    } catch (e) {
      if (isAbort(e, signal)) throw e;
    }
    return t;
  }
  if (tools.lsdvd.available) {
    const l = (await readLsdvd(src, tools, signal, titleNumber)).titles.find((x) => x.number === titleNumber);
    if (!l) throw new NoSuchTitle(`The disc has no title ${titleNumber}`);
    return l;
  }
  throw new Error('Neither ffprobe nor lsdvd is available to read DVD titles');
}

async function readLsdvd(src: NativeSource, tools: NativeToolsInfo, signal: AbortSignal | undefined, title?: number): Promise<{ discTitle?: string; titles: DvdTitleInfo[] }> {
  // "--": a path that starts with "-" is still the path (lsdvd would read it as options and open the drive instead)
  const args = ['-a', '-c', '-d', '-n', '-s', '-v', '-Oj', ...(title ? ['-t', String(title)] : []), '--', src.path];
  const r = await runTool(tools.lsdvd.path, args, { timeoutMs: LSDVD_TIMEOUT_MS, signal, maxBuffer: 16 * 1024 * 1024 });
  if (r.code !== 0) {
    // "Only 4 titles on this disc!" (exit 5) is lsdvd's answer to -t past the end
    if (title && /only \d+ titles?/i.test(`${r.stderr}\n${r.stdout}`)) throw new NoSuchTitle(`The disc has no title ${title}`);
    throw new Error(`lsdvd exited with ${exitText(r)}${reasonText(r)}`);
  }
  return parseLsdvd(r.stdout);
}

async function probeTitle(src: NativeSource, n: number, tools: NativeToolsInfo, signal: AbortSignal | undefined): Promise<DvdTitleInfo> {
  // the IFO's chapter times, no -preindex: that reads the whole title twice, and the rip decides on it
  const args = ['-hide_banner', '-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', '-f', 'dvdvideo', '-title', String(n), '-i', src.path];
  let r: RunResult;
  try {
    r = await runTool(tools.ffprobe.path, args, { timeoutMs: PROBE_TIMEOUT_MS, signal, maxBuffer: 8 * 1024 * 1024 });
  } catch (e) {
    if (isAbort(e, signal)) throw e;
    throw new Error(`ffprobe could not read title ${n}: ${errorText(e)}`);
  }
  if (r.code !== 0) {
    if (/title \d+ not found/i.test(r.stderr)) throw new NoSuchTitle(`The disc has no title ${n}`);
    throw new Error(`ffprobe could not read title ${n}: ${exitText(r)}${reasonText(r)}`);
  }
  return parseFfprobeDvd(r.stdout, n);
}

/** Every title with ffprobe, for when lsdvd is missing or failed. */
async function titlesFromFfprobe(src: NativeSource, tools: NativeToolsInfo, signal: AbortSignal | undefined, messages: string[]): Promise<DvdTitleInfo[]> {
  let table: DvdTitleTableEntry[] | null = null;
  let lastError = '';
  if (src.container === 'folder') {
    try {
      table = parseVmgTitleTable(await readVmgIfo(src.path, signal));
    } catch (e) {
      if (isAbort(e, signal)) throw e;
      messages.push(`VIDEO_TS.IFO: ${errorText(e)}; looking for titles one number at a time`);
    }
  }
  if (!table) {
    const titles = await probeUntilMissing(src, tools, signal, messages);
    messages.push(`ffprobe read ${titles.length} title(s); sizes are estimated from the running time`);
    return titles;
  }
  const found = await mapLimit(table, PROBE_CONCURRENCY, async (e) => {
    try {
      const t = await probeTitle(src, e.number, tools, signal);
      return { ...t, vts: e.vts, angles: e.angles, chapters: e.chapters || t.chapters };
    } catch (err) {
      if (isAbort(err, signal)) throw err;
      lastError = errorText(err);
      messages.push(`${lastError}; title left out`);
      return null;
    }
  });
  const read = found.filter((t): t is DvdTitleInfo => t !== null);
  if (!read.length && table.length) throw new Error(`none of the ${table.length} title(s) VIDEO_TS.IFO lists could be read (${lastError})`);
  const sized = shareTitleSetBytes(
    read,
    await titleSetBytes(src.path, signal).catch((e: unknown) => {
      if (isAbort(e, signal)) throw e;
      return new Map<number, number>();
    }),
  );
  const byNumber = new Map(table.map((e) => [e.number, e]));
  for (const t of sized) {
    const e = byNumber.get(t.number);
    if (e) programChain.set(t, `vts${e.vts}:ttn${e.ttn}`);
  }
  messages.push(`ffprobe read ${sized.length} of the ${table.length} title(s) VIDEO_TS.IFO lists; sizes are estimated from the title sets' VOBs`);
  return sized;
}

/** Titles 1, 2, ... until FFmpeg says there is no such title: the title table of an image nothing else here can read. */
async function probeUntilMissing(src: NativeSource, tools: NativeToolsInfo, signal: AbortSignal | undefined, messages: string[]): Promise<DvdTitleInfo[]> {
  const out: DvdTitleInfo[] = [];
  let failed = 0;
  let lastError = '';
  for (let first = 1; first <= MAX_TITLES; first += PROBE_CONCURRENCY) {
    const numbers = Array.from({ length: Math.min(PROBE_CONCURRENCY, MAX_TITLES - first + 1) }, (_, i) => first + i);
    const results = await Promise.all(numbers.map((n) => probeTitle(src, n, tools, signal).then((t) => ({ n, t }), (e: unknown) => ({ n, e }))));
    let end = false;
    for (const r of results) {
      if ('t' in r) {
        out.push(r.t);
        continue;
      }
      if (isAbort(r.e, signal)) throw r.e;
      if (r.e instanceof NoSuchTitle) {
        end = true;
        break;
      }
      failed++;
      lastError = errorText(r.e);
      messages.push(`${lastError}; title left out`);
    }
    if (end) break;
    // nothing readable and no end of the table in sight: the disc itself is the problem
    if (!out.length && failed >= numbers.length) throw new Error(`no title could be read (${lastError})`);
  }
  return out;
}

/**
 * The lsdvd titles with FFmpeg's streams, which is what the rip writes. A title FFmpeg cannot read keeps lsdvd's
 * streams (and the rip will probably fail on it, which is said); one FFmpeg says does not exist is left out.
 */
async function withFfprobeStreams(src: NativeSource, titles: DvdTitleInfo[], tools: NativeToolsInfo, signal: AbortSignal | undefined, messages: string[]): Promise<DvdTitleInfo[]> {
  const merged = await mapLimit(titles, PROBE_CONCURRENCY, async (l) => {
    let f: DvdTitleInfo;
    try {
      f = await probeTitle(src, l.number, tools, signal);
    } catch (e) {
      if (isAbort(e, signal)) throw e;
      if (e instanceof NoSuchTitle) {
        messages.push(`Title ${l.number} left out: lsdvd lists it, but FFmpeg's DVD reader finds no such title`);
        return null;
      }
      messages.push(`${errorText(e)}; its streams are listed as the IFO declares them`);
      return l;
    }
    const counts = (t: DvdTitleInfo) => `${t.audio.length} audio / ${t.subtitles.length} subtitle`;
    if (streamShape(f) !== streamShape(l)) messages.push(`Title ${l.number}: FFmpeg reads ${counts(f)} stream(s) where the IFO declares ${counts(l)}; listed as FFmpeg reads them, which is what the rip writes`);
    return {
      ...l,
      width: f.width || l.width,
      height: f.height || l.height,
      frameRate: f.frameRate || l.frameRate,
      ...optional('aspect', f.aspect ?? l.aspect),
      videoCodec: f.videoCodec,
      // a name FFmpeg does not give is taken from the IFO's entry only when it is plainly the same stream
      audio: f.audio.map((a) => (a.name ? a : { ...a, ...optional('name', l.audio.find((x) => x.streamId === a.streamId && x.language === a.language && x.codec === a.codec)?.name) })),
      subtitles: f.subtitles.map((s) => (s.name ? s : { ...s, ...optional('name', l.subtitles.find((x) => x.streamId === s.streamId && x.language === s.language)?.name) })),
    } satisfies DvdTitleInfo;
  });
  return merged.filter((t): t is DvdTitleInfo => t !== null);
}

/** What a scan shows of a title's streams, for telling whether two readers agree. */
function streamShape(t: DvdTitleInfo): string {
  return [t.audio.map((a) => `${a.codec}:${a.language}`).join(','), t.subtitles.map((s) => s.language).join(',')].join('|');
}

/** The image's label (isoRead), else lsdvd's disc title, else none. */
async function volumeLabel(src: NativeSource, discTitle: string | undefined, signal?: AbortSignal): Promise<string> {
  if (src.container === 'iso') {
    try {
      const label = cleanLabel((await bounded(readIsoVolumeLabel(src.path), `Reading ${src.path}`, signal)) ?? '');
      if (label) return label;
    } catch (e) {
      // lsdvd read the same descriptors, when it ran
      if (isAbort(e, signal)) throw e;
    }
  }
  return discTitle ?? '';
}

/** The folder's or image's own name, for a disc without a label. */
function ownName(src: NativeSource): string {
  const base = path.basename(src.path);
  return src.container === 'iso' ? base.replace(/\.(iso|img)$/i, '') : base;
}

// ---- small helpers ----------------------------------------------------------------------------------

/** "title 3" or "titles 1, 2, 7", at most a dozen numbers. */
function titleList(titles: DvdTitleInfo[]): string {
  const numbers = titles.map((t) => t.number);
  return `title${numbers.length > 1 ? 's' : ''} ${numbers.slice(0, 12).join(', ')}${numbers.length > 12 ? ', ...' : ''}`;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function isAbort(e: unknown, signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted) || (e instanceof ToolError && e.kind === 'aborted');
}

/** Lines libdvdread and libdvdnav print for every folder and image, which say nothing about this one. */
const NOISE = /couldn't find device name|can't read name block|not a dvd-rom device|encrypted dvd support unavailable|no css library|readme\.css|for more information|^\*+$|^\*\*.*\*\*$|stream not found|couldn't read enough bytes for title/i;

/** The last line of a tool's output that says something, without FFmpeg's "[dvdvideo @ 0x...]" prefix. */
function reasonText(r: RunResult): string {
  const line = `${r.stderr}\n${r.stdout}`
    .split(/\r?\n/)
    .map((l) => l.replace(/^\[[^\]]*@ 0x[0-9a-f]+\]\s*/i, '').replace(/^lib(dvdread|dvdnav):\s*/i, '').trim())
    .filter((l) => l && l !== '{' && l !== '}' && !NOISE.test(l))
    .pop();
  return line ? `: ${safeText(line)}` : '';
}

function exitText(r: RunResult): string {
  return r.code !== null ? `code ${r.code}` : `signal ${r.signal ?? 'unknown'}`;
}

function errorText(e: unknown): string {
  return safeText(e instanceof Error ? e.message : String(e));
}

/**
 * Never the phrases the disc manager takes for MakeMKV failing to open a drive (manager.ts isOpenFailure and the
 * unmount retry): a native read error must not start MakeMKV's retries.
 */
function safeText(s: string): string {
  return s.replace(/could not open the disc/gi, 'could not read the disc').replace(/failed to open disc/gi, 'failed to read the disc');
}

function cleanLabel(s: string): string {
  return s.replace(CONTROL, '').replace(/�/g, '').trim();
}

function list<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as T[]) : [];
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}

function num(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function int(v: unknown): number | undefined {
  const n = num(v);
  return n === undefined ? undefined : Math.trunc(n);
}

function positive(n: number | undefined): number | undefined {
  return n !== undefined && n > 0 ? n : undefined;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** "30000/1001" -> 29.97..., "25/1" -> 25; undefined for "0/0". */
function fraction(s: string | undefined): number | undefined {
  const m = /^(\d+)\/(\d+)$/.exec((s ?? '').trim());
  if (!m || !Number(m[2])) return num(s);
  return Number(m[1]) / Number(m[2]);
}

/** A frame rate as MakeMKV writes it: "25", "29.97", "23.976"; '' when unknown. */
function rateText(fps: number | undefined): string {
  return fps && fps > 0 ? String(round3(fps)) : '';
}

/** "16/9" or "16:9" -> "16:9"; undefined for lsdvd's "?". */
function aspectText(s: string): string | undefined {
  const m = /^\s*(\d+)\s*[:/]\s*(\d+)\s*$/.exec(s);
  return m ? `${m[1]}:${m[2]}` : undefined;
}

/**
 * A stream id from "0x80": FFmpeg names MPEG audio by its PES start code (0x1c0 + n), the IFO and lsdvd by the
 * stream id (0xc0 + n); stored as the stream id, as types.ts documents it.
 */
function hexId(s: string): number | undefined {
  const m = /^\s*0x([0-9a-f]+)\s*$/i.exec(s);
  if (!m) return undefined;
  const id = parseInt(m[1], 16);
  return id >= 0x1c0 && id <= 0x1c7 ? id - 0x100 : id;
}

/** `{ key: value }`, or nothing when the value is undefined, for spreading into an object. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

/** A stream object without its undefined fields, so it compares and serialises cleanly. */
function stream<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}
