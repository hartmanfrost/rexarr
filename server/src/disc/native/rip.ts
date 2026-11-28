/**
 * Ripping one title of a decrypted Blu-ray or DVD to one MKV with FFmpeg: stream copy, every audio and
 * subtitle track with its language, and the chapters. Lossless throughout - the one conversion is LPCM, which
 * Matroska cannot carry in its Blu-ray (pcm_bluray) or DVD (pcm_dvd) form, to FLAC, which is lossless too.
 *
 * Blu-ray: the playlist is read again first (bluray.ts readBlurayPlaylist). Neither way FFmpeg reads a disc knows
 * languages or chapters, so streams are mapped one by one in STN order with their language from the MPLS, and
 * the chapters go in through an ffmetadata input. Exactly one output stream per STN entry ripped - a TrueHD PID
 * becomes one track, whatever its AC-3 core - so the Nth audio track of the MKV is DiscTitle.audioTracks[N].
 * There are two ways in, chosen per playlist:
 *
 *   clip by clip  A folder whose play items each cover a whole clip goes through FFmpeg's concat demuxer over the
 *                 BDMV/STREAM files, with each clip placed on the playlist's timeline from the MPLS IN/OUT times
 *                 (concatDurationsUs). That is exact for every connection condition: a seamless-branching
 *                 playlist (cc5) restarts its timestamps at each branch, and only a per-clip demuxer can tell
 *                 one clip's packets from the next. It also avoids two libbluray refusals that have nothing to do
 *                 with the streams: no playlist of three minutes on the disc, and an AACS/ folder beside BDMV.
 *   libbluray     Everything else - an image, a play item that uses part of a clip, clips whose stream layouts
 *                 differ in a way the concat demuxer cannot map - goes through the bluray: protocol,
 *                 `-playlist <n> -i bluray:<disc root or image>`. It is exact for single-clip and cc6 playlists;
 *                 a cc5 playlist read this way gets FFmpeg's own timestamp-discontinuity correction, which is
 *                 close (27.027 s came out as 26.905 s on the test disc) but not exact - see blurayRipArgs.
 *
 * DVD: `-f dvdvideo -preindex 1 -title <n> -i <folder or image>` (FFmpeg 7+, libdvdnav + libdvdread), see
 * dvdRipArgs for why each option is there. MPEG-2 video, AC-3 / DTS / MP2 copied, LPCM to FLAC, VobSub copied
 * with its palette, chapters and languages from the IFO.
 *
 * Writing: to `<outDir>/<fileName>.partial` with `-f matroska` (the extension says nothing), renamed to
 * `<outDir>/<fileName>` only when FFmpeg exited 0, the file is not empty, it runs as long as the title within a
 * few seconds (ripShortfall, from the MKV's own duration) and FFmpeg said nothing of an I/O error on the way
 * (isReadError): a read that fails mid-title can end as if at the end of the file, with exit 0. A clip file
 * shorter than its play item is refused before the rip (clipShortfall). A failed or cancelled rip deletes its
 * .partial; there is never a final-named file that is not a whole rip. Nothing is ever written to the source,
 * and work files (the ffmetadata, the concat script, a link to the disc root) go to exec.ts withTempDir.
 *
 * Input: a clip is a download, so FFmpeg is never left to guess its format: the bluray: input is read as MPEG-TS
 * and the concat demuxer may open MPEG-TS only, each with a protocol whitelist (BLURAY_INPUT, CONCAT_INPUT).
 *
 * Progress: `-progress pipe:1`, out_time against the title's duration. A stall watchdog kills FFmpeg when it
 * reports no progress for `stallTimeoutMs`, and `failure()` then says so. Cancelling (the handle or the signal)
 * kills it: SIGTERM, then SIGKILL after five seconds.
 *
 * The argument builders and the chapter file are pure and unit tested in rip.test.ts; the rip
 * itself is tested against the synthetic discs (scripts/e2e-native-discs.mjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { toolError } from '../../spawnError.js';
import { readBlurayPlaylist, rippedStreams } from './bluray.js';
import { readDvdTitle } from './dvd.js';
import { bounded, killTree, runTool, spawnGroup, withTempDir } from './exec.js';
import { deferredHandle, type RipHandle } from './handle.js';
import { CODEC, dvdTitleNumber, normaliseLanguage, playlistFile, playlistNumber, titleFileName } from './model.js';
import { childPath } from './source.js';
import type { BdPlayItem, BdPlaylist, BdRipPlan, BdStream, DvdAudioStream, DvdRipPlan, DvdTitleInfo, NativeRipRequest, NativeSource } from './types.js';

// ---- arguments ----------------------------------------------------------------------------------------

/**
 * What every rip starts with. As the encode queue runs FFmpeg (ffmpeg/args.ts): no prompt on stdin (`-y` also
 * covers a .partial a crashed server left behind), machine-readable progress on stdout, and warnings only on
 * stderr - they are what the rip log and `failure()` are made of.
 */
const HEAD = ['-hide_banner', '-nostdin', '-y', '-nostats', '-loglevel', 'warning', '-progress', 'pipe:1'];

/**
 * What every rip ends with.
 * - `-default_mode passthrough`: FlagDefault exactly as the -disposition options set it. It is the default from
 *   FFmpeg 7 on, but 6 inferred it and marked the first subtitle default, which makes players show it.
 * - `-max_muxing_queue_size 4096`: the muxer waits until every output stream has started, and a FLAC encoder only
 *   starts with its first decoded frame; the copied streams queue up meanwhile, more than the default 128 packets
 *   on a high-bitrate disc.
 */
function tail(output: string, containerTitle: string | undefined): string[] {
  const title = containerTitle?.trim() ? ['-metadata', `title=${containerTitle.trim()}`] : [];
  return ['-default_mode', 'passthrough', '-max_muxing_queue_size', '4096', ...title, '-f', 'matroska', fileUrl(output)];
}

/**
 * A path FFmpeg reads as a local file whatever is in it. Without the prefix a path such as "C:\x" or one with a
 * colon early on is taken for a protocol.
 */
function fileUrl(p: string): string {
  return `file:${p}`;
}

/**
 * The input options every read of a disc's transport stream starts with. A clip comes from the source - a
 * download - and FFmpeg would otherwise probe its format: a file that is a valid MPEG-TS to libbluray's packet
 * check and a DASH or HLS playlist to FFmpeg's probe makes it fetch URLs from the server's network position, or
 * read local files into the rip. So the demuxer is named, and so are the protocols the input may use.
 */
export const BLURAY_INPUT = ['-protocol_whitelist', 'file,bluray', '-f', 'mpegts'];

/** The same for the concat demuxer over the clip files: each clip it opens may only be read as MPEG-TS. */
export const CONCAT_INPUT = ['-protocol_whitelist', 'file', '-format_whitelist', 'concat,mpegts', '-f', 'concat', '-safe', '0'];

/** Blu-ray LPCM (pcm_bluray), which Matroska cannot carry as it is. */
function isBdLpcm(s: BdStream): boolean {
  return s.codingType === 0x80 || s.codec === CODEC.lpcm;
}

