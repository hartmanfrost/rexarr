/**
 * Blu-ray playlists (BDMV/PLAYLIST/*.mpls) and clip information (BDMV/CLIPINF/*.clpi), read in TypeScript.
 *
 * Pure: a Buffer in, the model of types.ts out, no file system and no processes. Everything is big-endian.
 *
 *   MPLS  "MPLS" + version ("0100" / "0200", UHD "0240" / "0300"), then the start addresses of PlayList,
 *         PlayListMark and ExtensionData. PlayList holds the play items (clip name, codec id, IN/OUT time in
 *         45 kHz ticks, connection condition, multi-angle entries, and each item's STN table: per stream its
 *         PID, coding type, language, video format / frame rate, audio presentation type / sampling frequency).
 *         PlayListMark holds the marks; entry marks (type 1) are the chapters.
 *   CLPI  "HDMV" + version, SequenceInfo (STC sequences with presentation start / end), ProgramInfo (the
 *         streams by PID, with the same coding info), TS_recording_rate.
 *
 * The layouts follow the BD-ROM format as libbluray reads it (bdnav/mpls_parse.c, clpi_parse.c). Every block
 * carries its own length, and the reader always moves on by that length rather than by the fields it
 * understood, so padding, fields of newer versions (UHD's HDR flags) and unknown coding types are skipped
 * without being misread. Every read is bounds-checked against the block it belongs to: a file that is cut
 * short or does not add up throws BdParseError, never a RangeError.
 *
 * Tests in mpls.test.ts build small playlists byte by byte; no disc is needed.
 */
import type { BdClipInfo, BdMark, BdPlayItem, BdPlaylist, BdStream } from './types.js';
import { CODEC, playlistNumber } from './model.js';

/** 45 kHz: the clock of IN_time, OUT_time and mark_time_stamp. */
const TICKS_PER_SECOND = 45_000;
/** Chapter starts closer together than this are one chapter. */
const CHAPTER_MERGE_TICKS = TICKS_PER_SECOND / 2;

/** Versions libbluray accepts; 0240 and 0300 are UHD discs. */
const VERSIONS = new Set(['0100', '0200', '0240', '0300']);

/** Why an .mpls or .clpi could not be read: wrong magic, unsupported version, cut short, or inconsistent. */
export class BdParseError extends Error {
  constructor(
    readonly file: string,
    message: string,
    /** The byte offset the problem was found at, when there is one. */
    readonly offset?: number,
  ) {
    super(`${file}: ${message}${offset === undefined ? '' : ` (at byte ${offset})`}`);
    this.name = 'BdParseError';
  }
}

/** A window [pos, end) of the file that every read stays inside. */
class Block {
  constructor(
    private readonly buf: Buffer,
    private readonly file: string,
    private readonly what: string,
    public pos: number,
    readonly end: number,
  ) {}

  private need(n: number): number {
    const at = this.pos;
    if (n < 0 || at + n > this.end) throw new BdParseError(this.file, `${this.what} is cut short`, at);
    this.pos += n;
    return at;
  }

  u8(): number {
    return this.buf[this.need(1)];
  }

  u16(): number {
    return this.buf.readUInt16BE(this.need(2));
  }

  u32(): number {
    return this.buf.readUInt32BE(this.need(4));
  }

  ascii(n: number): string {
    const at = this.need(n);
    return this.buf.toString('latin1', at, at + n);
  }

  skip(n: number): void {
    this.need(n);
  }

  /** The next `len` bytes as a block of their own; this one moves past them. */
  take(len: number, what: string): Block {
    const at = this.need(len);
    return new Block(this.buf, this.file, what, at, at + len);
  }

  /** A u32 length at `start` (an address from the file header) and the block it covers. */
  static at(buf: Buffer, file: string, start: number, what: string): Block {
    const whole = new Block(buf, file, what, 0, buf.length);
    if (!Number.isInteger(start) || start < 8 || start > buf.length) throw new BdParseError(file, `${what} starts outside the file`, start);
    whole.pos = start;
    const len = whole.u32();
    return whole.take(len, what);
  }
}

