/**
 * Running the native backend's helper programs (ffprobe, lsdvd, 7z, bsdtar) the same way everywhere: always
 * with a time limit, always stoppable through an AbortSignal, never holding more output than asked for, and
 * with a reason in words when it goes wrong. A disc folder can sit on a share that stops answering, and a
 * reader stuck on it must not hold a scan open for ever.
 *
 * FFmpeg's rip itself is a long-running process with progress and its own watchdog, and lives in rip.ts; it
 * stops its process the same way (killTree).
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toolError } from '../../spawnError.js';

export type ToolFailure = 'spawn' | 'timeout' | 'aborted' | 'overflow';

/** A run that did not get as far as an exit code. A non-zero exit is not this: it is in RunResult.code. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly kind: ToolFailure,
  ) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface RunOptions {
  /** Kill it after this long. Required: every helper has a limit. */
  timeoutMs: number;
  signal?: AbortSignal;
  /** Most stdout kept, in bytes; more fails the run with `overflow`. Default 64 MiB. */
  maxBuffer?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** How long after it was told to stop the run is given up on, gone or not. Default GIVE_UP_MS; tests shorten it. */
  giveUpMs?: number;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * How long after a stop a run is given up on. SIGTERM, SIGKILL five seconds later, and five more for the pipes to
 * close: a process stuck in a read the kernel will not interrupt (a hard-mounted share that went away) is not
 * reaped even by SIGKILL, and a run must still end.
 */
export const GIVE_UP_MS = 10_000;

/**
 * Its own process group, so that a stop reaches what it started as well: a wrapper script around the real program
 * (a configured "ffmpeg" that is a shell script), whose child would otherwise keep reading the source and keep the
 * pipes open after the wrapper is gone. Not on Windows, where a detached process gets a console of its own.
 */
export function spawnGroup(cmd: string, args: string[], opts: SpawnOptions = {}): ChildProcess {
  return spawn(cmd, args, { ...opts, detached: process.platform !== 'win32' });
}

/** A signal to the child's whole process group, or the child alone where there are no groups. Never throws. */
export function signalTree(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    // the group is gone (ESRCH); the child itself may not have been reaped yet
    try {
      child.kill(sig);
    } catch {
      // gone too
    }
  }
}

/**
 * SIGTERM to the group, then SIGKILL five seconds later while `pending()` says the run has not ended (its pipes
 * closed). Sent whether or not the direct child is still there: a wrapper that has exited can leave its program
 * behind in the group. Not sent once the run is over, so that a process group id the system has since handed to
 * something else is never signalled.
 */
export function killTree(child: ChildProcess, pending: () => boolean = () => true): void {
  signalTree(child, 'SIGTERM');
  setTimeout(() => {
    if (pending()) signalTree(child, 'SIGKILL');
  }, 5000).unref();
}

/** One file system call that has not answered in this long is a share that stopped answering. */
export const FS_TIMEOUT_MS = 30_000;

/**
 * A file system call with a time limit and a signal: a hung share must not hold a scan or a rip open. It rejects
 * with the reason; the call itself cannot be taken back, and keeps one of libuv's threads until the share answers.
 */
export function bounded<T>(p: Promise<T>, what: string, signal?: AbortSignal, timeoutMs = FS_TIMEOUT_MS): Promise<T> {
  if (signal?.aborted) {
    p.catch(() => undefined);
    return Promise.reject(new Error('cancelled'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (f: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      f();
    };
    const timer = setTimeout(() => settle(() => reject(new Error(`${what} did not answer within ${Math.round(timeoutMs / 1000)}s (a network share that stopped responding?)`))), timeoutMs);
    const onAbort = () => settle(() => reject(new Error('cancelled')));
    signal?.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => settle(() => resolve(v)),
      (e) => settle(() => reject(e)),
    );
  });
}

/**
 * Run a program to the end and hand back what it printed. Resolves for any exit code - the caller decides what
 * a non-zero exit means for that program - and rejects with a ToolError when it could not be started, ran out
 * of time, was cancelled, or printed more than `maxBuffer`.
 */