/**
 * The streams of a playlist that become tracks: the first primary video, every primary audio, every PG subtitle, in
 * STN order. The scan's own list (bluray.ts rippedStreams), so DiscTitle.audioTracks[N] is the MKV's Nth audio track.
 */
export function blurayRipStreams(streams: BdStream[]): BdStream[] {
  return rippedStreams({ streams });
}

/** What the input of a Blu-ray rip is, beyond BdRipPlan: rip.ts fills it from probing the clips or the disc. */
export interface BdRipInput {
  /** An ffconcat script over the clip files (folder sources); it replaces `-playlist <n> -i <input>`. */
  concatFile?: string;
  /**
   * Per entry of `streams`, the input stream index to map, from probing the input. An entry without one is
   * mapped by PID (`0:i:0x1100`), which is right for every codec but TrueHD: its PID carries two streams, the
   * TrueHD and its AC-3 core, and a PID map would take both.
   */
  inputIndexes?: (number | undefined)[];
}

/** FFmpeg's arguments for a Blu-ray plan, input to output; the program name not included. */
export function blurayRipArgs(plan: BdRipPlan & BdRipInput): string[] {
  const args = [...HEAD];
  if (plan.concatFile) {
    // -safe 0: the script names absolute paths, which safe mode refuses. It is written here, from clip names
    // checked to be five digits, so there is nothing in it to be safe from.
    args.push(...CONCAT_INPUT, '-i', fileUrl(plan.concatFile));
  } else {
    // No timestamp flags here, deliberately. A single-clip or cc6 playlist is continuous and needs none. A
    // playlist that restarts its timestamps between clips (cc5, cc1) is corrected by FFmpeg's own discontinuity
    // handling for MPEG-TS: every jump back, and every jump forward beyond -dts_delta_threshold (10 s). The other
    // settings were measured on the test disc's seamless-branching playlist (27.027 s): the default gives 26.905 s
    // with a few "Non-monotonic DTS" warnings, -dts_delta_threshold 0 cut the audio to 0.07 s, +genpts+igndts made
    // 40 s and -copyts 630 s. Folders do not come this way unless they must (clip by clip is exact).
    args.push(...BLURAY_INPUT, '-playlist', String(plan.playlist), '-i', plan.input);
  }
  if (plan.chaptersFile) args.push('-f', 'ffmetadata', '-i', fileUrl(plan.chaptersFile));
  plan.streams.forEach((s, i) => {
    const index = plan.inputIndexes?.[i];
    args.push('-map', index === undefined ? `0:i:0x${s.pid.toString(16)}` : `0:${index}`);
  });
  // No global tags from either input; chapters only from the ffmetadata file (the disc gives FFmpeg none).
  args.push('-map_metadata', '-1', '-map_chapters', plan.chaptersFile ? '1' : '-1');
  let video = 0;
  let audio = 0;
  let subtitle = 0;
  for (const s of plan.streams) {
    const language = normaliseLanguage(s.language) || 'und';
    if (s.kind === 'video') {
      args.push(`-c:v:${video}`, 'copy', `-disposition:v:${video}`, video === 0 ? 'default' : '0');
      video++;
    } else if (s.kind === 'audio') {
      // LPCM to FLAC: lossless, and 24-bit stays 24-bit (FLAC in s32 with bits_per_raw_sample 24)
      args.push(`-c:a:${audio}`, isBdLpcm(s) ? 'flac' : 'copy', `-metadata:s:a:${audio}`, `language=${language}`, `-disposition:a:${audio}`, audio === 0 ? 'default' : '0');
      audio++;
    } else {
      // Not default, and not forced either: a PG stream's forced captions are flagged per caption inside the
      // stream, and the STN has no forced flag to copy.
      args.push(`-c:s:${subtitle}`, 'copy', `-metadata:s:s:${subtitle}`, `language=${language}`, `-disposition:s:${subtitle}`, '0');
      subtitle++;
    }
  }
  return [...args, ...tail(plan.output, plan.containerTitle)];
}

/** DVD MPEG audio. DVDs only carry layer II, whatever the IFO and FFmpeg call it. */
function isDvdMpegAudio(a: DvdAudioStream): boolean {
  return a.codec === CODEC.mp2 || /^(mp[12]|mpeg)/i.test(a.codec);
}

function isDvdLpcm(a: DvdAudioStream): boolean {
  return a.codec === CODEC.lpcm || /pcm/i.test(a.codec);
}

/** FFmpeg's arguments for a DVD plan, input to output; the program name not included. */
export function dvdRipArgs(plan: DvdRipPlan): string[] {
  const args = [...HEAD];
  // -preindex 1: chapter marks at the PTS where each chapter really starts, read from the NAV packets in a first
  // pass over the title, instead of the IFO's cell times, which run up to 76 ms early on NTSC (19.000 for a
  // chapter whose first frame is at 19.019) and so make a player seek to the keyframe before it. The packet
  // timestamps and the duration are the same either way; the cost is reading the title twice, which the
  // FFmpeg documentation recommends for a copy on a hard disk, which is all this backend reads.
  // -trim stays at its default (on): padding cells shorter than a second at the start are skipped.
  args.push('-f', 'dvdvideo', '-preindex', '1', '-title', String(plan.title));
  for (const a of plan.audio) {
    // An input-side codec for a stream sets the codec FFmpeg copies it as. The dvdvideo demuxer calls all DVD MPEG
    // audio mp1 (it maps the IFO's "MPEG-1" format to MP1), so a plain copy writes layer II frames as A_MPEG/L1,
    // which players that go by the codec ID play wrong. mp2 makes it A_MPEG/L2, still a stream copy.
    if (isDvdMpegAudio(a)) args.push(`-c:a:${a.index}`, 'mp2');
  }
  args.push('-i', plan.input, '-map', '0:v:0');
  for (const a of plan.audio) args.push('-map', `0:a:${a.index}`);
  for (const s of plan.subtitles) args.push('-map', `0:s:${s.index}`);
  // chapters from the demuxer (the title's PTTs); a one-chapter title gets none, as FFmpeg writes it
  args.push('-map_metadata', '-1', '-map_chapters', '0', '-c:v:0', 'copy', '-disposition:v:0', 'default');
  plan.audio.forEach((a, k) => {
    args.push(`-c:a:${k}`, isDvdLpcm(a) ? 'flac' : 'copy', `-disposition:a:${k}`, k === 0 ? 'default' : '0');
    const language = normaliseLanguage(a.language);
    if (language) args.push(`-metadata:s:a:${k}`, `language=${language}`);
    if (a.name?.trim()) args.push(`-metadata:s:a:${k}`, `title=${a.name.trim()}`);
  });
  plan.subtitles.forEach((s, k) => {
    // VobSub copied: the palette travels as extradata and becomes the Matroska CodecPrivate. Not forced: the
    // IFO does not say which subpicture stream is forced-only, and guessing would hide real subtitles.
    args.push(`-c:s:${k}`, 'copy', `-disposition:s:${k}`, '0');
    const language = normaliseLanguage(s.language);
    if (language) args.push(`-metadata:s:s:${k}`, `language=${language}`);
    if (s.name?.trim()) args.push(`-metadata:s:s:${k}`, `title=${s.name.trim()}`);
  });
  return [...args, ...tail(plan.output, plan.containerTitle)];
}

