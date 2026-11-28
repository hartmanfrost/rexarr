/**
 * Which sources the native backend can be asked about, and what kind of disc each one is.
 *
 * Rexarr names a source the way makemkvcon does: `iso:/path/X.iso` for an image (.iso or .img), `file:/path/X`
 * for a folder holding BDMV/ or VIDEO_TS/, `disc:N` / `dev:/dev/sr0` for a drive. Only the first two are paths
 * the native backend can read; a drive holds an encrypted disc, which it never decrypts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NativeSource, NativeToolsInfo } from './types.js';
import { bounded } from './exec.js';
import { isoDiscKind } from './isoRead.js';

/** An image or a folder, from a source string; null for a drive or anything else. */
export function parseSourceString(source: string): { container: 'folder' | 'iso'; path: string } | null {
  const m = /^(iso|file):(.+)$/i.exec((source ?? '').trim());
  if (!m) return null;
  const p = m[2].trim();
  if (!p) return null;
  return { container: m[1].toLowerCase() === 'iso' ? 'iso' : 'folder', path: p.length > 1 ? p.replace(/[\\/]+$/, '') : p };
}

/** True for a source the native backend could be asked to read (an image or a disc folder). */
export function isPathSource(source: string): boolean {
  return parseSourceString(source) !== null;
}

/** "Not there", as opposed to "there, but it cannot be read". */
const absent = (err: unknown) => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException)?.code ?? '');

/**
 * Why a path in the source cannot be read, in words: a folder the server's user may not read is not a folder that
 * is missing, and saying "not a disc" for it sends the user looking in the wrong place.
 */
export function unreadable(p: string, err: unknown): Error {
  const e = err as NodeJS.ErrnoException;
  if (e?.code === 'EACCES' || e?.code === 'EPERM') {
    const uid = typeof process.getuid === 'function' ? `; Rexarr runs as uid ${process.getuid()}` : '';
    return new Error(`Cannot read ${p}: permission denied (${e.code}${uid})`);
  }
  if (e?.code) return new Error(`Cannot read ${p}: ${e.code} (${e.message.replace(/^[A-Z]+:\s*/, '')})`);
  return new Error(`Cannot read ${p}: ${(err as Error)?.message ?? String(err)}`);
}

/**
 * A child of `dir` by name, whatever its case: "BDMV" finds "bdmv" too, which a disc copied from a filesystem
 * that folds case can end up as. The real path, or null when there is none. Rejects - rather than saying there is
 * none - when the folder cannot be read (permission, a stale or hung share), with the reason. Every call is
 * bounded (exec.ts): the source can be on a share that stopped answering.
 */
export async function childPath(dir: string, name: string, signal?: AbortSignal): Promise<string | null> {
  const exact = path.join(dir, name);
  try {
    await bounded(fs.promises.stat(exact), `Reading ${exact}`, signal);
    return exact;
  } catch (err) {
    if (signal?.aborted) throw err;
    if (!absent(err)) throw unreadable(exact, err);
  }
  let names: string[];
  try {
    names = await bounded(fs.promises.readdir(dir), `Listing ${dir}`, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (absent(err)) return null;
    throw unreadable(dir, err);
  }
  const hit = names.find((e) => e.toLowerCase() === name.toLowerCase());
  return hit ? path.join(dir, hit) : null;
}

/** What a disc folder holds. A folder with both is read as the Blu-ray: VIDEO_TS beside BDMV is a compatibility copy. */
export async function folderDiscKind(root: string, signal?: AbortSignal): Promise<'bluray' | 'dvd' | null> {
  const bdmv = await childPath(root, 'BDMV', signal);
  if (bdmv && ((await childPath(bdmv, 'PLAYLIST', signal)) || (await childPath(bdmv, 'index.bdmv', signal)))) return 'bluray';
  const videoTs = await childPath(root, 'VIDEO_TS', signal);
  if (videoTs && ((await childPath(videoTs, 'VIDEO_TS.IFO', signal)) || (await childPath(videoTs, 'VIDEO_TS.BUP', signal)))) return 'dvd';
  return null;
}

/**
 * The source as the native backend reads it, or an error that says why it cannot be. A folder is classified by
 * looking at it; an image by listing it (isoRead.ts), which needs 7z or bsdtar.
 */
export async function resolveNativeSource(source: string, opts: { tools: NativeToolsInfo; signal?: AbortSignal }): Promise<NativeSource> {
  const parsed = parseSourceString(source);
  if (!parsed) throw new Error(`${source || 'This source'} is a drive, not a folder or an image; the native reader only reads folders and images`);
  let st: fs.Stats;
  try {
    st = await bounded(fs.promises.stat(parsed.path), `Reading ${parsed.path}`, opts.signal);
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    if (absent(err)) throw new Error(`${parsed.path} does not exist (an unmounted share, or a moved download?)`);
    throw unreadable(parsed.path, err);
  }
  if (parsed.container === 'folder') {
    if (!st.isDirectory()) throw new Error(`${parsed.path} is not a folder`);
    // a linked BDMV or VIDEO_TS folder itself: its parent is the disc
    const base = path.basename(parsed.path).toUpperCase();
    const root = base === 'BDMV' || base === 'VIDEO_TS' ? path.dirname(parsed.path) : parsed.path;
    const kind = await folderDiscKind(root, opts.signal);
    if (!kind) throw new Error(`${root} holds neither a Blu-ray (BDMV/PLAYLIST) nor a DVD (VIDEO_TS/VIDEO_TS.IFO)`);
    return { kind, container: 'folder', path: root, source };
  }
  if (!st.isFile()) throw new Error(`${parsed.path} is not a file`);
  const kind = await isoDiscKind(parsed.path, opts.tools, opts.signal);
  if (!kind) throw new Error(`${path.basename(parsed.path)} holds neither BDMV/ nor VIDEO_TS/ - not a Blu-ray or DVD image`);
  return { kind, container: 'iso', path: parsed.path, source };
}
