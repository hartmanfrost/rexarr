/**
 * The native disc backend's own model: what the Blu-ray and DVD readers find on a disc before it becomes the
 * DiscInfo / DiscTitle the rest of Rexarr works with. Types only; nothing here leaves the server.
 *
 * The native backend reads sources that are already decrypted - a folder holding BDMV/ or VIDEO_TS/, or an image
 * of one - and rips a title with FFmpeg by stream copy. It never decrypts anything, and it never writes into the
 * source: a source may be a download that is still seeding.
 */
import type { DiscTitle, NativeToolsInfo } from '../../../../shared/types.js';

export type { NativeToolsInfo };

// ---- the source -----------------------------------------------------------------------------------

/** A path source as the native backend sees it. */
export interface NativeSource {
  kind: 'bluray' | 'dvd';
  container: 'folder' | 'iso';
  /** Absolute path: the disc root (the folder holding BDMV/ or VIDEO_TS/), or the image file. */
  path: string;
  /** The Rexarr source string it was read from: "file:/discs/X" or "iso:/discs/X.iso". */
  source: string;
}

// ---- Blu-ray ----------------------------------------------------------------------------------------

/**
 * What a stream in a playlist's STN table is. `interactive` (IG, menus) and `text` (TextST) are listed so the
 * scan can say they were seen, but are not ripped.
 */
export type BdStreamKind = 'video' | 'audio' | 'subtitle' | 'interactive' | 'text';

/** One entry of an STN table. */
export interface BdStream {
  kind: BdStreamKind;
  /** The transport stream PID: 0x1011 for the main video, 0x1100+ audio, 0x1200+ PG subtitles. */
  pid: number;
  /** stream_coding_type: 0x02 MPEG-2, 0x1B H.264, 0x24 HEVC, 0xEA VC-1, 0x80 LPCM, 0x81 AC-3, 0x82 DTS,
   * 0x83 TrueHD, 0x84 E-AC-3, 0x85 DTS-HD HRA, 0x86 DTS-HD MA, 0xA1/0xA2 secondary audio, 0x90 PG,
   * 0x91 IG, 0x92 TextST. */
  codingType: number;
  /** The codec in the vocabulary of model.ts (CODEC), so it reads like MakeMKV's: "TrueHD", "PGS". */
  codec: string;
  /** ISO 639-2 code, lowercase ("eng"), as the STN stores it; '' for video or a blank entry. */
  language: string;
  /** A secondary stream (picture-in-picture video, secondary commentary audio): listed, never ripped. */
  secondary?: boolean;
  /** Video: "1920x1080", from video_format (1 480i, 2 576i, 3 480p, 4 1080i, 5 720p, 6 1080p, 7 576p, 8 2160p). */
  resolution?: string;
  /** Video: "23.976", from frame_rate (1 23.976, 2 24, 3 25, 4 29.97, 6 50, 7 59.94). */
  frameRate?: string;
  /** Video: video_format and frame_rate as stored, for anything the strings above do not say. */
  videoFormat?: number;
  frameRateCode?: number;
  /** Audio: channel count from audio_presentation_type (1 mono, 3 stereo, 6 multichannel, 12 stereo + multi). */
  channels?: number;
  /** Audio: in Hz, from sampling_frequency (1 48 kHz, 4 96 kHz, 5 192 kHz, 12 192/48, 14 96/48). */
  sampleRate?: number;
  /** Audio: audio_presentation_type and sampling_frequency as stored. */
  audioPresentation?: number;
  sampleRateCode?: number;
}

/** One play item of a playlist: a stretch of one clip. */
export interface BdPlayItem {
  /** The clip's five digits: "00001" is BDMV/STREAM/00001.m2ts and BDMV/CLIPINF/00001.clpi. */
  clip: string;
  /** "M2TS". */
  codecId: string;
  /** IN_time / OUT_time on the clip's timeline, in 45 kHz ticks. */
  inTime: number;
  outTime: number;
  /** connection_condition: 1 not seamless, 5 seamless, 6 seamless with a clean break. */
  connectionCondition: number;
  /** ref_to_STC_id. */
  stcId: number;
  /** A multi-angle item's other angles' clips. Only angle 1 (`clip`) is ripped. */
  angleClips?: string[];
}