/**
 * An ffmetadata file with one chapter per start (seconds from the start of the title), each ending where the
 * next begins and the last at `durationSeconds`; ";FFMETADATA1" header, TIMEBASE=1/1000, "Chapter NN" titles.
 * Starts at or past the duration are dropped. Empty string when there are no chapters.
 */
export function chaptersFfmetadata(starts: number[], durationSeconds: number): string {
  const end = Math.round(durationSeconds * 1000);
  const ms = [...new Set(starts.filter((s) => Number.isFinite(s) && s >= 0).map((s) => Math.round(s * 1000)))].filter((s) => s < end).sort((a, b) => a - b);
  if (!ms.length) return '';
  const out = [';FFMETADATA1'];
  ms.forEach((start, i) => {
    out.push('', '[CHAPTER]', 'TIMEBASE=1/1000', `START=${start}`, `END=${i + 1 < ms.length ? ms[i + 1] : end}`, `title=Chapter ${String(i + 1).padStart(2, '0')}`);
  });
  return `${out.join('\n')}\n`;
}

// ---- clip by clip --------------------------------------------------------------------------------------

/** A stream as ffprobe reports it. */
export interface ProbedStream {
  index: number;
  /** The PID, for an MPEG-TS input. */
  id?: number;
  codec?: string;
  type?: string;
  startUs?: number;
  durationUs?: number;
  /** One frame, for video, from r_frame_rate. */
  frameUs?: number;
}

/** What ffprobe says about one input: its streams and, as the demuxer computes it, its start time. */
export interface ProbedInput {
  startUs?: number;
  durationUs?: number;
  streams: ProbedStream[];
}

const toUs = (v: unknown): number | undefined => {
  const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 1e6) : undefined;
};

/** `ffprobe -show_entries format=start_time,duration:stream=index,id,codec_name,codec_type,start_time,duration,r_frame_rate -of json`. */
export function parseProbe(json: string): ProbedInput {
  const j = JSON.parse(json) as { format?: Record<string, unknown>; streams?: Record<string, unknown>[] };
  const streams = (j.streams ?? []).map((s): ProbedStream => {
    const rate = /^(\d+)\/(\d+)$/.exec(String(s.r_frame_rate ?? ''));
    const fps = rate && Number(rate[2]) > 0 ? Number(rate[1]) / Number(rate[2]) : 0;
    const id = typeof s.id === 'string' && s.id.trim() ? Number(s.id) : typeof s.id === 'number' ? s.id : NaN;
    return {
      index: Number(s.index),
      ...(Number.isFinite(id) ? { id } : {}),
      ...(s.codec_name ? { codec: String(s.codec_name) } : {}),
      ...(s.codec_type ? { type: String(s.codec_type) } : {}),
      ...(toUs(s.start_time) !== undefined ? { startUs: toUs(s.start_time) } : {}),
      ...(toUs(s.duration) !== undefined ? { durationUs: toUs(s.duration) } : {}),
      ...(fps > 0 && fps < 1000 ? { frameUs: Math.round(1e6 / fps) } : {}),
    };
  });
  return { startUs: toUs(j.format?.start_time), durationUs: toUs(j.format?.duration), streams: streams.filter((s) => Number.isInteger(s.index)) };
}

const KIND_TYPE: Record<string, string> = { video: 'video', audio: 'audio', subtitle: 'subtitle' };

/**
 * The input stream index for each stream of the plan, or undefined when the input has no stream with its PID.
 * A TrueHD PID shows up twice - FFmpeg's MPEG-TS demuxer adds the AC-3 core as a second stream with the same
 * id - and the TrueHD one is taken.
 */
export function pickInputIndexes(streams: BdStream[], probed: ProbedStream[]): (number | undefined)[] {
  return streams.map((s) => {
    const same = probed.filter((p) => p.id === s.pid && (!p.type || !KIND_TYPE[s.kind] || p.type === KIND_TYPE[s.kind]));
    const preferred = s.codingType === 0x83 ? same.find((p) => p.codec === 'truehd') : undefined;
    return (preferred ?? same[0])?.index;
  });
}

/**
 * Whether clips whose layouts differ can be joined by PID (`exact_stream_id`), and the PIDs to declare: the
 * streams of the plan the first clip carries, in plan order. Not when a PID carries two streams in some clip (TrueHD
 * and its AC-3 core - exact_stream_id would feed both into one track), and not when a PID changes codec from one
 * clip to the next (the concat demuxer keeps the first clip's codec parameters for the whole track).
 */
export function pidJoin(streams: BdStream[], clips: ProbedInput[]): { ids: number[] } | { why: string } {
  const first = clips[0]?.streams ?? [];
  const ids = streams.map((s) => s.pid).filter((pid) => first.some((x) => x.id === pid));
  for (const pid of ids) {
    if (clips.some((c) => c.streams.filter((x) => x.id === pid).length > 1)) return { why: `PID 0x${pid.toString(16)} carries two streams (TrueHD and its AC-3 core), which can only be told apart within one clip` };
    const codecs = new Set(clips.flatMap((c) => c.streams.filter((x) => x.id === pid).map((x) => x.codec)));
    if (codecs.size > 1) return { why: `PID 0x${pid.toString(16)} changes codec between clips (${[...codecs].join(', ')})` };
  }
  return { ids };
}

/** Two clips the concat demuxer can join by stream index: the same PIDs with the same codecs, in the same order. */
export function sameLayout(a: ProbedInput, b: ProbedInput): boolean {
  const key = (p: ProbedInput) => p.streams.map((s) => `${s.id ?? '-'}/${s.codec ?? '-'}/${s.type ?? '-'}`).join(',');
  return key(a) === key(b);
}

const ticksToUs = (t: number) => Math.round((t * 1e6) / 45000);

/**
 * Whether a play item covers its whole clip: IN at or before the clip's first video frame, OUT at or after its
 * end, within half a frame. Only such items go clip by clip; a cut inside a clip needs libbluray, which starts and
 * ends it on the clip's entry points (the concat demuxer would seek, and FFmpeg's MPEG-TS seek lands past the
 * keyframe when the keyframe's DTS lies before IN).
 */
export function coversClip(item: Pick<BdPlayItem, 'inTime' | 'outTime'>, clip: ProbedInput): boolean {
  const video = clip.streams.find((s) => s.type === 'video');
  if (!video || video.startUs === undefined) return false;
  const end = video.durationUs !== undefined ? video.startUs + video.durationUs : clip.startUs !== undefined && clip.durationUs !== undefined ? clip.startUs + clip.durationUs : undefined;
  if (end === undefined) return false;
  const tolerance = Math.max(1000, Math.round((video.frameUs ?? 41_708) / 2));
  return ticksToUs(item.inTime) <= video.startUs + tolerance && ticksToUs(item.outTime) >= end - tolerance;
}

