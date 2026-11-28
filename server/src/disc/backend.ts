/**
 * Which program reads and rips a disc, behind one interface.
 *
 * `makemkv` is upstream's path, unchanged: makemkvcon scans and rips, drives and images alike. `native` reads
 * folders and images that are already decrypted - BDMV, VIDEO_TS, and images of either - with Rexarr's own
 * reader and rips with FFmpeg by stream copy; it never decrypts, and never writes into the source.
 *
 * The two number titles differently. MakeMKV's title id is its own index after the minimum-length filter, and
 * its rip is addressed by that id and the same minimum. A native title id is display order only; its rip is
 * addressed by the title's stable key - `sourceFile` ("00800.mpls") on a Blu-ray, `sourceTitleId` ("06") on a
 * DVD. So a disc is ripped by the backend that scanned it, which is why the scan records it on the rip
 * (DiscRip.backend) and the rip looks it up with backendByName rather than choosing again.
 *
 * Choosing (Settings → Disc ripping → Backend):
 *   makemkv  always MakeMKV, exactly as upstream
 *   native   folders and images with the native reader; a drive, or a disc on an agent, is refused with a reason
 *   auto     drives and agents: MakeMKV. Folders and images: the native reader when it can read that kind of
 *            source here and the source is not encrypted, otherwise MakeMKV when it is installed
 *
 * Two Blu-ray images are decrypted and readable, but FFmpeg will not rip them, so they count as "cannot read"
 * too: one that keeps an AACS/ folder (aacsImage, known before the scan) and one with no playlist of three
 * minutes (LIBBLURAY_MIN_SECONDS, known after it, which is why the scan can still move to MakeMKV: nativeFallback).
 */
import fs from 'node:fs';
import type { DiscBackendName, DiscBackendSetting, DiscTitle, MakemkvInfo, NativeToolsInfo, Settings } from '../../../shared/types.js';
import { emptyScanNote as makemkvEmptyScanNote, lastRealMessage, makemkvInfo, readDisc as makemkvReadDisc, resolveMakemkv, ripTitle as makemkvRipTitle, type DiscInfo } from './makemkv.js';
import { scanBluray } from './native/bluray.js';
import { scanDvd } from './native/dvd.js';
import { detectEncryption } from './native/encryption.js';
import { bounded } from './native/exec.js';
import { deferredHandle, type RipHandle } from './native/handle.js';
import { ripTitleNative } from './native/rip.js';
import { isPathSource, parseSourceString, resolveNativeSource } from './native/source.js';
import { nativeToolsInfo } from './native/tools.js';
import type { EncryptionVerdict, NativeSource } from './native/types.js';

export type { DiscInfo, RipHandle };

/** What the backends need from Settings, so this file does not reach into the store. */
export interface BackendContext {
  /** Settings → disc.makemkvPath, as configured (resolved with resolveMakemkv). */
  makemkvPath: string;
  ffmpegPath: string;
  ffprobePath: string;
  /** A native rip whose FFmpeg reports no progress for this long is stopped. */
  stallTimeoutMs: number;
}

export function backendContext(s: Pick<Settings, 'disc' | 'ffmpegPath' | 'ffprobePath' | 'stallTimeoutMinutes'>): BackendContext {
  return { makemkvPath: s.disc.makemkvPath, ffmpegPath: s.ffmpegPath, ffprobePath: s.ffprobePath, stallTimeoutMs: Math.max(1, s.stallTimeoutMinutes || 10) * 60_000 };
}

export interface BackendRipRequest {
  /** The source the disc was scanned from: "iso:/x.iso", "file:/x", "disc:0", "dev:/dev/sr0". */
  source: string;
  /** The title as the scan described it. */
  title: DiscTitle;
  /** A private, empty work folder. The rip leaves exactly one finished .mkv in it, or none. */
  outDir: string;
  /** MakeMKV numbers titles after this filter, so it must be the scan's. The native rip ignores it. */
  minLengthSeconds: number;
  onProgress: (percent: number, step: string) => void;
  onLog: (line: string) => void;
  /** Aborting it cancels the rip, as handle.cancel() does. */
  signal?: AbortSignal;
}