/** "MPLS0200" / "HDMV0300": the magic and a known version, or BdParseError. */
function checkHeader(buf: Buffer, file: string, magic: string): string {
  if (buf.length < 8 || buf.toString('latin1', 0, 4) !== magic) throw new BdParseError(file, `not a ${magic === 'MPLS' ? 'playlist (MPLS)' : 'clip information (CLPI)'} file`);
  const version = buf.toString('latin1', 4, 8);
  if (!VERSIONS.has(version)) throw new BdParseError(file, `unsupported version "${version.replace(/[^\x20-\x7e]/g, '?')}"`, 4);
  return version;
}

/** A u32 from the fixed header, which every file of the kind has. */
function headerAddress(buf: Buffer, file: string, offset: number): number {
  if (offset + 4 > buf.length) throw new BdParseError(file, 'header is cut short', offset);
  return buf.readUInt32BE(offset);
}

/** "00001": a clip's five digits. Anything else (a path, a name with dots) is refused, since bluray.ts and rip.ts build paths from it. */
function clipName(b: Block, file: string): string {
  const at = b.pos;
  const name = b.ascii(5);
  if (!/^\d{5}$/.test(name)) throw new BdParseError(file, `clip name "${name.replace(/[^\x20-\x7e]/g, '?')}" is not five digits`, at);
  return name;
}

// ---- coding types ---------------------------------------------------------------------------------

/** stream_coding_type -> codec name (model.ts CODEC) and kind. */
const CODING: Record<number, { codec: string; kind: BdStream['kind'] }> = {
  0x01: { codec: CODEC.mpeg1, kind: 'video' },
  0x02: { codec: CODEC.mpeg2, kind: 'video' },
  0x1b: { codec: CODEC.h264, kind: 'video' },
  // the dependent view of a 3D disc; it sits in the extension data's STN, rarely in the plain one
  0x20: { codec: CODEC.mvc, kind: 'video' },
  0x24: { codec: CODEC.hevc, kind: 'video' },
  0xea: { codec: CODEC.vc1, kind: 'video' },
  // MPEG-1 / MPEG-2 audio (not on BD-ROM, but on recordable discs)
  0x03: { codec: CODEC.mp2, kind: 'audio' },
  0x04: { codec: CODEC.mp2, kind: 'audio' },
  0x80: { codec: CODEC.lpcm, kind: 'audio' },
  0x81: { codec: CODEC.ac3, kind: 'audio' },
  0x82: { codec: CODEC.dts, kind: 'audio' },
  0x83: { codec: CODEC.truehd, kind: 'audio' },
  0x84: { codec: CODEC.eac3, kind: 'audio' },
  0x85: { codec: CODEC.dtsHdHra, kind: 'audio' },
  0x86: { codec: CODEC.dtsHdMa, kind: 'audio' },
  // secondary audio (commentary mixed over the main track): Dolby Digital Plus and DTS-HD LBR
  0xa1: { codec: CODEC.eac3, kind: 'audio' },
  0xa2: { codec: 'DTS Express', kind: 'audio' },
  0x90: { codec: CODEC.pgs, kind: 'subtitle' },
  0x91: { codec: CODEC.ig, kind: 'interactive' },
  0x92: { codec: CODEC.textst, kind: 'text' },
};

/** A stream_coding_type as a codec name of model.ts (CODEC.truehd for 0x83, CODEC.pgs for 0x90 ...); "0xNN" when unknown. */
export function bdCodec(codingType: number): string {
  return CODING[codingType]?.codec ?? `0x${codingType.toString(16).padStart(2, '0')}`;
}

/**
 * The kind of stream a stream_coding_type is. An unknown type counts as 'interactive', one of the kinds that are
 * listed and never ripped; parseMpls() takes the kind of an unknown type from the STN section it sits in instead.
 */