/**
 * How a clip falls short of the play item that plays it to its end, or null when it does not: its last video
 * frame more than the rip's margin (ripShortfall: 5 s, or 1 %) before the item's OUT time. Only for an item that
 * starts at the clip's start - one that plays a stretch from inside a clip is not compared.
 */
export function clipShortfall(item: Pick<BdPlayItem, 'inTime' | 'outTime'>, clip: ProbedInput): string | null {
  const video = clip.streams.find((s) => s.type === 'video');
  if (!video || video.startUs === undefined) return null;
  const end = video.durationUs !== undefined ? video.startUs + video.durationUs : clip.startUs !== undefined && clip.durationUs !== undefined ? clip.startUs + clip.durationUs : undefined;
  if (end === undefined) return null;
  const tolerance = Math.max(1000, Math.round((video.frameUs ?? 41_708) / 2));
  if (ticksToUs(item.inTime) > video.startUs + tolerance) return null;
  const lengthUs = ticksToUs(item.outTime) - ticksToUs(item.inTime);
  const marginUs = Math.max(5e6, lengthUs * 0.01);
  const missingUs = ticksToUs(item.outTime) - end;
  return missingUs > marginUs ? `ends ${clock(missingUs / 1e6)} before the playlist plays it to (${clock((end - video.startUs) / 1e6)} of ${clock(lengthUs / 1e6)})` : null;
}

export interface ConcatSegment {
  /** IN_time / OUT_time of the play item, 45 kHz. */
  inTime: number;
  outTime: number;
  /** The clip file's start time as the demuxer computes it (ffprobe's format start_time), microseconds. */
  startUs: number;
}

/**
 * The `duration` of each segment of the concat script, in microseconds, so that every clip lands where the MPLS
 * puts it.
 *
 * Without an `inpoint`, the concat demuxer places clip k at the sum of the durations before it, counted from the
 * clip's own start time s_k - the earliest packet of any stream, often an audio frame a little before the first
 * video frame. The MPLS places it at P_k, the sum of (OUT - IN) of the items before it, counted from IN_k. So the
 * durations must add up to P_k + (s_k - IN_k) - (s_0 - IN_0), i.e. duration_k = (OUT_k - IN_k) + d_(k+1) - d_k with
 * d_k = s_k - IN_k (the last one is just its OUT - IN). That keeps each clip's own audio/video alignment and puts
 * the branch points exactly where the disc has them. `inpoint` is not used because it seeks (see coversClip).
 */
export function concatDurationsUs(segments: ConcatSegment[]): number[] {
  const d = segments.map((s) => s.startUs - ticksToUs(s.inTime));
  return segments.map((s, k) => {
    const length = ticksToUs(s.outTime) - ticksToUs(s.inTime);
    return k + 1 < segments.length ? length + d[k + 1] - d[k] : length;
  });
}