export interface DiscBackend {
  readonly name: DiscBackendName;
  /** What to call it in a log line: "MakeMKV", "the native reader (FFmpeg)". */
  readonly label: string;
  /** Scan a disc. Rejects with a reason a user can act on. */
  readDisc(source: string, minLengthSeconds: number, signal?: AbortSignal): Promise<DiscInfo>;
  /** Rip one title into `req.outDir`. Returns at once; `done` says how it went. */
  ripTitle(req: BackendRipRequest): RipHandle;
  /** What to tell the user when a scan found no titles (see makemkv.ts emptyScanNote for the arguments). */
  emptyScanNote(
    source: string,
    minSeconds: number,
    withoutMinimum: { count: number; longestSeconds: number } | null,
    messages?: string[],
    disc?: { driveName?: string; discType?: 'bluray' | 'dvd' | 'cd' | 'unknown' },
  ): string;
}

/** Everything this file calls outside itself, so the choice can be tested without the tools. */
export interface BackendDeps {
  makemkvInfo: (configured: string, force?: boolean) => Promise<MakemkvInfo>;
  nativeToolsInfo: typeof nativeToolsInfo;
  resolveNativeSource: typeof resolveNativeSource;
  detectEncryption: typeof detectEncryption;
  scanBluray: typeof scanBluray;
  scanDvd: typeof scanDvd;
  ripTitleNative: typeof ripTitleNative;
}

const DEPS: BackendDeps = { makemkvInfo, nativeToolsInfo, resolveNativeSource, detectEncryption, scanBluray, scanDvd, ripTitleNative };

// ---- MakeMKV ----------------------------------------------------------------------------------------

export function makemkvBackend(ctx: BackendContext): DiscBackend {
  const bin = () => resolveMakemkv(ctx.makemkvPath);
  return {
    name: 'makemkv',
    label: 'MakeMKV',
    readDisc: (source, minLengthSeconds, signal) => makemkvReadDisc(bin(), source, minLengthSeconds, signal),
    ripTitle(req) {
      const handle: RipHandle = makemkvRipTitle(bin(), req.source, req.title.id, req.outDir, req.minLengthSeconds, req.onProgress, req.onLog);
      if (req.signal?.aborted) handle.cancel();
      else req.signal?.addEventListener('abort', () => handle.cancel(), { once: true });
      return handle;
    },
    emptyScanNote: makemkvEmptyScanNote,
  };
}

// ---- native -----------------------------------------------------------------------------------------

/** What the native reader makes of a source, before reading any titles. */
export interface NativeInspection {
  source: string;
  tools: NativeToolsInfo;
  /** The source, when it could be told what it is. */
  src?: NativeSource;
  /** Why it could not be, when it could not. */
  error?: string;
  /** The tools here can read this kind of source (a Blu-ray image, a DVD folder ...). */
  canRead: boolean;
  /** What is missing for it, when it cannot. */
  missing: string[];
  /** Absent when it was not checked: a source that cannot be read, or a rip (the scan checked). */
  encryption?: EncryptionVerdict;
}

const kindLabel = (k: NativeSource['kind']) => (k === 'bluray' ? 'Blu-ray' : 'DVD');
const containerLabel = (c: NativeSource['container']) => (c === 'iso' ? 'image' : 'folder');

/** Can these tools read this kind of source? */
export function toolsCanRead(tools: NativeToolsInfo, src: Pick<NativeSource, 'kind' | 'container'>): boolean {
  if (src.kind === 'bluray') return src.container === 'iso' ? tools.canReadBlurayIso : tools.canReadBlurayFolder;
  return src.container === 'iso' ? tools.canReadDvdIso : tools.canReadDvdFolder;
}

/** Inspections are remembered briefly, so choosing a backend and then scanning with it samples the source once. */
const inspected = new Map<string, { at: number; value: NativeInspection }>();
const INSPECTION_TTL_MS = 60_000;

/** Size and time of the source, so a replaced one is looked at again. Bounded: it may be on a share that stopped answering. */
async function sourceStamp(source: string, signal?: AbortSignal): Promise<string> {
  const p = parseSourceString(source)?.path;
  if (!p) return '';
  try {
    const st = await bounded(fs.promises.stat(p), `Reading ${p}`, signal);
    return `${st.size}:${st.mtimeMs}`;
  } catch (err) {
    if (signal?.aborted) throw err;
    return '';
  }
}

/**
 * Look at a path source: what it is, whether the tools here can read it, and (unless `encryption` is false)
 * whether it is encrypted. Never rejects for an unreadable source - that is `error` - only when cancelled.
 */