export function bdStreamKind(codingType: number): BdStream['kind'] {
  return CODING[codingType]?.kind ?? 'interactive';
}

/** video_format -> frame size. 1/3 and 2/7 are the interlaced and progressive forms of the same size. */
const VIDEO_SIZE: Record<number, string> = { 1: '720x480', 2: '720x576', 3: '720x480', 4: '1920x1080', 5: '1280x720', 6: '1920x1080', 7: '720x576', 8: '3840x2160' };
/** frame_rate -> frames per second, as MakeMKV writes them. */
const FRAME_RATE: Record<number, string> = { 1: '23.976', 2: '24', 3: '25', 4: '29.97', 6: '50', 7: '59.94' };
/**
 * audio_presentation_type -> channels. "Multi-channel" (6) does not say how many: a 7.1 TrueHD reads as 6 here,
 * and only the stream itself knows better. 12 is a stereo core with a multi-channel extension.
 */
const CHANNELS: Record<number, number> = { 1: 1, 3: 2, 6: 6, 12: 6 };
/** sampling_frequency -> Hz. 12 and 14 are 192 / 96 kHz extensions over a 48 kHz core. */
const SAMPLE_RATE: Record<number, number> = { 1: 48_000, 4: 96_000, 5: 192_000, 12: 192_000, 14: 96_000 };

/** ISO 639-2 as stored, lowercased; '' when blank or not three letters (NUL padding, spaces). */
function languageCode(raw: string): string {
  const c = raw.replace(/[\0 ]+$/g, '').toLowerCase();
  return /^[a-z]{3}$/.test(c) ? c : '';
}

/** The coding info both files share: the STN's stream_attributes and the CLPI's StreamCodingInfo begin alike. */
type CodingInfo = Omit<BdStream, 'kind' | 'pid' | 'secondary'>;

function codingInfo(b: Block): CodingInfo {
  const codingType = b.u8();
  const info: CodingInfo = { codingType, codec: bdCodec(codingType), language: '' };
  const kind = CODING[codingType]?.kind;
  if (kind === 'video') {
    const v = b.u8();
    const videoFormat = v >> 4;
    const frameRateCode = v & 0x0f;
    const resolution = VIDEO_SIZE[videoFormat];
    const frameRate = FRAME_RATE[frameRateCode];
    if (resolution) info.resolution = resolution;
    if (frameRate) info.frameRate = frameRate;
    info.videoFormat = videoFormat;
    info.frameRateCode = frameRateCode;
  } else if (kind === 'audio') {
    const a = b.u8();
    const audioPresentation = a >> 4;
    const sampleRateCode = a & 0x0f;
    const channels = CHANNELS[audioPresentation];
    const sampleRate = SAMPLE_RATE[sampleRateCode];
    if (channels) info.channels = channels;
    if (sampleRate) info.sampleRate = sampleRate;
    info.audioPresentation = audioPresentation;
    info.sampleRateCode = sampleRateCode;
    info.language = languageCode(b.ascii(3));
  } else if (codingType === 0x90 || codingType === 0x91) {
    info.language = languageCode(b.ascii(3));
  } else if (codingType === 0x92) {
    b.skip(1); // character_code
    info.language = languageCode(b.ascii(3));
  }
  return info;
}

/** A stream with only the fields that have a value, so results compare and serialise cleanly. */
function stream(kind: BdStream['kind'], pid: number, info: CodingInfo, secondary: boolean): BdStream {
  const s: BdStream = { kind, pid, ...info };
  if (secondary) s.secondary = true;
  return s;
}

// ---- MPLS -----------------------------------------------------------------------------------------

