/**
 * What the native disc backend can use on this machine: FFmpeg's features (the bluray: protocol, the dvdvideo
 * demuxer, the FLAC encoder), ffprobe, lsdvd, and 7z or bsdtar for reading images. Probed with each program's
 * own listing (`ffmpeg -hide_banner -protocols / -demuxers / -encoders`, version banners), cached for five
 * minutes per set of paths like makemkvInfo and ffmpegCapabilities are, every probe with a timeout.
 *
 * The NativeToolsInfo fields, and what each `can*` requires:
 *   canReadBlurayFolder  FFmpeg lists `bluray` as an input protocol
 *   canReadBlurayIso     the above, plus 7-Zip 26 or later for the metadata (see below). libbluray opens an image
 *                        itself (its UDF reader); whether this build can is only knowable by trying one, so this
 *                        is the requirement, not a proof
 *   canReadDvdFolder     FFmpeg lists the `dvdvideo` demuxer (which arrived in 7.0), and ffprobe (or lsdvd) is
 *                        there for the scan
 *   canReadDvdIso        the same: libdvdread opens an image directly
 *   ffmpeg.flac          FFmpeg has the flac encoder (needed only for LPCM tracks; its absence is in `missing`)
 *   missing              one line per missing piece, in words a user can act on ("FFmpeg was built without
 *                        libbluray, so it has no bluray: protocol - Blu-ray folders and images cannot be read")
 *
 * Image tools: every 7-Zip found (7zz, 7z, 7za on the PATH and in the usual install folders) is asked for its
 * version and the newest one is used; bsdtar only when there is no 7-Zip at all. A Blu-ray image needs 7-Zip 26
 * or later: a BD-ROM stores its .m2ts as UDF real-time files (ICB file type 249), which 7-Zip before 26.00
 * refuses ("Cannot open the file as archive"), and bsdtar has no UDF reader at all - it lists a Blu-ray image as
 * empty and exits 0. Both still read DVD images, which carry an ISO 9660 bridge. lsdvd is looked for on the
 * PATH; FFmpeg and ffprobe are `ffmpegPath` / `ffprobePath` from Settings, exactly as the encoder uses them.
 *
 * The output parsers are pure and unit tested in tools.test.ts with captured output.
 */
import fs from 'node:fs';
import type { NativeTool, NativeToolsInfo } from '../../../../shared/types.js';
import { runTool, ToolError } from './exec.js';

export interface NativeToolPaths {
  /** Settings → ffmpegPath. */
  ffmpegPath: string;
  /** Settings → ffprobePath. */
  ffprobePath: string;
}

/** The first 7-Zip release that reads UDF real-time files, which is how every Blu-ray image stores its streams. */
export const SEVEN_ZIP_BLURAY_MAJOR = 26;

/** Each probe is a listing or a banner; ten seconds is ample, and a hung binary must not hold the page. */
const PROBE_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 5 * 60_000;

/** 7-Zip under its usual names, then where installers put it when it is not on the PATH. */
const SEVEN_ZIP_CANDIDATES = ['7zz', '7z', '7za'];
const SEVEN_ZIP_KNOWN_PATHS = ['/opt/homebrew/bin/7zz', '/usr/local/bin/7zz', '/usr/local/bin/7z', 'C:\\Program Files\\7-Zip\\7z.exe'];

/** "7.1.1" and 7 from `ffmpeg -version`'s first line ("ffmpeg version 7.1.1-1+b1 Copyright ..."); a git build has no major. */
export function parseFfmpegVersion(stdout: string): { version: string; major?: number } {
  const line = (stdout ?? '').split(/\r?\n/).find((l) => /^\s*ff(mpeg|probe)\s+version\s/i.test(l)) ?? '';
  const raw = /version\s+(\S+)/i.exec(line)?.[1] ?? '';
  // n7.1.1 is how BtbN and the FFmpeg tags name a release; N-117770-g... (capital N) is a git snapshot
  const m = /^n?(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw);
  if (!m) return { version: raw };
  return { version: [m[1], m[2], m[3]].filter((p) => p !== undefined).join('.'), major: Number(m[1]) };
}