export async function inspectNativeSource(source: string, ctx: BackendContext, opts: { signal?: AbortSignal; encryption?: boolean; force?: boolean } = {}, deps: BackendDeps = DEPS): Promise<NativeInspection> {
  const checkEncryption = opts.encryption !== false;
  const key = `${source}\n${checkEncryption}\n${await sourceStamp(source, opts.signal)}`;
  const hit = inspected.get(key);
  if (!opts.force && hit && Date.now() - hit.at < INSPECTION_TTL_MS) return hit.value;
  for (const [k, v] of inspected) if (Date.now() - v.at >= INSPECTION_TTL_MS) inspected.delete(k);

  const tools = await deps.nativeToolsInfo({ ffmpegPath: ctx.ffmpegPath, ffprobePath: ctx.ffprobePath });
  const look = async (): Promise<NativeInspection> => {
    let src: NativeSource;
    try {
      src = await deps.resolveNativeSource(source, { tools, signal: opts.signal });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      return { source, tools, error: (err as Error).message, canRead: false, missing: [] };
    }
    const canRead = toolsCanRead(tools, src);
    const out: NativeInspection = { source, tools, src, canRead, missing: canRead ? [] : tools.missing };
    if (canRead && checkEncryption) {
      try {
        out.encryption = await deps.detectEncryption(src, { tools, signal: opts.signal });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        out.encryption = { state: 'unknown', markers: [], detail: `could not sample it: ${(err as Error).message}` };
      }
    }
    return out;
  };
  const value = await look();
  inspected.set(key, { at: Date.now(), value });
  return value;
}

/** "This Blu-ray is AACS-encrypted (...). The native reader ... never decrypts" - the start of every refusal of one. */
function encryptedText(src: NativeSource, v: EncryptionVerdict): string {
  const scheme = v.scheme === 'css' ? 'CSS' : v.scheme === 'bdplus' ? 'BD+' : v.scheme === 'aacs' ? 'AACS' : src.kind === 'dvd' ? 'CSS' : 'AACS';
  return `This ${kindLabel(src.kind)} ${containerLabel(src.container)} is ${scheme}-encrypted (${v.detail}). Rexarr's native reader reads only decrypted folders and images and never decrypts`;
}

/**
 * A Blu-ray image that keeps an AACS/ folder. FFmpeg's Blu-ray reader (libbluray) refuses any disc that has one
 * ("Media stream encrypted with AACS"), even when every stream is decrypted. A folder is read around it - the rip
 * points libbluray at a copy of the tree without AACS/, or reads the clips directly - but an image cannot be.
 */
export function aacsImage(seen: Pick<NativeInspection, 'src' | 'encryption'>): boolean {
  return seen.src?.kind === 'bluray' && seen.src.container === 'iso' && (seen.encryption?.markers ?? []).some((m) => m.toUpperCase() === 'AACS');
}

const AACS_IMAGE = "FFmpeg's Blu-ray reader refuses an image that keeps an AACS/ folder, even a decrypted one";

/** Why the native reader will not read this inspected source, or null when it will. */
export function nativeRefusal(seen: Pick<NativeInspection, 'src' | 'error' | 'canRead' | 'missing' | 'encryption'>): string | null {
  if (!seen.src) return `The native reader cannot read this source: ${seen.error ?? 'it is not a disc folder or image'}`;
  if (!seen.canRead) return `The native reader cannot read a ${kindLabel(seen.src.kind)} ${containerLabel(seen.src.container)} on this machine: ${seen.missing.join('; ') || 'a tool it needs is missing'}`;
  if (seen.encryption?.state === 'encrypted') return `${encryptedText(seen.src, seen.encryption)}. Rip it with MakeMKV instead (Settings → Disc ripping → Backend: Auto or MakeMKV).`;
  if (aacsImage(seen)) return `The native reader cannot rip this Blu-ray image: ${AACS_IMAGE}. Open the disc as an extracted folder, or rip the image with MakeMKV (Settings → Disc ripping → Backend: Auto or MakeMKV).`;
  return null;
}

/**
 * FFmpeg's bluray: protocol opens a disc only when it has a playlist of at least this many seconds - it asks
 * libbluray for its relevant titles with a hard-coded three-minute minimum, and there is no option for it. Images
 * are always read that way; folders are mostly read clip by clip (rip.ts) and are not affected.
 */
export const LIBBLURAY_MIN_SECONDS = 180;

/**
 * The native reader read the disc, but FFmpeg will not be able to rip it. A scan that ends in one of these is
 * retried with MakeMKV when the backend is Auto and MakeMKV is installed (nativeFallback), so a disc that is
 * ready is never one whose every rip fails.
 */