/** A single-quoted ffconcat token. A path cannot hold a line break here; a quote is closed, escaped and reopened. */
export function concatQuote(s: string): string {
  if (/[\r\n]/.test(s)) throw new Error(`A path with a line break cannot be read clip by clip: ${JSON.stringify(s)}`);
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * An ffconcat script. With `streamIds`, the output streams are declared one per id, in that order, and each
 * clip's stream with that id feeds it (`exact_stream_id`); without, the clips' streams are joined by index.
 */
export function concatScript(clips: { path: string; durationUs: number }[], streamIds?: number[]): string {
  const lines = ['ffconcat version 1.0'];
  for (const id of streamIds ?? []) lines.push('stream', `exact_stream_id ${id}`);
  for (const c of clips) lines.push(`file ${concatQuote(fileUrl(c.path))}`, `duration ${(c.durationUs / 1e6).toFixed(6)}`);
  return `${lines.join('\n')}\n`;
}

// ---- running FFmpeg ------------------------------------------------------------------------------------

/** "could not open the disc" and "Failed to open disc" mean something to the disc manager: never say them here. */
export function safeLine(line: string): string {
  return line.replace(/could not open the disc/gi, 'could not read the disc').replace(/failed to open disc/gi, 'could not read disc');
}

/** libdvdread's CSS banner and its complaints about not being a drive, and libbluray's EP-map notices: harmless. */
const NOISE = [/^\*{2,}/, /Encrypted DVD support unavailable/i, /No css library available/i, /README\.css/i, /^\W*for more information\.?\W*$/i, /Couldn't find device name/i, /Can't read name block/i, /dvd_read_name failed/i, /no timestamp for SPN/i];

export function isNoise(line: string): boolean {
  return NOISE.some((r) => r.test(line));
}

/** FFmpeg's exit in words, from the end of what it said. */
export function ripFailureReason(code: number | null, signal: NodeJS.Signals | null, said: string[]): string {
  const all = said.join('\n');
  if (/encrypted with AACS/i.test(all)) {
    return 'FFmpeg\'s Blu-ray reader (libbluray) will not read a disc that carries an AACS folder unless libaacs is installed, even when its streams are decrypted. A folder is read without it; for an image, extract it to a folder or rip it with MakeMKV';
  }
  if (/0 usable playlists/i.test(all)) {
    return 'FFmpeg\'s Blu-ray reader opens a disc only when it has a playlist of at least three minutes (a limit built into FFmpeg 7), and this one has none. A folder is read without it; for an image, extract it to a folder or rip it with MakeMKV';
  }
  const title = /Title (\d+) not found/i.exec(all);
  if (title) return `The DVD has no title ${title[1]}; scan it again`;
  if (/No space left on device/i.test(all)) return 'The work folder\'s disk is full (no space left on device)';
  const last = [...said].reverse().find((l) => l.trim() && !isNoise(l));
  const how = code === null ? `FFmpeg was killed (${signal ?? 'signal'})` : `FFmpeg exited with code ${code}`;
  return last ? `${how}: ${last}` : how;
}

/**
 * Why a rip that FFmpeg ended with exit 0 is still not whole, or null when it is. A read that stops early - an I/O
 * error some layers report as the end of the file, a download that is still short - ends the same way as a whole
 * one. `reachedSeconds` is how long the MKV runs (matroskaDuration). The margin is 5 s, or 1 % of a long title:
 * what a whole rip misses is a few frames (35 ms on the test discs), a DVD's padding cells at the start (under a
 * second), libbluray's correction of a seamless-branching playlist (0.45 %). A title whose length is known and of
 * which nothing says how far the rip got is not whole.
 */
export function ripShortfall(reachedSeconds: number | undefined, durationSeconds: number): string | null {
  if (!(durationSeconds > 0)) return null;
  if (reachedSeconds === undefined) return `FFmpeg finished without saying how far it got, of a title of ${clock(durationSeconds)}; the rip is not taken as whole`;
  const margin = Math.max(5, durationSeconds * 0.01);
  if (reachedSeconds >= durationSeconds - margin) return null;
  return `FFmpeg stopped at ${clock(reachedSeconds)} of ${clock(durationSeconds)} without an error; the source may be incomplete or unreadable from there`;
}

/**
 * How long a Matroska file runs, from its Segment Info (TimecodeScale x Duration), in seconds; undefined when the
 * head of the file does not say. FFmpeg writes the Duration when it closes a seekable output, as the longest of
 * its streams. This, not FFmpeg's progress out_time, is what a rip is checked against: out_time follows the last
 * stream mapped, and on a DVD whose last subtitle is shown a minute before the end it stops a minute early (56 s
 * of a 62 s title on the test disc).
 */
export function matroskaDuration(buf: Buffer): number | undefined {
  /** An EBML variable-length number at `at`: its value (marker bit removed unless `keepMarker`), its length. */
  const vint = (at: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | undefined => {
    if (at >= buf.length) return undefined;
    const first = buf[at];
    let length = 1;
    while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
    if (length > 8 || at + length > buf.length) return undefined;
    let value = keepMarker ? first : first & (0xff >> length);
    let ones = value === 0xff >> length;
    for (let i = 1; i < length; i++) {
      value = value * 256 + buf[at + i];
      ones &&= buf[at + i] === 0xff;
    }
    return { value, length, unknown: !keepMarker && ones };
  };
  /** The children of the element whose data runs from `start` to `end`, as [id, data start, data end]. */
  function* children(start: number, end: number): Generator<[number, number, number]> {
    for (let at = start; at < end; ) {
      const id = vint(at, true);
      const size = id && vint(at + id.length, false);
      if (!id || !size) return;
      const data = at + id.length + size.length;
      const stop = size.unknown ? end : Math.min(end, data + size.value);
      yield [id.value, data, stop];
      if (size.unknown) return;
      at = data + size.value;
    }
  }
  const uint = (a: number, b: number) => {
    let v = 0;
    for (let i = a; i < b; i++) v = v * 256 + buf[i];
    return v;
  };
  for (const [id, start, end] of children(0, buf.length)) {
    if (id !== 0x18538067) continue; // Segment
    for (const [cid, cs, ce] of children(start, end)) {
      if (cid === 0x1f43b675) return undefined; // the first Cluster: past the head, and no Info before it
      if (cid !== 0x1549a966) continue; // Info
      let scale = 1_000_000;
      let duration: number | undefined;
      for (const [iid, is, ie] of children(cs, ce)) {
        if (iid === 0x2ad7b1 && ie - is <= 8) scale = uint(is, ie); // TimecodeScale, ns per tick
        else if (iid === 0x4489 && ie - is === 8) duration = buf.readDoubleBE(is);
        else if (iid === 0x4489 && ie - is === 4) duration = buf.readFloatBE(is);
      }
      return duration !== undefined && Number.isFinite(duration) && duration > 0 && scale > 0 ? (duration * scale) / 1e9 : undefined;
    }
  }
  return undefined;
}

/** The head of a written MKV, read for its duration; undefined when it cannot be read. */
async function readMatroskaDuration(file: string): Promise<number | undefined> {
  try {
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(256 * 1024);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return matroskaDuration(buf.subarray(0, bytesRead));
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Lines that mean the input could not be read, whatever FFmpeg's exit code says: with an I/O error mid-read the
 * demuxer can end as if at the end of the file, and FFmpeg exits 0. Corrupt-packet warnings are not here: a
 * seamless-branching playlist and a play item that starts inside a clip print those on a whole read.
 */
const READ_ERRORS = [/Input\/output error/i, /Stale file handle/i, /\bE(?:IO|STALE)\b/, /No such device/i, /Transport endpoint is not connected/i];

export function isReadError(line: string): boolean {
  return READ_ERRORS.some((r) => r.test(line));
}

/** Reads `-progress pipe:1` key=value lines. */
export class ProgressReader {
  outUs: number | undefined;
  sizeBytes: number | undefined;
  ended = false;
  constructor(readonly durationSeconds: number) {}

  /**
   * One line. `moved` is true when the line shows FFmpeg got further (out_time or the size grew), `report` is the
   * percentage to show at the end of a block.
   */
  line(raw: string): { moved: boolean; report?: number } {
    const eq = raw.indexOf('=');
    if (eq < 0) return { moved: false };
    const key = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1).trim();
    if (key === 'out_time_us' || key === 'out_time_ms') {
      // both are microseconds in every released FFmpeg (out_time_ms is misnamed)
      const us = Number(value);
      if (!Number.isFinite(us) || us < 0) return { moved: false };
      const moved = this.outUs === undefined || us > this.outUs;
      this.outUs = us;
      return { moved };
    }
    if (key === 'total_size') {
      const n = Number(value);
      if (!Number.isFinite(n)) return { moved: false };
      const moved = this.sizeBytes === undefined || n > this.sizeBytes;
      this.sizeBytes = n;
      return { moved };
    }
    if (key === 'progress') {
      if (value === 'end') this.ended = true;
      return { moved: false, report: this.percent() };
    }
    return { moved: false };
  }

  percent(): number {
    if (this.ended) return 100;
    if (!(this.durationSeconds > 0) || this.outUs === undefined) return 0;
    return Math.min(99.9, (this.outUs / 1e6 / this.durationSeconds) * 100);
  }

  get outSeconds(): number | undefined {
    return this.outUs === undefined ? undefined : this.outUs / 1e6;
  }
}

export interface RipProcessOptions {
  cmd: string;
  args: string[];
  /** The file FFmpeg writes, and the name it gets when the rip is whole. */
  partial: string;
  final: string;
  /** For the percentage, and to tell a whole rip from one that stopped early. */
  durationSeconds: number;
  step: string;
  stallTimeoutMs: number;
  /** How often the watchdog looks; tests make it short. */
  checkEveryMs?: number;
  onProgress: (percent: number, step: string) => void;
  onLog: (line: string) => void;
  signal?: AbortSignal;
}

/** Bytes a process has read so far, from /proc on Linux; undefined elsewhere. */
async function readBytes(pid: number | undefined): Promise<number | undefined> {
  if (!pid || process.platform !== 'linux') return undefined;
  try {
    const m = /^rchar:\s*(\d+)/m.exec(await fs.promises.readFile(`/proc/${pid}/io`, 'utf8'));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

const minutes = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);
const clock = (s: number) => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Shell-like quoting, for the command line in the log. */
const quoteArg = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

/**
 * Run FFmpeg for one rip: progress, the stall watchdog, the stderr log, and the .partial that becomes the final
 * file only when the rip is whole. `done` never rejects.
 */
export function runRipProcess(o: RipProcessOptions): RipHandle {
  const progress = new ProgressReader(o.durationSeconds);
  const said: string[] = [];
  let reason: string | undefined;
  let cancelled = false;
  let stalled = false;
  let settled = false;
  let started = false;
  let lastActivity = Date.now();
  let lastRead: number | undefined;
  /** The first line that said the input could not be read (isReadError), before any filtering. */
  let readError: string | undefined;

  // Repeated warnings ("Non-monotonic DTS" at a branch point, libbluray notices per clip) are logged five times,
  // then counted, so a storm cannot bury the rest of the log.
  const seen = new Map<string, { count: number; first: string }>();
  let lastWasNoise = false;
  const log = (raw: string) => {
    const line = safeLine(raw.trim());
    if (!line) return;
    if (!readError && isReadError(line)) readError = line;
    // FFmpeg's "Last message repeated N times" belongs to the line before it, which may have been dropped
    if (isNoise(line) || (lastWasNoise && /^Last message repeated \d+ times?$/i.test(line))) {
      lastWasNoise = true;
      return;
    }
    lastWasNoise = false;
    said.push(line);
    if (said.length > 40) said.shift();
    const key = line.replace(/0x[0-9a-f]+/gi, '#').replace(/\d+(\.\d+)?/g, '#');
    const s = seen.get(key) ?? { count: 0, first: line };
    s.count++;
    seen.set(key, s);
    if (s.count <= 5) o.onLog(line);
  };

  const removePartial = () => fs.promises.rm(o.partial, { force: true }).catch(() => undefined);

  if (o.signal?.aborted) {
    return { done: Promise.resolve(null), cancel: () => undefined, failure: () => undefined };
  }
  o.onLog(`ffmpeg ${o.args.map(quoteArg).join(' ')}`);
  // its own process group (exec.ts), so a stop reaches a wrapper's FFmpeg too
  const child = spawnGroup(o.cmd, o.args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    killTree(child, () => !settled);
  };

  let resolveDone!: (code: number | null) => void;
  const done = new Promise<number | null>((r) => (resolveDone = r));

  // A process stuck in a read the kernel will not interrupt (a share that went away) does not die even of SIGKILL;
  // the rip is given up on a minute after it was told to stop, whether or not the process is gone.
  let giveUp: NodeJS.Timeout | undefined;
  const stopAndGiveUp = () => {
    stop();
    giveUp ??= setTimeout(() => void settle(null, null, true), 60_000);
    giveUp.unref?.();
  };

  const cancel = () => {
    if (settled) return;
    cancelled = true;
    stopAndGiveUp();
  };
  o.signal?.addEventListener('abort', cancel, { once: true });

  let out = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    out += chunk;
    let i: number;
    while ((i = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, i).trim();
      out = out.slice(i + 1);
      const r = progress.line(line);
      if (r.moved) {
        lastActivity = Date.now();
        started = true;
      }
      if (r.report !== undefined) o.onProgress(r.report, o.step);
    }
  });
  let err = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => {
    err += chunk;
    let i: number;
    while ((i = err.search(/[\r\n]/)) >= 0) {
      log(err.slice(0, i));
      err = err.slice(i + 1);
    }
  });

  // The watchdog. Activity is FFmpeg getting further in its output, or - on Linux, where /proc says how much a
  // process has read - reading its input, which covers the stretches with no output: libbluray opening a disc on a
  // slow share, and the dvdvideo demuxer's -preindex pass over the whole title before the first packet. Where the
  // read count is not available, the time before the first progress gets three times the limit for those.
  const timer = setInterval(async () => {
    const read = await readBytes(child.pid);
    if (read !== undefined && read !== lastRead) {
      if (lastRead !== undefined) lastActivity = Date.now();
      lastRead = read;
    }
    const limit = started || read !== undefined ? o.stallTimeoutMs : o.stallTimeoutMs * 3;
    if (!settled && !stalled && !cancelled && Date.now() - lastActivity > limit) {
      stalled = true;
      const at = progress.outSeconds;
      reason = `FFmpeg made no progress for ${minutes(limit)}${at !== undefined ? ` at ${clock(at)}` : ''} and was stopped (the source stopped answering, or the disc is damaged there)`;
      o.onLog(reason);
      stopAndGiveUp();
    }
  }, o.checkEveryMs ?? 10_000);
  timer.unref?.();

  const settle = async (code: number | null, sig: NodeJS.Signals | null, gaveUp = false) => {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    if (giveUp) clearTimeout(giveUp);
    o.signal?.removeEventListener('abort', cancel);
    if (err.trim()) log(err);
    for (const s of seen.values()) if (s.count > 5) o.onLog(`… ${s.count - 5} more like “${s.first}”`);
    try {
      if (cancelled) {
        await removePartial();
        return resolveDone(null);
      }
      if (stalled) {
        await removePartial();
        return resolveDone(-1);
      }
      if (gaveUp || code !== 0) {
        await removePartial();
        reason ??= ripFailureReason(code, sig, said);
        return resolveDone(code ?? -1);
      }
      const st = await fs.promises.stat(o.partial).catch(() => null);
      if (!st || st.size === 0) {
        await removePartial();
        reason = 'FFmpeg finished but wrote nothing';
        return resolveDone(-1);
      }
      // a read that ends early (an I/O error some layers report as the end of the file) is not a whole rip; how
      // long the file runs says how far it got (out_time only when the file does not say, see matroskaDuration)
      const short = ripShortfall((await readMatroskaDuration(o.partial)) ?? progress.outSeconds, o.durationSeconds);
      if (readError || short) {
        await removePartial();
        reason = readError ? `The source could not be read (${readError}); FFmpeg ended without an error, but the rip is not whole` : short!;
        o.onLog(reason);
        return resolveDone(-1);
      }
      await fs.promises.rename(o.partial, o.final);
      o.onProgress(100, o.step);
      return resolveDone(0);
    } catch (e) {
      await removePartial();
      reason = `The rip could not be finished: ${(e as Error).message}`;
      return resolveDone(-1);
    }
  };

  child.on('error', (e) => {
    reason = toolError(e, o.cmd);
    o.onLog(reason);
    void settle(-1, null);
  });
  child.on('close', (code, sig) => void settle(code, sig));

  return {
    process: child,
    done,
    cancel,
    failure: () => reason,
  };
}

// ---- preparing ---------------------------------------------------------------------------------------

/** What the rip calls outside itself, so it can be run against a plan without the disc readers. */
export interface RipDeps {
  readBlurayPlaylist: typeof readBlurayPlaylist;
  readDvdTitle: typeof readDvdTitle;
}

const DEPS: RipDeps = { readBlurayPlaylist, readDvdTitle };

interface RipJob {
  args: string[];
  durationSeconds: number;
  step: string;
}

interface Prepared {
  req: NativeRipRequest;
  dir: string;
  signal: AbortSignal;
  partial: string;
  log: (line: string) => void;
}

/** ffprobe on one input, as parseProbe reads it. Rejects with the reason FFmpeg gives. */
async function probe(ffprobe: string, input: string[], signal: AbortSignal): Promise<ProbedInput> {
  const r = await runTool(
    ffprobe,
    // -v info, not error: libbluray's refusals ("0 usable playlists", the AACS one) are only said at info level
    ['-hide_banner', '-v', 'info', ...input, '-show_entries', 'format=start_time,duration:stream=index,id,codec_name,codec_type,start_time,duration,r_frame_rate', '-of', 'json'],
    { timeoutMs: 180_000, signal, maxBuffer: 8 * 1024 * 1024 },
  );
  const said = r.stderr.split(/\r?\n/).map((l) => safeLine(l.trim())).filter(Boolean);
  if (r.code !== 0) throw new Error(ripFailureReason(r.code, r.signal, said).replace(/^FFmpeg exited/, 'ffprobe exited'));
  return parseProbe(r.stdout);
}

/** The clip file of a play item in a folder's BDMV/STREAM. */
async function clipFile(root: string, clip: string, signal: AbortSignal): Promise<string | null> {
  if (!/^\d{5}$/.test(clip)) return null;
  const bdmv = await childPath(root, 'BDMV', signal);
  const stream = bdmv && (await childPath(bdmv, 'STREAM', signal));
  return stream ? ((await childPath(stream, `${clip}.m2ts`, signal)) ?? (await childPath(stream, `${clip}.mts`, signal))) : null;
}

/** The folder's playlist clip by clip, or why not. Probes every clip once. */
async function clipByClip(p: Prepared, pl: BdPlaylist, streams: BdStream[]): Promise<{ script: string; streams: BdStream[]; indexes: (number | undefined)[]; how: string } | { why: string }> {
  const ffprobe = p.req.tools.ffprobe;
  if (!ffprobe.available) return { why: 'ffprobe is not available' };
  if (!pl.playItems.length) return { why: 'the playlist has no play items' };
  const probes = new Map<string, { file: string; info: ProbedInput }>();
  for (const item of pl.playItems) {
    if (probes.has(item.clip)) continue;
    const file = await clipFile(p.req.src.path, item.clip, p.signal);
    if (!file) return { why: `clip ${item.clip} is not in BDMV/STREAM` };
    probes.set(item.clip, { file, info: await probe(ffprobe.path, ['-protocol_whitelist', 'file', '-f', 'mpegts', '-i', fileUrl(file)], p.signal) });
  }
  for (const [k, item] of pl.playItems.entries()) {
    const info = probes.get(item.clip)!.info;
    // a clip that ends well before its play item does is a file that is not all there; libbluray would read
    // the same short file, so this is the end of the rip, not a reason to try the other way
    const short = clipShortfall(item, info);
    if (short) throw new Error(`Clip ${item.clip} of the playlist ${short}: the file is incomplete (a download that has not finished?)`);
    if (!coversClip(item, info)) return { why: `play item ${k + 1} plays only part of clip ${item.clip}` };
  }
  const first = probes.get(pl.playItems[0].clip)!.info;
  const infos = [...probes.values()].map((c) => c.info);
  let ids: number[] | undefined;
  let indexes = pickInputIndexes(streams, first.streams);
  let how = 'by stream index (every clip has the same streams)';
  if (!infos.every((i) => sameLayout(i, first))) {
    // different layouts are joined by PID instead, when that is safe (pidJoin); otherwise libbluray
    const join = pidJoin(streams, [first, ...infos.filter((i) => i !== first)]);
    if ('why' in join) return { why: `its clips carry different streams, and ${join.why}` };
    const declared = join.ids;
    ids = declared;
    indexes = streams.map((s) => (declared.includes(s.pid) ? declared.indexOf(s.pid) : undefined));
    how = 'by PID (the clips carry different streams)';
  }
  const durations = concatDurationsUs(pl.playItems.map((it) => ({ inTime: it.inTime, outTime: it.outTime, startUs: probes.get(it.clip)!.info.startUs ?? ticksToUs(it.inTime) })));
  if (durations.some((d) => !(d > 0))) return { why: 'its play items do not line up on one timeline' };
  const script = concatScript(
    pl.playItems.map((it, k) => ({ path: probes.get(it.clip)!.file, durationUs: durations[k] })),
    ids,
  );
  return { script, streams, indexes, how };
}

/** A folder for libbluray with only the disc's BDMV in it, linked: an AACS/ beside BDMV makes libbluray refuse the disc. */
async function linkedRoot(src: NativeSource, dir: string, p: Prepared): Promise<string> {
  const bdmv = await childPath(src.path, 'BDMV', p.signal);
  if (!bdmv) return src.path;
  const root = path.join(dir, 'disc');
  try {
    await fs.promises.mkdir(root);
    await fs.promises.symlink(bdmv, path.join(root, 'BDMV'), process.platform === 'win32' ? 'junction' : 'dir');
    return root;
  } catch (err) {
    // the disc itself, then; if it has an AACS folder libbluray will refuse it, and this says why it was not avoided
    p.log(`Could not link the disc's BDMV into the work folder (${(err as Error).message}); libbluray reads the disc folder itself`);
    return src.path;
  }
}

async function prepareBluray(p: Prepared, deps: RipDeps): Promise<RipJob> {
  const { req } = p;
  const n = playlistNumber(req.title.sourceFile);
  if (n === null) throw new Error(`Title ${req.title.id} has no playlist to rip (it was scanned without one); scan the disc again`);
  const pl = await deps.readBlurayPlaylist(req.src, n, { tools: req.tools, signal: p.signal });
  let streams = blurayRipStreams(pl.streams);
  if (!streams.some((s) => s.kind === 'video')) throw new Error(`Playlist ${playlistFile(n)} has no primary video stream`);
  for (const s of pl.streams.filter((x) => !streams.includes(x))) {
    p.log(`Not ripped: ${s.secondary ? 'secondary ' : ''}${s.kind} stream 0x${s.pid.toString(16)} (${s.codec}${s.language ? ` ${s.language}` : ''})`);
  }
  for (const s of pl.laterStreams ?? []) {
    p.log(`Not ripped: ${s.kind} stream 0x${s.pid.toString(16)} (${s.codec}${s.language ? ` ${s.language}` : ''}), which only a later play item lists`);
  }
  p.log(`Ripping ${playlistFile(n)} (${clock(pl.durationSeconds)}, ${pl.playItems.length} clip(s)) from the Blu-ray ${req.src.container === 'iso' ? 'image' : 'folder'} ${req.src.path}`);

  let input = `bluray:${req.src.path}`;
  let concatFile: string | undefined;
  let indexes: (number | undefined)[] | undefined;
  if (req.src.container === 'folder') {
    const c = await clipByClip(p, pl, streams);
    if ('script' in c) {
      concatFile = path.join(p.dir, 'clips.ffconcat');
      await fs.promises.writeFile(concatFile, c.script);
      indexes = c.indexes;
      p.log(`Reading it clip by clip, ${c.how}`);
    } else {
      p.log(`Reading it through libbluray: ${c.why}`);
    }
  }
  if (!concatFile) {
    input = `bluray:${req.src.container === 'folder' ? await linkedRoot(req.src, p.dir, p) : req.src.path}`;
    if (req.tools.ffprobe.available) {
      indexes = pickInputIndexes(streams, (await probe(req.tools.ffprobe.path, [...BLURAY_INPUT, '-playlist', String(n), '-i', input], p.signal)).streams);
    } else if (streams.some((s) => s.codingType === 0x83)) {
      // a PID map would take the AC-3 core as a second track, or fail outright when the core stream is empty
      throw new Error(`Ripping a TrueHD track needs ffprobe, to tell it from the AC-3 core on the same PID, and ffprobe is not available${req.tools.ffprobe.error ? ` (${req.tools.ffprobe.error})` : ''}`);
    }
  }
  if (indexes) {
    // a PID the playlist lists but the stream does not carry cannot be ripped; the rest still can
    const kept = streams.filter((_, i) => indexes![i] !== undefined);
    for (const s of streams.filter((_, i) => indexes![i] === undefined)) {
      p.log(`The playlist lists ${s.kind} stream 0x${s.pid.toString(16)} (${s.codec}${s.language ? ` ${s.language}` : ''}), but the disc does not carry it: left out${s.kind === 'audio' ? ', so the MKV has one audio track fewer than the title list shows' : ''}`);
    }
    if (!kept.some((s) => s.kind === 'video')) throw new Error(`The video stream of ${playlistFile(n)} is not on the disc`);
    indexes = indexes.filter((i) => i !== undefined);
    streams = kept;
  }
  if (streams.some((s) => s.kind === 'audio' && isBdLpcm(s))) p.log('LPCM is converted to FLAC (lossless): Matroska cannot carry Blu-ray LPCM as it is');

  const chapters = chaptersFfmetadata(pl.chapters, pl.durationSeconds);
  const chaptersFile = chapters ? path.join(p.dir, 'chapters.ffmeta') : undefined;
  if (chaptersFile) await fs.promises.writeFile(chaptersFile, chapters);

  const plan: BdRipPlan & BdRipInput = { input, playlist: n, streams, chaptersFile, output: p.partial, containerTitle: req.title.name, concatFile, inputIndexes: indexes };
  const flac = streams.some((s) => s.kind === 'audio' && isBdLpcm(s));
  return { args: blurayRipArgs(plan), durationSeconds: pl.durationSeconds, step: flac ? 'Copying, LPCM to FLAC' : 'Copying' };
}

async function prepareDvd(p: Prepared, deps: RipDeps): Promise<RipJob> {
  const { req } = p;
  const n = dvdTitleNumber(req.title.sourceTitleId);
  if (n === null) throw new Error(`Title ${req.title.id} has no DVD title number to rip (it was scanned without one); scan the disc again`);
  const info: DvdTitleInfo = await deps.readDvdTitle(req.src, n, { tools: req.tools, signal: p.signal });
  p.log(`Ripping title ${n} (${clock(info.durationSeconds)}, ${info.chapters} chapter(s)) from the DVD ${req.src.container === 'iso' ? 'image' : 'folder'} ${req.src.path}`);
  if (info.angles > 1) p.log(`Title ${n} has ${info.angles} angles; angle 1 is ripped`);
  const flac = info.audio.some(isDvdLpcm);
  if (flac) p.log('LPCM is converted to FLAC (lossless): Matroska cannot carry DVD LPCM as it is');
  const plan: DvdRipPlan = { input: req.src.path, title: n, audio: info.audio, subtitles: info.subtitles, output: p.partial, containerTitle: req.title.name };
  return { args: dvdRipArgs(plan), durationSeconds: info.durationSeconds || req.title.durationSeconds, step: flac ? 'Copying, LPCM to FLAC' : 'Copying' };
}

/** The file name the title is ripped to: the scan's, when it is a plain .mkv name, else MakeMKV's form. */
function ripFileName(title: NativeRipRequest['title']): string {
  const f = title.fileName ?? '';
  return f && path.basename(f) === f && !f.startsWith('.') && /\.mkv$/i.test(f) ? f : titleFileName(title.id);
}

/** Whether `child` is `parent` or lies inside it, links resolved. Bounded: the parent is the source, which can be a share. */
async function inside(child: string, parent: string, signal: AbortSignal): Promise<boolean> {
  const real = (p: string) => bounded(fs.promises.realpath(p), `Reading ${p}`, signal).catch((err: unknown) => {
    if (signal.aborted) throw err;
    return path.resolve(p);
  });
  // the rip folder may not exist yet: then its nearest existing parent decides
  const exists = (p: string) =>
    bounded(fs.promises.lstat(p), `Reading ${p}`, signal).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
        throw err;
      },
    );
  let c = path.resolve(child);
  while (!(await exists(c)) && path.dirname(c) !== c) c = path.dirname(c);
  const rel = path.relative(await real(parent), await real(c));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Rip one title. Returns at once: re-reading the playlist or title comes first, inside the handle (handle.ts
 * deferredHandle), so a cancel before FFmpeg starts means it never starts. `done` settles with 0 when
 * `<outDir>/<fileName>` is there and whole, null when cancelled, non-zero otherwise with `failure()` saying why.
 */