/** One stream_entry + stream_attributes of an STN table. */
function stnStream(stn: Block, section: BdStream['kind'], secondarySection: boolean): BdStream {
  const entry = stn.take(stn.u8(), 'STN stream entry');
  const streamType = entry.u8();
  let pid = 0;
  // 1: in the play item's own clip. 2 and 4: in a sub path's clip (out-of-mux), so not in the m2ts that
  // FFmpeg's bluray protocol reads. 3: a sub path's stream carried in the main clip (in-mux picture-in-picture).
  let mainPath = true;
  switch (streamType) {
    case 1:
      pid = entry.u16();
      break;
    case 2:
      entry.skip(2); // ref_to_SubPath_id, ref_to_subClip_entry_id
      pid = entry.u16();
      mainPath = false;
      break;
    case 3:
      entry.skip(1); // ref_to_SubPath_id
      pid = entry.u16();
      break;
    case 4:
      entry.skip(1);
      pid = entry.u16();
      mainPath = false;
      break;
    default:
      // an entry type the format does not define: where the stream lives is unknown, so it is never mapped
      mainPath = false;
  }
  const info = codingInfo(stn.take(stn.u8(), 'STN stream attributes'));
  // The kind follows the coding type; an unknown type keeps the kind of its section, so the scan can say what it skipped.
  const known = CODING[info.codingType]?.kind;
  // A stream outside the main clip, or of a coding type FFmpeg may not expose as a stream at all, is flagged
  // secondary: it is listed, but the rip does not map it.
  return stream(known ?? section, pid, info, secondarySection || !mainPath || !known);
}

/** A reference list of a secondary stream: a count, a reserved byte, the ids, and a pad byte to an even length. */
function skipRefs(stn: Block): void {
  const n = stn.u8();
  stn.skip(1);
  stn.skip(n + (n % 2));
}

/** STN_table: the streams a play item offers, in table order. */
function parseStn(stn: Block): BdStream[] {
  stn.skip(2);
  const video = stn.u8();
  const audio = stn.u8();
  const pg = stn.u8();
  const ig = stn.u8();
  const secondaryAudio = stn.u8();
  const secondaryVideo = stn.u8();
  const pipPg = stn.u8();
  // Dolby Vision enhancement layers (UHD); reserved, so 0, before version 0300
  const dv = stn.u8();
  stn.skip(4);
  const out: BdStream[] = [];
  for (let i = 0; i < video; i++) out.push(stnStream(stn, 'video', false));
  for (let i = 0; i < audio; i++) out.push(stnStream(stn, 'audio', false));
  for (let i = 0; i < pg; i++) out.push(stnStream(stn, 'subtitle', false));
  // picture-in-picture subtitles follow the PG entries, before IG
  for (let i = 0; i < pipPg; i++) out.push(stnStream(stn, 'subtitle', true));
  for (let i = 0; i < ig; i++) out.push(stnStream(stn, 'interactive', false));
  for (let i = 0; i < secondaryAudio; i++) {
    out.push(stnStream(stn, 'audio', true));
    skipRefs(stn); // the primary audio streams it can be mixed with
  }
  for (let i = 0; i < secondaryVideo; i++) {
    out.push(stnStream(stn, 'video', true));
    skipRefs(stn); // its secondary audio streams
    skipRefs(stn); // its picture-in-picture subtitles
  }
  for (let i = 0; i < dv; i++) out.push(stnStream(stn, 'video', true));
  return out;
}

function parsePlayItem(item: Block, file: string): { item: BdPlayItem; streams: BdStream[] } {
  const clip = clipName(item, file);
  const codecId = item.ascii(4).replace(/\0+$/, '');
  const flags = item.u16();
  const multiAngle = (flags >> 4) & 1;
  const connectionCondition = flags & 0x0f;
  const stcId = item.u8();
  const inAt = item.pos;
  const inTime = item.u32();
  const outTime = item.u32();
  if (outTime < inTime) throw new BdParseError(file, `play item ${clip} ends before it starts`, inAt);
  item.skip(8); // UO_mask_table
  item.skip(1); // PlayItem_random_access_flag
  item.skip(1); // still_mode
  item.skip(2); // still_time
  const pi: BdPlayItem = { clip, codecId, inTime, outTime, connectionCondition, stcId };
  if (multiAngle) {
    const angles = item.u8();
    item.skip(1); // is_different_audios, is_seamless_angle_change
    const angleClips: string[] = [];
    for (let a = 1; a < angles; a++) {
      angleClips.push(clipName(item, file));
      item.skip(4); // clip_codec_identifier
      item.skip(1); // ref_to_STC_id
    }
    if (angleClips.length) pi.angleClips = angleClips;
  }
  const streams = parseStn(item.take(item.u16(), 'STN table'));
  return { item: pi, streams };
}