export function runTool(cmd: string, args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const name = path.basename(cmd);
    if (opts.signal?.aborted) return reject(new ToolError(`${name} was cancelled`, 'aborted'));
    const child = spawnGroup(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: opts.cwd, env: opts.env });
    const max = opts.maxBuffer ?? 64 * 1024 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let failed: ToolError | null = null;
    let settled = false;
    let giveUp: NodeJS.Timeout | undefined;
    const fail = (e: ToolError) => {
      if (failed || settled) return;
      failed = e;
      killTree(child, () => !settled);
      // 'close' waits for every holder of the pipes; past this, the run is over whether or not they let go
      giveUp = setTimeout(() => {
        finish();
        child.stdout!.destroy();
        child.stderr!.destroy();
        reject(e);
      }, opts.giveUpMs ?? GIVE_UP_MS);
      giveUp.unref();
    };
    const timer = setTimeout(() => fail(new ToolError(`${name} did not finish within ${Math.round(opts.timeoutMs / 1000)}s`, 'timeout')), opts.timeoutMs);
    const onAbort = () => fail(new ToolError(`${name} was cancelled`, 'aborted'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (b: Buffer) => {
      outBytes += b.length;
      if (outBytes > max) return fail(new ToolError(`${name} printed more than ${Math.round(max / 1024 / 1024)} MiB`, 'overflow'));
      out.push(b);
    });
    child.stderr!.on('data', (b: Buffer) => {
      // stderr is for the log; the tail is what says why, so the head is what gets dropped
      errBytes += b.length;
      err.push(b);
      while (errBytes > 1024 * 1024 && err.length > 1) errBytes -= err.shift()!.length;
    });
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      if (giveUp) clearTimeout(giveUp);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (e) => {
      if (settled) return;
      finish();
      reject(failed ?? new ToolError(toolError(e, cmd), 'spawn'));
    });
    child.on('close', (code, sig) => {
      if (settled) return;
      finish();
      if (failed) return reject(failed);
      resolve({ code, signal: sig, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/**
 * The first `maxBytes` a program writes to stdout, then stop it. For reading the head of a file out of an image
 * (`7z x -so`, `bsdtar -xOf`) without unpacking all of it. A program stopped here is not a failure; one that
 * ends on its own with nothing written is, and says what it printed on stderr.
 */
export function readToolBytes(cmd: string, args: string[], opts: { maxBytes: number; timeoutMs: number; signal?: AbortSignal; giveUpMs?: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const name = path.basename(cmd);
    if (opts.signal?.aborted) return reject(new ToolError(`${name} was cancelled`, 'aborted'));
    const child = spawnGroup(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let enough = false;
    let failed: ToolError | null = null;
    let settled = false;
    let giveUp: NodeJS.Timeout | undefined;
    let stderr = '';
    /** Stop it, and settle with what there is (or the failure) once it is gone, or GIVE_UP_MS later regardless. */
    const stopIt = () => {
      killTree(child, () => !settled);
      giveUp ??= setTimeout(() => {
        finish();
        child.stdout!.destroy();
        child.stderr!.destroy();
        if (failed) reject(failed);
        else resolve(Buffer.concat(chunks));
      }, opts.giveUpMs ?? GIVE_UP_MS);
      giveUp.unref();
    };
    const fail = (e: ToolError) => {
      if (failed || enough || settled) return;
      failed = e;
      stopIt();
    };
    const timer = setTimeout(() => fail(new ToolError(`${name} did not deliver ${opts.maxBytes} bytes within ${Math.round(opts.timeoutMs / 1000)}s`, 'timeout')), opts.timeoutMs);
    const onAbort = () => fail(new ToolError(`${name} was cancelled`, 'aborted'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout!.on('data', (b: Buffer) => {
      if (enough) return;
      const room = opts.maxBytes - bytes;
      chunks.push(room < b.length ? b.subarray(0, room) : b);
      bytes += Math.min(room, b.length);
      if (bytes >= opts.maxBytes) {
        enough = true;
        stopIt();
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (s: string) => {
      stderr = (stderr + s).slice(-4000);
    });
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      if (giveUp) clearTimeout(giveUp);
      opts.signal?.removeEventListener('abort', onAbort);
    };
    child.on('error', (e) => {
      if (settled) return;
      finish();
      reject(failed ?? new ToolError(toolError(e, cmd), 'spawn'));
    });
    child.on('close', (code) => {
      if (settled) return;
      finish();
      if (failed) return reject(failed);
      if (!bytes && code !== 0) return reject(new ToolError(`${name} exited with code ${code}${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`, 'spawn'));
      resolve(Buffer.concat(chunks));
    });
  });
}

/** The work folders a scan or a rip makes (withTempDir prefixes), which a crash leaves behind. */
const SWEPT = /^rexarr-(rip|bd-scan|bd-playlist)-[A-Za-z0-9]{6}$/;
/** A left-behind folder is removed once it is this old, and older than this server: no rip runs that long. */
const STALE_MS = 6 * 3600_000;
let swept = false;

/**
 * Remove the work folders an earlier run of the server left in the temp directory when it was killed mid-scan or
 * mid-rip (the cleanup in withTempDir never ran). Only folders named as this file names them, older than this
 * process and than six hours, so a second server sharing the temp directory keeps the folders of a rip it is
 * still running. Removing one removes its link to a disc, never what the link points to. Never rejects.
 */
export async function sweepStaleTempDirs(now = Date.now(), startedAt = now - process.uptime() * 1000): Promise<string[]> {
  const removed: string[] = [];
  const root = os.tmpdir();
  const names = await fs.promises.readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!SWEPT.test(name)) continue;
    const dir = path.join(root, name);
    const st = await fs.promises.lstat(dir).catch(() => null);
    if (!st?.isDirectory() || st.mtimeMs >= startedAt || now - st.mtimeMs < STALE_MS) continue;
    await fs.promises.rm(dir, { recursive: true, force: true }).then(
      () => removed.push(dir),
      () => undefined,
    );
  }
  return removed;
}

/**
 * A private folder under the system temp directory for the length of `fn`, removed afterwards whatever happens.
 * Never inside the source: a source may be a download that is still seeding, and is read-only by contract. The
 * first call also sweeps what a killed earlier run left (sweepStaleTempDirs).
 */
export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  if (!swept) {
    swept = true;
    void sweepStaleTempDirs();
  }
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `rexarr-${prefix.replace(/[^a-z0-9-]/gi, '')}-`));
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