export function ripTitleNative(req: NativeRipRequest, deps: RipDeps = DEPS): RipHandle {
  const log = (line: string) => req.onLog(safeLine(line));
  return deferredHandle((signal) => startRip({ ...req, onLog: log }, signal, deps), { onLog: log, signal: req.signal });
}

function startRip(req: NativeRipRequest, signal: AbortSignal, deps: RipDeps): Promise<RipHandle> {
  return new Promise<RipHandle>((resolve, reject) => {
    let handed = false;
    // The temporary folder holds the chapters, the concat script and the disc link for as long as FFmpeg runs,
    // so it lives until `done`; `done` settles once it is gone.
    const whole = withTempDir('rip', async (dir) => {
      if (!req.tools.ffmpeg.available) throw new Error(`FFmpeg is not available${req.tools.ffmpeg.error ? `: ${req.tools.ffmpeg.error}` : ''}`);
      if (req.src.container === 'folder' && (await inside(req.outDir, req.src.path, signal))) throw new Error('The rip folder is inside the disc folder; the source is never written to, so rip somewhere else');
      await fs.promises.mkdir(req.outDir, { recursive: true });
      const fileName = ripFileName(req.title);
      const final = path.join(req.outDir, fileName);
      const partial = `${final}.partial`;
      // whatever an earlier attempt left: a final-named file must only ever come from this rip
      await fs.promises.rm(final, { force: true });
      await fs.promises.rm(partial, { force: true });
      const p: Prepared = { req, dir, signal, partial, log: req.onLog };
      const job = req.src.kind === 'bluray' ? await prepareBluray(p, deps) : await prepareDvd(p, deps);
      if (signal.aborted) throw new Error('cancelled');
      if (req.src.kind === 'dvd') req.onProgress(0, 'Indexing chapters');
      const run = runRipProcess({ cmd: req.tools.ffmpeg.path, args: job.args, partial, final, durationSeconds: job.durationSeconds, step: job.step, stallTimeoutMs: req.stallTimeoutMs, onProgress: req.onProgress, onLog: req.onLog, signal });
      handed = true;
      resolve({
        get process() {
          return run.process;
        },
        done: settledCode,
        cancel: run.cancel,
        failure: run.failure,
      });
      return run.done;
    });
    const settledCode = whole.then(
      (code) => code,
      (err: Error) => {
        if (!handed) reject(err);
        return -1;
      },
    );
  });
}