export class NativeCannotRip extends Error {
  /** What the scan found, so an empty-scan note can still count the titles. */
  constructor(message: string, readonly info?: DiscInfo) {
    super(message);
  }
}

/** MakeMKV instead, when the scan failed with NativeCannotRip and the setting allows it; otherwise null. */
export async function nativeFallback(err: unknown, setting: DiscBackendSetting, ctx: BackendContext, deps: BackendDeps = DEPS): Promise<BackendChoice | null> {
  if (!(err instanceof NativeCannotRip) || setting !== 'auto') return null;
  const mk = await deps.makemkvInfo(ctx.makemkvPath).catch(() => null);
  if (!mk?.available) return null;
  return { name: 'makemkv', backend: makemkvBackend(ctx), reason: 'MakeMKV, because the native reader cannot rip this disc' };
}

/** One line for the scan log saying what the native reader is reading. */
function describeInspection(seen: NativeInspection): string {
  if (!seen.src) return `Native reader: ${seen.error ?? 'not a disc folder or image'}`;
  const enc = seen.encryption ? `; ${seen.encryption.state === 'clear' ? 'not encrypted' : seen.encryption.state === 'unknown' ? 'encryption could not be checked' : 'encrypted'}: ${seen.encryption.detail}` : '';
  return `Native reader: ${kindLabel(seen.src.kind)} ${containerLabel(seen.src.container)} ${seen.src.path}${enc}`;
}

/** The empty-scan note in the native reader's words: the same two cases as MakeMKV's, without MakeMKV's causes. */
export function nativeEmptyScanNote(source: string, minSeconds: number, withoutMinimum: { count: number; longestSeconds: number } | null, messages: string[] = []): string {
  const where = `The native reader read ${parseSourceString(source)?.path ?? source}`;
  const said = lastRealMessage(messages);
  const quote = said ? ` It said: “${said}”.` : '';
  if (withoutMinimum === null) return `${where} and found no titles. Reading it again without a minimum length did not work either – the disc log has what happened.${quote}`;
  if (withoutMinimum.count > 0) {
    const longest = withoutMinimum.longestSeconds >= 60 ? `${Math.round(withoutMinimum.longestSeconds / 60)} min` : `${withoutMinimum.longestSeconds}s`;
    return `${where} and found ${withoutMinimum.count} title(s), but none reached the ${minSeconds}s minimum – the longest is ${longest}. Lower “Minimum title length” in Settings → Disc ripping, or tick “Include extras and specials”.`;
  }
  return `${where} and found no titles at all, even with no minimum length.${quote} Usually the folder or image is incomplete (no playlists in BDMV/PLAYLIST, or no title IFOs in VIDEO_TS), or every playlist was a duplicate or a loop.`;
}

export function nativeBackend(ctx: BackendContext, deps: BackendDeps = DEPS): DiscBackend {
  return {
    name: 'native',
    label: 'the native reader (FFmpeg)',
    async readDisc(source, minLengthSeconds, signal) {
      const seen = await inspectNativeSource(source, ctx, { signal }, deps);
      const refusal = nativeRefusal(seen);
      if (refusal) throw new Error(refusal);
      const src = seen.src!;
      const opts = { minLengthSeconds, tools: seen.tools, signal };
      const info = src.kind === 'bluray' ? await deps.scanBluray(src, opts) : await deps.scanDvd(src, opts);
      const longest = Math.max(0, ...info.titles.map((t) => t.durationSeconds));
      if (src.kind === 'bluray' && src.container === 'iso' && info.titles.length && longest < LIBBLURAY_MIN_SECONDS) {
        throw new NativeCannotRip(`The native reader cannot rip this Blu-ray image: FFmpeg's Blu-ray reader opens only a disc with a playlist of at least ${LIBBLURAY_MIN_SECONDS / 60} minutes, and the longest here runs ${longest}s. Open the disc as an extracted folder, or rip the image with MakeMKV (Settings → Disc ripping → Backend: Auto or MakeMKV).`, info);
      }
      const warn = seen.encryption?.state === 'unknown' ? [`Could not check whether it is encrypted (${seen.encryption.detail}); if the rip comes out as noise, it is, and needs MakeMKV.`] : [];
      return { ...info, messages: [describeInspection(seen), ...warn, ...info.messages] };
    },
    ripTitle(req) {
      return deferredHandle(
        async (signal) => {
          // the scan already checked for encryption; the rip only needs to know what it is reading
          const seen = await inspectNativeSource(req.source, ctx, { signal, encryption: false }, deps);
          const refusal = nativeRefusal(seen);
          if (refusal) throw new Error(refusal);
          return deps.ripTitleNative({ src: seen.src!, title: req.title, outDir: req.outDir, tools: seen.tools, onProgress: req.onProgress, onLog: req.onLog, signal, stallTimeoutMs: ctx.stallTimeoutMs });
        },
        { onLog: req.onLog, signal: req.signal },
      );
    },
    emptyScanNote: (source, minSeconds, withoutMinimum, messages) => nativeEmptyScanNote(source, minSeconds, withoutMinimum, messages),
  };
}