/** A playlist mark. Entry marks are the chapters. */
export interface BdMark {
  /** mark_type: 1 entry mark (a chapter), 2 link point. */
  type: number;
  /** ref_to_PlayItem_id: index into BdPlaylist.playItems. */
  playItem: number;
  /** mark_time_stamp in 45 kHz ticks on that play item's clip timeline (so it is compared with its inTime). */
  time: number;
}

/** One BDMV/PLAYLIST/*.mpls, parsed. */
export interface BdPlaylist {
  /** "00800.mpls", as found on the disc (case kept). */
  file: string;
  /** 800. */
  number: number;
  playItems: BdPlayItem[];
  /**
   * The streams of the first play item's STN table, in STN order: primary video, primary audio, PG, IG,
   * secondary audio, secondary video, as the table lists them. The rip maps them in this order, so the Nth
   * audio entry that is ripped is the Nth audio track of the MKV and DiscTitle.audioTracks[N].
   */
  streams: BdStream[];
  /**
   * Streams that a later play item's STN lists and the first one's does not, by PID, in the order first seen. They
   * are not ripped - the title and the rip follow the first play item's table - and the scan says so.
   */
  laterStreams?: BdStream[];
  marks: BdMark[];
  /** Sum over play items of (outTime - inTime) / 45000, in seconds, not rounded. */
  durationSeconds: number;
  /** Chapter starts in seconds from the start of the playlist, from the entry marks: sorted, de-duplicated, first is 0. */
  chapters: number[];
}

/** One BDMV/CLIPINF/*.clpi, as far as the native backend needs it. */
export interface BdClipInfo {
  /** "00001". */
  clip: string;
  /** TS_recording_rate in bytes per second, when stored. */
  recordingRate?: number;
  /** Presentation start and end of each STC sequence, in 45 kHz ticks. */
  sequences: { stcId: number; start: number; end: number }[];
  /** ProgramInfo's streams, for channel layouts and sample rates the STN leaves out. */
  streams: BdStream[];
}

/** Why a playlist is not a title. */
export type BdDropReason = 'short' | 'duplicate' | 'loop' | 'no-video' | 'unreadable' | 'missing-clip';

/** Which playlists became titles, and what happened to the rest (for the scan log). */
export interface BdPlaylistChoice {
  /** In playlist-number order: kept[i] becomes the title with id i. */
  kept: BdPlaylist[];
  dropped: { file: string; reason: BdDropReason; detail?: string }[];
}

// ---- DVD --------------------------------------------------------------------------------------------

export interface DvdAudioStream {
  /** Position among the title's audio streams, 0-based: the order FFmpeg's dvdvideo demuxer gives them in. */
  index: number;
  /**
   * The MPEG stream id when known: 0x80+ AC-3, 0x88+ DTS, 0xA0+ LPCM, 0xC0+ MPEG audio. FFmpeg's dvdvideo demuxer
   * names MPEG audio 0x1C0+ instead, so the rip maps DVD streams by `index`, never by this id.
   */
  streamId?: number;
  /** In the vocabulary of model.ts: "AC3", "DTS", "LPCM", "MP2". */
  codec: string;
  /** ISO 639-2, lowercase; DVDs store ISO 639-1, which model.ts normalises. */
  language: string;
  channels?: number;
  sampleRate?: number;
  /** "Director's comments" and the like, from the IFO's code extension. */
  name?: string;
}

export interface DvdSubtitleStream {
  /** Position among the title's subpicture streams, 0-based, in FFmpeg's order. */
  index: number;
  streamId?: number;
  /** ISO 639-2, lowercase. */
  language: string;
  name?: string;
}