/**
 * Parse one .mpls file. `file` is its name ("00800.mpls"), which sets BdPlaylist.file and .number.
 *
 * - `streams` is the STN table of the first play item, in table order (primary video, primary audio, PG,
 *   IG, secondary audio, secondary video), each with `codec` from bdCodec() and `language` lowercased.
 *   Picture-in-picture subtitles, secondary audio and video, Dolby Vision layers, and any stream that lives in a
 *   sub path's clip instead of the main one (out-of-mux) are flagged `secondary`: FFmpeg's bluray protocol
 *   reads the main clip only. A stream of an unknown coding type keeps the kind of its STN section, has codec
 *   "0xNN" and is flagged `secondary` too.
 * - `durationSeconds` is the sum over play items of (outTime - inTime) / 45000.
 * - `chapters` comes from chapterStarts().
 *
 * Throws on anything that is not an MPLS file or is cut short. A playlist that fails here is dropped by the
 * scan as `unreadable`; it never ends the scan.
 */
export function parseMpls(buf: Buffer, file: string): BdPlaylist {
  const name = file.split(/[\\/]/).pop() ?? file;
  const number = playlistNumber(name);
  if (number === null) throw new BdParseError(name, 'is not named like a playlist (00000.mpls)');
  checkHeader(buf, name, 'MPLS');
  const listStart = headerAddress(buf, name, 8);
  const markStart = headerAddress(buf, name, 12);

  const list = Block.at(buf, name, listStart, 'PlayList');
  list.skip(2);
  const itemCount = list.u16();
  list.u16(); // number_of_SubPaths: sub paths follow the play items and are not read
  const playItems: BdPlayItem[] = [];
  let streams: BdStream[] = [];
  const later: BdStream[] = [];
  for (let i = 0; i < itemCount; i++) {
    const parsed = parsePlayItem(list.take(list.u16(), `play item ${i}`), name);
    playItems.push(parsed.item);
    if (i === 0) streams = parsed.streams;
    else for (const s of parsed.streams) if (!streams.some((x) => x.pid === s.pid) && !later.some((x) => x.pid === s.pid)) later.push(s);
  }

  const markBlock = Block.at(buf, name, markStart, 'PlayListMark');
  const markCount = markBlock.u16();
  const marks: BdMark[] = [];
  for (let i = 0; i < markCount; i++) {
    markBlock.skip(1);
    const type = markBlock.u8();
    const playItem = markBlock.u16();
    const time = markBlock.u32();
    markBlock.skip(2); // entry_ES_PID
    markBlock.skip(4); // duration
    marks.push({ type, playItem, time });
  }

  return {
    file: name,
    number,
    playItems,
    streams,
    ...(later.length ? { laterStreams: later } : {}),
    marks,
    durationSeconds: itemTicks(playItems).reduce((sum, t) => sum + t, 0) / TICKS_PER_SECOND,
    chapters: chapterStarts(playItems, marks),
  };
}

/** Each play item's length in 45 kHz ticks. */
function itemTicks(items: BdPlayItem[]): number[] {
  return items.map((it) => Math.max(0, it.outTime - it.inTime));
}

