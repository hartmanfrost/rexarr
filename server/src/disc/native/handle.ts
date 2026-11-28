/**
 * A running rip, the shape the disc manager holds on to.
 *
 * MakeMKV's rip is one process from the first moment. A native rip is not: before FFmpeg starts it re-reads the
 * playlist, and for an image extracts it first, so the process does not exist when the handle is handed back.
 * `deferredHandle` covers that gap - a cancel that arrives before the process exists stops the preparation and
 * means the process is never started.
 */
import type { ChildProcess } from 'node:child_process';

export interface RipHandle {
  /** The process, once there is one. The manager does not use it; it is here for MakeMKV's handle. */
  process?: ChildProcess;
  /** 0 when the title was ripped, null when it was cancelled, anything else a failure. */
  done: Promise<number | null>;
  cancel: () => void;
  /** Why it failed, in words, once `done` has settled with a failure. MakeMKV's handle has none: its messages say. */
  failure?: () => string | undefined;
}

/**
 * A handle for work that starts with something asynchronous. `start` gets a signal that fires on cancel (or on
 * `opts.signal`), and returns the handle of the process it started; a rejection is a failure, reported through
 * `onLog` and `failure()`, and `done` settles with -1.
 */
export function deferredHandle(start: (signal: AbortSignal) => Promise<RipHandle>, opts: { onLog?: (line: string) => void; signal?: AbortSignal } = {}): RipHandle {
  const abort = new AbortController();
  let inner: RipHandle | null = null;
  let reason: string | undefined;
  const cancel = () => {
    if (abort.signal.aborted) return;
    abort.abort();
    inner?.cancel();
  };
  if (opts.signal?.aborted) cancel();
  else opts.signal?.addEventListener('abort', cancel, { once: true });

  const done = (async (): Promise<number | null> => {
    if (abort.signal.aborted) return null;
    try {
      inner = await start(abort.signal);
    } catch (err) {
      if (abort.signal.aborted) return null;
      reason = (err as Error).message;
      opts.onLog?.(reason);
      return -1;
    }
    // cancelled while it was being prepared: the process was started anyway, so stop it now
    if (abort.signal.aborted) inner.cancel();
    const code = await inner.done;
    if (abort.signal.aborted) return null;
    if (code !== 0) reason = inner.failure?.();
    return code;
  })().finally(() => opts.signal?.removeEventListener('abort', cancel));

  return {
    get process() {
      return inner?.process;
    },
    done,
    cancel,
    failure: () => reason,
  };
}