/** Does `ffmpeg -protocols` list this one under "Input:"? */
export function listsInputProtocol(stdout: string, name: string): boolean {
  let input = false;
  for (const raw of (stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (/^input:$/i.test(line)) input = true;
    else if (/^output:$/i.test(line)) input = false;
    else if (input && line === name) return true;
  }
  return false;
}

/** Does `ffmpeg -demuxers` (or -formats) list this demuxer? */
export function listsDemuxer(stdout: string, name: string): boolean {
  let body = false;
  for (const line of (stdout ?? '').split(/\r?\n/)) {
    // the legend ("D.. = Demuxing supported") ends at a line of dashes
    if (!body) {
      if (/^\s*-{2,}\s*$/.test(line)) body = true;
      continue;
    }
    // " D   dvdvideo        DVD-Video" (7.x: D, E, d flags) or " DE matroska ..." (older: D, E)
    const m = /^ ([D. ])([E. ])([d. ]?) (\S+)/.exec(line);
    if (m && m[1] === 'D' && m[4].split(',').includes(name)) return true;
  }
  return false;
}

/** Does `ffmpeg -encoders` list this encoder? */
export function listsEncoder(stdout: string, name: string): boolean {
  return (stdout ?? '').split(/\r?\n/).some((l) => l.trim().match(/^[VASFXBD.]{6}\s+(\S+)/)?.[1] === name);
}

/**
 * The version of a 7-Zip from its banner: "7-Zip 25.01 (arm64)", "7-Zip (z) 26.06", "7-Zip (a) 25.01",
 * p7zip's "7-Zip [64] 16.02". Undefined for anything that is not 7-Zip.
 */
export function parseSevenZipVersion(stdout: string): { version: string; major: number; minor: number } | undefined {
  const m = /7-Zip(?:\s+[[(][^\])]*[\])])*\s+(\d+)\.(\d+)/.exec(stdout ?? '');
  if (!m) return undefined;
  return { version: `${m[1]}.${m[2]}`, major: Number(m[1]), minor: Number(m[2]) };
}

/** "3.7.4" from `bsdtar --version` ("bsdtar 3.7.4 - libarchive 3.7.4 ..."). */
export function parseBsdtarVersion(stdout: string): string | undefined {
  return /\bbsdtar\s+(\d[\w.]*)/.exec(stdout ?? '')?.[1];
}

/** "0.20" from lsdvd's banner ("lsdvd 0.20 - GPL Copyright ..."), which it prints for -V. */
export function parseLsdvdVersion(output: string): string | undefined {
  return /\blsdvd\s+(\d[\w.]*)/.exec(output ?? '')?.[1];
}

/** Does this 7-Zip read Blu-ray images? */
export function sevenZipReadsBluray(version: string | undefined): boolean {
  const major = Number(/^(\d+)\./.exec(version ?? '')?.[1]);
  return Number.isFinite(major) && major >= SEVEN_ZIP_BLURAY_MAJOR;
}