/** The backend a rip was scanned with. A rip from before there was a choice has none, and was MakeMKV's. */
export function backendByName(name: DiscBackendName | undefined, ctx: BackendContext, deps: BackendDeps = DEPS): DiscBackend {
  return name === 'native' ? nativeBackend(ctx, deps) : makemkvBackend(ctx);
}

// ---- choosing -------------------------------------------------------------------------------------

/** Where a disc is, for choosing: a drive here, anything on an agent, or a folder / image here. */
export type DiscWhere = 'drive' | 'agent' | 'path';

export interface BackendFacts {
  setting: DiscBackendSetting;
  where: DiscWhere;
  /** The native reader's view of a path source. Absent for drives and when the setting is makemkv. */
  native?: Pick<NativeInspection, 'src' | 'error' | 'canRead' | 'missing' | 'encryption'>;
  /** MakeMKV, when it had to be asked. Absent: it was not needed for this decision. */
  makemkv?: Pick<MakemkvInfo, 'available' | 'error'>;
}

export type BackendDecision = { name: DiscBackendName; reason: string; warning?: string; error?: undefined } | { name?: undefined; error: string };

/** The native reader can take this source as it is, with nothing in doubt. */
export function nativeIsClean(n: BackendFacts['native']): boolean {
  if (!n || nativeRefusal(n)) return false;
  return !(n.encryption?.state === 'unknown' && n.encryption.markers.length > 0);
}

/**
 * The choice, from what is known. Pure: pickBackend gathers the facts. The reasons are log lines; an error is
 * the message the scan fails with.
 */
export function decideBackend(f: BackendFacts): BackendDecision {
  if (f.setting === 'makemkv') return { name: 'makemkv', reason: 'Backend is set to MakeMKV' };
  if (f.where === 'agent') {
    if (f.setting === 'native') return { error: 'This disc is on an agent, and agents rip with MakeMKV only; the native reader works on this server. Set Backend to Auto or MakeMKV (Settings → Disc ripping) to rip it.' };
    return { name: 'makemkv', reason: 'agents rip with MakeMKV' };
  }
  if (f.where === 'drive') {
    if (f.setting === 'native') return { error: 'Backend is set to Native, which reads only decrypted folders and images; a disc in a drive is encrypted and needs MakeMKV. Set Backend to Auto or MakeMKV (Settings → Disc ripping) to rip drives.' };
    return { name: 'makemkv', reason: 'a disc in a drive is read with MakeMKV' };
  }

  const n = f.native ?? { canRead: false, missing: [], error: 'it was not looked at' };
  const fallback = (why: string): BackendDecision =>
    f.makemkv?.available ? { name: 'makemkv', reason: `MakeMKV, because ${why}` } : { error: `${why[0].toUpperCase()}${why.slice(1)}, and MakeMKV, which could read it, was not found${f.makemkv?.error ? ` (${f.makemkv.error})` : ''}.` };

  if (!n.src) {
    const why = `the native reader cannot read this source: ${n.error ?? 'it is not a disc folder or image'}`;
    return f.setting === 'native' ? { error: `The native reader cannot read this source: ${n.error ?? 'it is not a disc folder or image'}` } : fallback(why);
  }
  const what = `${kindLabel(n.src.kind)} ${containerLabel(n.src.container)}`;
  if (!n.canRead) {
    const missing = n.missing.join('; ') || 'a tool it needs is missing';
    return f.setting === 'native' ? { error: nativeRefusal(n)! } : fallback(`the native reader cannot read a ${what} here (${missing})`);
  }
  if (n.encryption?.state === 'encrypted') {
    if (f.setting === 'native') return { error: nativeRefusal(n)! };
    return f.makemkv?.available ? { name: 'makemkv', reason: `MakeMKV, because the ${what} is encrypted (${n.encryption.detail})` } : { error: `${encryptedText(n.src, n.encryption)}, and MakeMKV, which can decrypt it, was not found${f.makemkv?.error ? ` (${f.makemkv.error})` : ''}.` };
  }
  if (aacsImage(n)) return f.setting === 'native' ? { error: nativeRefusal(n)! } : fallback(`the native reader cannot rip this ${what}: ${AACS_IMAGE}`);
  if (n.encryption?.state === 'unknown' && n.encryption.markers.length > 0) {
    const doubt = `could not confirm the ${what} is decrypted (${n.encryption.detail}; it carries ${n.encryption.markers.join(', ')})`;
    if (f.setting === 'auto' && f.makemkv?.available) return { name: 'makemkv', reason: `MakeMKV, because the native reader ${doubt}` };
    return { name: 'native', reason: `the native reader: decrypted ${what} expected`, warning: `The native reader ${doubt}; if the rip comes out as noise, the disc is encrypted and needs MakeMKV.` };
  }
  const detail = n.encryption ? ` (${n.encryption.detail})` : '';
  return { name: 'native', reason: `the native reader: decrypted ${what}${detail}` };
}