/**
 * Chapter starts in seconds from the start of the playlist: each entry mark's time, less its play item's
 * IN_time, plus the durations of the play items before it. Sorted, duplicates within half a second merged,
 * marks outside their item dropped, and 0 first even when the disc has no mark there.
 *
 * A mark exactly at its item's OUT_time is the start of the next item and counts; a start that leaves less than
 * half a second before the end of the playlist is dropped like a duplicate, since it would be an empty chapter.
 * The arithmetic is done in ticks, so 10.01 s comes out as 10.01.
 */
export function chapterStarts(items: BdPlayItem[], marks: BdMark[]): number[] {
  const lengths = itemTicks(items);
  const offsets: number[] = [];
  let total = 0;
  for (const len of lengths) {
    offsets.push(total);
    total += len;
  }
  const starts: number[] = [];
  for (const m of marks) {
    if (m.type !== 1) continue;
    const it = items[m.playItem];
    if (!it || m.time < it.inTime || m.time > it.outTime) continue;
    starts.push(offsets[m.playItem] + (m.time - it.inTime));
  }
  starts.sort((a, b) => a - b);
  const kept = [0];
  for (const s of starts) {
    if (s - kept[kept.length - 1] < CHAPTER_MERGE_TICKS) continue;
    if (total - s < CHAPTER_MERGE_TICKS) continue;
    kept.push(s);
  }
  return kept.map((t) => t / TICKS_PER_SECOND);
}

// ---- CLPI -----------------------------------------------------------------------------------------

/** Parse one .clpi file. `clip` is its five digits ("00001"). Throws on anything that is not CLPI. */
export function parseClpi(buf: Buffer, clip: string): BdClipInfo {
  const m = /^(\d{5})(?:\.clpi)?$/i.exec((clip.split(/[\\/]/).pop() ?? clip).trim());
  const file = m ? `${m[1]}.clpi` : clip;
  if (!m) throw new BdParseError(file, 'is not named like clip information (00000.clpi)');
  checkHeader(buf, file, 'HDMV');
  const sequenceStart = headerAddress(buf, file, 8);
  const programStart = headerAddress(buf, file, 12);

  // ClipInfo always starts right after the 40-byte header
  const info = Block.at(buf, file, 40, 'ClipInfo');
  info.skip(2);
  info.skip(1); // clip_stream_type
  info.skip(1); // application_type
  info.skip(4); // is_ATC_delta and reserved bits
  const rate = info.u32();
  const out: BdClipInfo = { clip: m[1], sequences: [], streams: [] };
  if (rate > 0) out.recordingRate = rate;

  const seq = Block.at(buf, file, sequenceStart, 'SequenceInfo');
  seq.skip(1);
  const atcCount = seq.u8();
  for (let a = 0; a < atcCount; a++) {
    seq.skip(4); // SPN_ATC_start
    const stcCount = seq.u8();
    const offsetStcId = seq.u8();
    for (let s = 0; s < stcCount; s++) {
      seq.skip(2); // PCR_PID
      seq.skip(4); // SPN_STC_start
      const start = seq.u32();
      const end = seq.u32();
      out.sequences.push({ stcId: offsetStcId + s, start, end });
    }
  }

  const prog = Block.at(buf, file, programStart, 'ProgramInfo');
  prog.skip(1);
  const programCount = prog.u8();
  const seen = new Set<number>();
  for (let p = 0; p < programCount; p++) {
    prog.skip(4); // SPN_program_sequence_start
    prog.skip(2); // program_map_PID
    const streamCount = prog.u8();
    prog.skip(1); // number_of_groups
    for (let s = 0; s < streamCount; s++) {
      const pid = prog.u16();
      const coding = codingInfo(prog.take(prog.u8(), 'StreamCodingInfo'));
      // a clip with several program sequences lists its streams again in each; keep the first of each PID
      if (seen.has(pid)) continue;
      seen.add(pid);
      out.streams.push(stream(bdStreamKind(coding.codingType), pid, coding, false));
    }
  }
  return out;
}