/** Run a probe; the output on any exit code, or the reason it did not run. */
async function probe(cmd: string, args: string[]): Promise<{ out: string; code: number | null } | { error: string }> {
  try {
    const r = await runTool(cmd, args, { timeoutMs: PROBE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
    return { out: `${r.stdout}\n${r.stderr}`, code: r.code };
  } catch (err) {
    return { error: err instanceof ToolError ? err.message : (err as Error).message };
  }
}

type FfmpegTool = NativeToolsInfo['ffmpeg'];

async function probeFfmpeg(cmd: string): Promise<FfmpegTool> {
  const tool: FfmpegTool = { available: false, path: cmd, bluray: false, dvdvideo: false, flac: false };
  const [version, protocols, demuxers, encoders] = await Promise.all([
    probe(cmd, ['-version']),
    probe(cmd, ['-hide_banner', '-protocols']),
    probe(cmd, ['-hide_banner', '-demuxers']),
    probe(cmd, ['-hide_banner', '-encoders']),
  ]);
  if ('error' in version) return { ...tool, error: version.error };
  const v = parseFfmpegVersion(version.out);
  if (!v.version) return { ...tool, error: `${cmd} did not report an FFmpeg version` };
  tool.available = true;
  tool.version = v.version;
  if (v.major !== undefined) tool.major = v.major;
  if ('out' in protocols) tool.bluray = listsInputProtocol(protocols.out, 'bluray');
  if ('out' in demuxers) tool.dvdvideo = listsDemuxer(demuxers.out, 'dvdvideo');
  if ('out' in encoders) tool.flac = listsEncoder(encoders.out, 'flac');
  const failed = [protocols, demuxers, encoders].find((r): r is { error: string } => 'error' in r);
  if (failed) tool.error = `could not list FFmpeg's features: ${failed.error}`;
  return tool;
}

async function probeFfprobe(cmd: string): Promise<NativeTool> {
  const r = await probe(cmd, ['-version']);
  if ('error' in r) return { available: false, path: cmd, error: r.error };
  const v = parseFfmpegVersion(r.out);
  return v.version ? { available: true, path: cmd, version: v.version } : { available: false, path: cmd, error: `${cmd} did not report an ffprobe version` };
}

async function probeLsdvd(): Promise<NativeTool> {
  const r = await probe('lsdvd', ['-V']);
  if ('error' in r) return { available: false, path: 'lsdvd', error: r.error };
  // older builds exit non-zero after the banner; the banner is what counts
  const version = parseLsdvdVersion(r.out);
  return version ? { available: true, path: 'lsdvd', version } : { available: false, path: 'lsdvd', error: 'lsdvd did not report a version' };
}

type IsoTool = NativeToolsInfo['iso'];

/** The newest 7-Zip there is, else bsdtar, else nothing (with the reason). */
async function probeIsoTool(): Promise<IsoTool> {
  const names = [...SEVEN_ZIP_CANDIDATES, ...SEVEN_ZIP_KNOWN_PATHS.filter((p) => fs.existsSync(p))];
  const [sevens, bsdtar] = await Promise.all([
    Promise.all(
      names.map(async (cmd) => {
        const r = await probe(cmd, []);
        return 'out' in r ? { cmd, v: parseSevenZipVersion(r.out) } : { cmd, v: undefined };
      }),
    ),
    probe('bsdtar', ['--version']),
  ]);
  // newest first; for equal versions the earlier name (7zz, the upstream build) wins
  const best = sevens
    .filter((s): s is { cmd: string; v: NonNullable<ReturnType<typeof parseSevenZipVersion>> } => Boolean(s.v))
    .sort((a, b) => b.v.major - a.v.major || b.v.minor - a.v.minor)[0];
  if (best) return { available: true, path: best.cmd, version: best.v.version, tool: '7z' };
  const bsdtarVersion = 'out' in bsdtar ? parseBsdtarVersion(bsdtar.out) : undefined;
  if (bsdtarVersion) return { available: true, path: 'bsdtar', version: bsdtarVersion, tool: 'bsdtar' };
  return { available: false, path: '7zz', error: 'neither 7-Zip (7zz, 7z) nor bsdtar was found' };
}

/** The `can*` answers and the sentences that explain every `false`, from what the probes found. Pure. */
export function summariseTools(t: Pick<NativeToolsInfo, 'ffmpeg' | 'ffprobe' | 'lsdvd' | 'iso'>): Pick<NativeToolsInfo, 'available' | 'canReadBlurayFolder' | 'canReadBlurayIso' | 'canReadDvdFolder' | 'canReadDvdIso' | 'missing'> {
  const missing: string[] = [];
  const ff = t.ffmpeg;
  const named = ff.version ? `FFmpeg ${ff.version}` : 'FFmpeg';
  if (!ff.available) {
    missing.push(`FFmpeg could not be run (${ff.error ?? `not found at "${ff.path}"`}) - set its path in Settings; the native disc reader rips with it`);
  } else if (ff.error && !ff.bluray && !ff.dvdvideo) {
    missing.push(`${named} ${ff.error} - the native disc reader cannot tell what it supports`);
  }
  const bluray = ff.available && ff.bluray;
  // the dvdvideo demuxer only exists from 7.0 on; a build without a major (a git snapshot) is judged by the listing
  const dvdvideo = ff.available && ff.dvdvideo && (ff.major === undefined || ff.major >= 7);
  if (ff.available && !ff.bluray) missing.push(`${named} was built without libbluray, so it has no bluray: protocol - Blu-ray folders and images cannot be read`);
  if (ff.available && !dvdvideo) {
    missing.push(
      ff.major !== undefined && ff.major < 7
        ? `${named} is older than 7.0, which brought the dvdvideo demuxer - DVD folders and images cannot be read (install FFmpeg 7 or later built with libdvdnav and libdvdread)`
        : `${named} was built without libdvdnav / libdvdread, so it has no dvdvideo demuxer - DVD folders and images cannot be read`,
    );
  }
  const dvdLister = t.ffprobe.available || t.lsdvd.available;
  if (dvdvideo && !dvdLister) missing.push(`Neither ffprobe (${t.ffprobe.path}) nor lsdvd could be run - DVD titles cannot be listed (set the ffprobe path in Settings, or install lsdvd)`);
  if (ff.available && (bluray || dvdvideo) && !ff.flac) missing.push(`${named} has no FLAC encoder - titles with LPCM audio cannot be ripped (Matroska cannot hold Blu-ray or DVD LPCM as it is, and FLAC keeps it lossless)`);
  const isoReadsBluray = t.iso.available && t.iso.tool === '7z' && sevenZipReadsBluray(t.iso.version);
  if (bluray && !isoReadsBluray) {
    const install = 'install 7-Zip 26 or later, the 7zz program';
    const which = [t.iso.tool === 'bsdtar' ? 'bsdtar' : '7-Zip', t.iso.version].filter(Boolean).join(' ');
    if (!t.iso.available) missing.push(`Neither 7-Zip nor bsdtar was found - Blu-ray images cannot be read (${install})`);
    else if (t.iso.tool === 'bsdtar') missing.push(`${which} has no UDF reader - Blu-ray images cannot be read (${install})`);
    else missing.push(`${which} (${t.iso.path}) cannot read Blu-ray images: they store their streams as UDF real-time files, which 7-Zip reads from 26.00 on - ${install}`);
  }
  const canReadBlurayFolder = bluray;
  // libbluray reads the image itself through libudfread; 7-Zip is needed only for the playlists and clip
  // information the scan parses. That this libbluray build opens images is assumed, not probed.
  const canReadBlurayIso = bluray && isoReadsBluray;
  const canReadDvdFolder = dvdvideo && dvdLister;
  // libdvdread opens an image file as it opens a folder, so no image tool is needed for a DVD
  const canReadDvdIso = canReadDvdFolder;
  return { available: canReadBlurayFolder || canReadBlurayIso || canReadDvdFolder || canReadDvdIso, canReadBlurayFolder, canReadBlurayIso, canReadDvdFolder, canReadDvdIso, missing };
}

async function probeAll(paths: NativeToolPaths): Promise<NativeToolsInfo> {
  const [ffmpeg, ffprobe, lsdvd, iso] = await Promise.all([probeFfmpeg(paths.ffmpegPath || 'ffmpeg'), probeFfprobe(paths.ffprobePath || 'ffprobe'), probeLsdvd(), probeIsoTool()]);
  return { ffmpeg, ffprobe, lsdvd, iso, ...summariseTools({ ffmpeg, ffprobe, lsdvd, iso }), checkedAt: new Date().toISOString() };
}

let cache: { key: string; at: number; info: NativeToolsInfo } | null = null;
/** Probes in flight, so callers asking at the same moment (a scan and the System page) share one. */
const inflight = new Map<string, Promise<NativeToolsInfo>>();

/** Probe (or return the cached probe of) everything the native backend uses. Never rejects: a missing tool is a `false`. */
export async function nativeToolsInfo(paths: NativeToolPaths, force = false): Promise<NativeToolsInfo> {
  const key = `${paths.ffmpegPath}\n${paths.ffprobePath}`;
  if (!force && cache && cache.key === key && Date.now() - cache.at < CACHE_TTL_MS) return cache.info;
  const running = inflight.get(key);
  if (running) return running;
  const p = probeAll(paths)
    .catch((err): NativeToolsInfo => {
      // probeAll handles every tool's failure itself; this is only a backstop for the "never rejects" promise
      const error = (err as Error).message;
      const none = { available: false, error };
      const ffmpeg = { ...none, path: paths.ffmpegPath, bluray: false, dvdvideo: false, flac: false };
      const rest = { ffprobe: { ...none, path: paths.ffprobePath }, lsdvd: { ...none, path: 'lsdvd' }, iso: { ...none, path: '7zz' } };
      return { ffmpeg, ...rest, ...summariseTools({ ffmpeg, ...rest }), checkedAt: new Date().toISOString() };
    })
    .then((info) => {
      cache = { key, at: Date.now(), info };
      return info;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