export interface BackendChoice {
  name: DiscBackendName;
  backend: DiscBackend;
  /** For the rip log: why this backend. */
  reason: string;
  /** Something to log as a warning, when the choice stands on an assumption. */
  warning?: string;
}

/**
 * Choose the backend to scan a disc with. Asks only what the decision needs: nothing for `makemkv` or a drive,
 * the native reader's view of a folder or image otherwise, and MakeMKV only when the native reader cannot take
 * the source cleanly. Rejects with the reason when neither can read it.
 */
export async function pickBackend(setting: DiscBackendSetting, source: string, ctx: BackendContext, opts: { onAgent?: boolean; signal?: AbortSignal } = {}, deps: BackendDeps = DEPS): Promise<BackendChoice> {
  const where: DiscWhere = opts.onAgent ? 'agent' : isPathSource(source) ? 'path' : 'drive';
  const native = setting !== 'makemkv' && where === 'path' ? await inspectNativeSource(source, ctx, { signal: opts.signal }, deps) : undefined;
  const makemkv = setting === 'auto' && where === 'path' && !nativeIsClean(native) ? await deps.makemkvInfo(ctx.makemkvPath) : undefined;
  const d = decideBackend({ setting, where, native, makemkv });
  if (d.error !== undefined) throw new Error(d.error);
  return { name: d.name, backend: backendByName(d.name, ctx, deps), reason: d.reason, warning: d.warning };
}

export interface BackendAvailability {
  makemkv: MakemkvInfo;
  native: NativeToolsInfo;
  /** A disc in a drive can be ripped: MakeMKV is there and the setting allows it. */
  drives: boolean;
  /**
   * Some folder or image could be ripped, by whichever backend the setting allows, before looking at the source
   * itself. For gates that have no particular source: the Discs page's buttons, health, a grabbed disc release.
   */
  pathSources: boolean;
}

/**
 * Why nothing can be ripped (neither `drives` nor `pathSources`), naming what is actually in the way: a program
 * that is missing, or one the setting rules out although it is installed.
 */
export function noBackendReason(setting: DiscBackendSetting, a: Pick<BackendAvailability, 'makemkv' | 'native'>): string {
  const why: string[] = [];
  if (setting === 'native') why.push('Backend is Native, so MakeMKV is not used');
  else if (!a.makemkv.available) why.push(a.makemkv.error ?? `makemkvcon was not found at "${a.makemkv.path}"`);
  if (setting === 'makemkv') {
    if (a.native.available) why.push('Backend is MakeMKV; set it to Auto to rip decrypted folders and images with FFmpeg');
  } else if (!a.native.available) why.push(`the native reader cannot run${a.native.missing.length ? `: ${a.native.missing.join('; ')}` : ''}`);
  return why.join('; ');
}

/** What can be ripped at all, from the tools alone. Cheap: both probes are cached. */
export async function backendAvailability(setting: DiscBackendSetting, ctx: BackendContext, force = false, deps: BackendDeps = DEPS): Promise<BackendAvailability> {
  const [makemkv, native] = await Promise.all([deps.makemkvInfo(ctx.makemkvPath, force), deps.nativeToolsInfo({ ffmpegPath: ctx.ffmpegPath, ffprobePath: ctx.ffprobePath }, force)]);
  const drives = setting !== 'native' && makemkv.available;
  const pathSources = setting === 'makemkv' ? makemkv.available : setting === 'native' ? native.available : makemkv.available || native.available;
  return { makemkv, native, drives, pathSources };
}