/** One title of a DVD's title table (TT_SRPT). */
export interface DvdTitleInfo {
  /** The disc's own title number, 1-based. What MakeMKV reports in TINFO 24, and what the rip asks FFmpeg for. */
  number: number;
  /** The title set (VTS_nn) it lives in. */
  vts: number;
  durationSeconds: number;
  chapters: number;
  /** Chapter starts in seconds, when the reader gives them. */
  chapterStarts?: number[];
  angles: number;
  width: number;
  height: number;
  /** "25", "29.97". */
  frameRate: string;
  /** "4:3", "16:9". */
  aspect?: string;
  /** "Mpeg2" or "Mpeg1". */
  videoCodec: string;
  audio: DvdAudioStream[];
  subtitles: DvdSubtitleStream[];
  /** Bytes the title's cells cover (sectors x 2048), for estimates. 0 when the reader cannot say. */
  sizeBytes: number;
  /** Which reader produced it. */
  reader: 'lsdvd' | 'ffprobe';
}

// ---- encryption -------------------------------------------------------------------------------------

/**
 * Whether a source is encrypted. `clear` and `encrypted` mean content was sampled and looked that way;
 * `unknown` means nothing could be sampled. Markers such as an AACS/ folder are evidence, not proof: many
 * decrypted backups keep them.
 */
export interface EncryptionVerdict {
  state: 'clear' | 'encrypted' | 'unknown';
  scheme?: 'aacs' | 'bdplus' | 'css';
  /** Markers found beside the content: "AACS", "BDSVM" (BD+), "MAKEMKV" ... */
  markers: string[];
  /** For the scan log: "AACS/ present; 0 of 64 aligned units scrambled in 00001.m2ts". */
  detail: string;
}

// ---- ripping ----------------------------------------------------------------------------------------

/** What the native rip needs to know about the title. Everything else is read from the source again. */
export type NativeRipTitle = Pick<DiscTitle, 'id' | 'name' | 'fileName' | 'durationSeconds' | 'sourceFile' | 'sourceTitleId'>;

export interface NativeRipRequest {
  src: NativeSource;
  /**
   * Addressed by its stable key, never by `id`: a Blu-ray by `sourceFile` ("00800.mpls" -> playlist 800), a DVD
   * by `sourceTitleId` ("06" -> title 6).
   */
  title: NativeRipTitle;
  /** A private work folder. The rip writes `<outDir>/<title.fileName>.partial` and renames it to `<outDir>/<title.fileName>`. */
  outDir: string;
  /** The probed tools; FFmpeg is `tools.ffmpeg.path`. */
  tools: NativeToolsInfo;
  /** 0-100 and a step name ("Copying", "Converting LPCM to FLAC"). */
  onProgress: (percent: number, step: string) => void;
  onLog: (line: string) => void;
  signal?: AbortSignal;
  /** Kill the rip when FFmpeg reports no progress for this long. */
  stallTimeoutMs: number;
}

/** Everything the Blu-ray argument builder needs; rip.ts fills it from the playlist re-read at rip time. */
export interface BdRipPlan {
  /** "bluray:<disc root>" or "bluray:<image file>". */
  input: string;
  playlist: number;
  /** The streams to rip, in STN order: the first primary video, every primary audio, every PG subtitle. */
  streams: BdStream[];
  /** An ffmetadata file with the chapters, when there are any. */
  chaptersFile?: string;
  /** The .partial file FFmpeg writes. */
  output: string;
  /** The MKV's own title tag. */
  containerTitle?: string;
}

export interface DvdRipPlan {
  /** The disc root folder or the image file. */
  input: string;
  /** The disc's own title number. */
  title: number;
  /** In FFmpeg's order; an LPCM stream is converted to FLAC, everything else copied. */
  audio: DvdAudioStream[];
  subtitles: DvdSubtitleStream[];
  /** The .partial file FFmpeg writes. */
  output: string;
  /** The MKV's own title tag. */
  containerTitle?: string;
}

/** One entry of an image's file listing. Paths use forward slashes and are relative to the image root. */
export interface IsoEntry {
  path: string;
  size: number;
  dir: boolean;
}
