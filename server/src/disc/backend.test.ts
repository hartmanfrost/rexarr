import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiscTitle, MakemkvInfo, NativeToolsInfo } from '../../../shared/types.js';
import { aacsImage, backendAvailability, backendByName, decideBackend, nativeFallback, nativeIsClean, nativeRefusal, NativeCannotRip, noBackendReason, pickBackend, toolsCanRead, type BackendContext, type BackendDeps, type BackendFacts } from './backend.js';
import { deferredHandle, type RipHandle } from './native/handle.js';
import type { EncryptionVerdict, NativeSource } from './native/types.js';

const ctx: BackendContext = { makemkvPath: 'makemkvcon', ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', stallTimeoutMs: 600_000 };

const tools = (over: Partial<NativeToolsInfo> = {}): NativeToolsInfo => ({
  available: true,
  ffmpeg: { available: true, path: 'ffmpeg', version: '7.1', major: 7, bluray: true, dvdvideo: true, flac: true },
  ffprobe: { available: true, path: 'ffprobe' },
  lsdvd: { available: false, path: 'lsdvd' },
  iso: { available: true, path: '7z', tool: '7z' },
  canReadBlurayFolder: true,
  canReadBlurayIso: true,
  canReadDvdFolder: true,
  canReadDvdIso: true,
  missing: [],
  checkedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const bdFolder: NativeSource = { kind: 'bluray', container: 'folder', path: '/discs/MOVIE', source: 'file:/discs/MOVIE' };
const dvdIso: NativeSource = { kind: 'dvd', container: 'iso', path: '/discs/SHOW.iso', source: 'iso:/discs/SHOW.iso' };
const clear: EncryptionVerdict = { state: 'clear', markers: [], detail: '0 of 64 aligned units scrambled' };
const aacs: EncryptionVerdict = { state: 'encrypted', scheme: 'aacs', markers: ['AACS'], detail: '64 of 64 aligned units scrambled' };
const unsure: EncryptionVerdict = { state: 'unknown', markers: ['AACS'], detail: 'no clip could be sampled' };
const mkOk = { available: true };
const mkMissing = { available: false, error: 'makemkvcon was not found at "makemkvcon"' };

const facts = (f: Partial<BackendFacts>): BackendFacts => ({ setting: 'auto', where: 'path', native: { src: bdFolder, canRead: true, missing: [], encryption: clear }, ...f });

test('makemkv is upstream: chosen for anything, without asking the native reader', () => {
  for (const where of ['drive', 'agent', 'path'] as const) assert.equal(decideBackend({ setting: 'makemkv', where }).name, 'makemkv');
});

test('drives and agents go to MakeMKV on auto, and are refused on native', () => {
  assert.equal(decideBackend({ setting: 'auto', where: 'drive' }).name, 'makemkv');
  assert.equal(decideBackend({ setting: 'auto', where: 'agent' }).name, 'makemkv');
  assert.match(decideBackend({ setting: 'native', where: 'drive' }).error ?? '', /only decrypted folders and images/);
  assert.match(decideBackend({ setting: 'native', where: 'agent' }).error ?? '', /agent/);
});

test('a clean decrypted folder goes to the native reader on auto and on native', () => {
  assert.equal(decideBackend(facts({})).name, 'native');
  assert.equal(decideBackend(facts({ setting: 'native' })).name, 'native');
});

test('an encrypted source: MakeMKV on auto, a refusal that says why on native', () => {
  const enc = { src: bdFolder, canRead: true, missing: [], encryption: aacs };
  assert.equal(decideBackend(facts({ native: enc, makemkv: mkOk })).name, 'makemkv');
  assert.match(decideBackend(facts({ native: enc, setting: 'native' })).error ?? '', /AACS-encrypted.*never decrypts/);
  // with MakeMKV missing it is still the encryption that is the news, not the missing program
  const both = decideBackend(facts({ native: enc, makemkv: mkMissing })).error ?? '';
  assert.match(both, /AACS-encrypted/);
  assert.match(both, /MakeMKV, which can decrypt it, was not found/);
});

test('missing tools: MakeMKV on auto when it is there, otherwise an error naming both', () => {
  const cannot = { src: dvdIso, canRead: false, missing: ['FFmpeg has no dvdvideo demuxer'] };
  assert.equal(decideBackend(facts({ native: cannot, makemkv: mkOk })).name, 'makemkv');
  assert.match(decideBackend(facts({ native: cannot, makemkv: mkMissing })).error ?? '', /dvdvideo.*MakeMKV, which could read it, was not found/s);
  assert.match(decideBackend(facts({ native: cannot, setting: 'native' })).error ?? '', /DVD image on this machine: FFmpeg has no dvdvideo/);
});

test('a source the native reader cannot make out falls back the same way', () => {
  const lost = { canRead: false, missing: [], error: 'holds neither BDMV/ nor VIDEO_TS/' };
  assert.equal(decideBackend(facts({ native: lost, makemkv: mkOk })).name, 'makemkv');
  assert.match(decideBackend(facts({ native: lost, setting: 'native' })).error ?? '', /neither BDMV/);
});

test('encryption in doubt with AACS markers: MakeMKV when it can, otherwise native with a warning', () => {
  const doubt = { src: bdFolder, canRead: true, missing: [], encryption: unsure };
  assert.equal(nativeIsClean(doubt), false);
  assert.equal(decideBackend(facts({ native: doubt, makemkv: mkOk })).name, 'makemkv');
  const d = decideBackend(facts({ native: doubt, makemkv: mkMissing }));
  assert.equal(d.name, 'native');
  assert.match(d.warning ?? '', /noise/);
  assert.equal(decideBackend(facts({ native: doubt, setting: 'native', makemkv: mkOk })).name, 'native', 'native was asked for');
  // no markers and nothing sampled: nothing points at encryption, so it is not held against the source
  assert.equal(nativeIsClean({ ...doubt, encryption: { ...unsure, markers: [] } }), true);
});

test('which tool flag a source needs', () => {
  const t = tools({ canReadBlurayIso: false, canReadDvdFolder: false });
  assert.equal(toolsCanRead(t, { kind: 'bluray', container: 'folder' }), true);
  assert.equal(toolsCanRead(t, { kind: 'bluray', container: 'iso' }), false);
  assert.equal(toolsCanRead(t, { kind: 'dvd', container: 'folder' }), false);
  assert.equal(toolsCanRead(t, { kind: 'dvd', container: 'iso' }), true);
  assert.equal(nativeRefusal({ src: bdFolder, canRead: true, missing: [], encryption: clear }), null);
});

/** Deps that record what was asked, for the gathering half of the choice. */
function fakeDeps(o: { src?: NativeSource | Error; verdict?: EncryptionVerdict; tools?: NativeToolsInfo; makemkv?: MakemkvInfo; titles?: DiscTitle[] } = {}) {
  const asked: string[] = [];
  const deps: BackendDeps = {
    makemkvInfo: async (p) => (asked.push('makemkv'), o.makemkv ?? { available: true, path: p, version: '1.18.1' }),
    nativeToolsInfo: async () => (asked.push('tools'), o.tools ?? tools()),
    resolveNativeSource: async () => {
      asked.push('resolve');
      if (o.src instanceof Error) throw o.src;
      return o.src ?? bdFolder;
    },
    detectEncryption: async () => (asked.push('encryption'), o.verdict ?? clear),
    scanBluray: async () => ({ type: 'bluray', name: 'MOVIE', volumeName: '', titles: o.titles ?? [], messages: ['scanned'] }),
    scanDvd: async () => ({ type: 'dvd', name: 'SHOW', volumeName: 'SHOW', titles: [], messages: [] }),
    ripTitleNative: () => ({ done: Promise.resolve(0), cancel: () => {} }),
  };
  return { deps, asked };
}

test('pickBackend asks only what the decision needs', async () => {
  let f = fakeDeps();
  assert.equal((await pickBackend('makemkv', 'file:/discs/A', ctx, {}, f.deps)).name, 'makemkv');
  assert.deepEqual(f.asked, []);

  f = fakeDeps();
  assert.equal((await pickBackend('auto', 'dev:/dev/sr0', ctx, {}, f.deps)).name, 'makemkv');
  assert.deepEqual(f.asked, [], 'a drive is not inspected');

  f = fakeDeps();
  const choice = await pickBackend('auto', 'file:/discs/B', ctx, {}, f.deps);
  assert.equal(choice.name, 'native');
  assert.equal(choice.backend.name, 'native');
  assert.deepEqual(f.asked, ['tools', 'resolve', 'encryption'], 'MakeMKV is not asked when the native reader can take it');

  f = fakeDeps({ verdict: aacs });
  assert.equal((await pickBackend('auto', 'file:/discs/C', ctx, {}, f.deps)).name, 'makemkv');
  assert.ok(f.asked.includes('makemkv'));

  f = fakeDeps({ src: new Error('holds neither BDMV/ nor VIDEO_TS/'), makemkv: { available: false, path: 'makemkvcon', error: 'not found' } });
  await assert.rejects(pickBackend('auto', 'file:/discs/D', ctx, {}, f.deps), /neither BDMV.*MakeMKV, which could read it, was not found/s);

  f = fakeDeps();
  assert.equal((await pickBackend('auto', 'file:/discs/E', ctx, { onAgent: true }, f.deps)).name, 'makemkv');
  assert.deepEqual(f.asked, [], 'an agent disc is not inspected here');
});

test('the native backend refuses an encrypted source at scan time and labels what it read', async () => {
  const enc = fakeDeps({ verdict: aacs });
  await assert.rejects(backendByName('native', ctx, enc.deps).readDisc('file:/discs/F', 600), /AACS-encrypted/);
  const ok = fakeDeps();
  const info = await backendByName('native', ctx, ok.deps).readDisc('file:/discs/G', 600);
  assert.equal(info.type, 'bluray');
  assert.match(info.messages[0], /^Native reader: Blu-ray folder/);
  assert.equal(info.messages.at(-1), 'scanned');
});

test('a Blu-ray image that keeps AACS/ cannot be ripped natively, even decrypted: MakeMKV on auto, refused on native', () => {
  const bdIso: NativeSource = { kind: 'bluray', container: 'iso', path: '/discs/MOVIE.iso', source: 'iso:/discs/MOVIE.iso' };
  const kept: EncryptionVerdict = { state: 'clear', markers: ['AACS'], detail: 'AACS/ present; 0 of 64 aligned units scrambled' };
  const seen = { src: bdIso, canRead: true, missing: [], encryption: kept };
  assert.equal(aacsImage(seen), true);
  assert.equal(aacsImage({ src: bdFolder, encryption: kept }), false, 'a folder is read around AACS/');
  assert.equal(aacsImage({ src: dvdIso, encryption: kept }), false);
  assert.equal(nativeIsClean(seen), false);
  assert.match(nativeRefusal(seen) ?? '', /AACS\/ folder/);
  assert.equal(decideBackend(facts({ native: seen, makemkv: mkOk })).name, 'makemkv');
  assert.match(decideBackend(facts({ native: seen, makemkv: mkMissing })).error ?? '', /AACS\/ folder.*MakeMKV, which could read it, was not found/s);
  assert.match(decideBackend(facts({ native: seen, setting: 'native' })).error ?? '', /cannot rip this Blu-ray image/);
  // an image without the folder is fine
  assert.equal(decideBackend(facts({ native: { ...seen, encryption: clear } })).name, 'native');
});

test('a Blu-ray image whose playlists all run under three minutes fails the scan, and Auto moves it to MakeMKV', async () => {
  const bdIso: NativeSource = { kind: 'bluray', container: 'iso', path: '/discs/SHORTS.iso', source: 'iso:/discs/SHORTS.iso' };
  const short = (id: number, durationSeconds: number) => ({ id, name: `Playlist ${id}`, durationSeconds, sizeBytes: 1, chapters: 1, fileName: `title_t0${id}.mkv`, audio: [], subtitles: [] }) as DiscTitle;
  const f = fakeDeps({ src: bdIso, titles: [short(0, 90), short(1, 179)] });
  const err = await backendByName('native', ctx, f.deps).readDisc('iso:/discs/SHORTS.iso', 30).then(() => null, (e: Error) => e);
  assert.ok(err instanceof NativeCannotRip);
  assert.match(err.message, /at least 3 minutes, and the longest here runs 179s/);
  assert.equal(err.info?.titles.length, 2, 'it still says what it found, for the empty-scan note');
  assert.equal((await nativeFallback(err, 'auto', ctx, f.deps))?.name, 'makemkv');
  assert.equal(await nativeFallback(err, 'native', ctx, f.deps), null, 'Native means native');
  assert.equal(await nativeFallback(err, 'auto', ctx, fakeDeps({ makemkv: { available: false, path: 'makemkvcon' } }).deps), null, 'no MakeMKV, the reason stands');
  assert.equal(await nativeFallback(new Error('anything else'), 'auto', ctx, f.deps), null);
  // one playlist of three minutes is enough, and a folder is read clip by clip
  assert.equal((await backendByName('native', ctx, fakeDeps({ src: bdIso, titles: [short(0, 90), short(1, 180)] }).deps).readDisc('iso:/discs/SHORTS2.iso', 30)).titles.length, 2);
  assert.equal((await backendByName('native', ctx, fakeDeps({ titles: [short(0, 90)] }).deps).readDisc('file:/discs/SHORTS3', 30)).titles.length, 1);
});

test('a rip from before there was a choice is MakeMKV', () => {
  assert.equal(backendByName(undefined, ctx).name, 'makemkv');
  assert.equal(backendByName('makemkv', ctx).name, 'makemkv');
});

test('availability follows the setting', async () => {
  const none = fakeDeps({ makemkv: { available: false, path: 'makemkvcon' }, tools: tools({ available: true }) });
  const a = await backendAvailability('auto', ctx, false, none.deps);
  assert.equal(a.drives, false);
  assert.equal(a.pathSources, true);
  assert.equal((await backendAvailability('makemkv', ctx, false, none.deps)).pathSources, false);
  const both = fakeDeps();
  assert.equal((await backendAvailability('native', ctx, false, both.deps)).drives, false, 'native never rips a drive');
});

test('when nothing can be ripped, the reason names what is in the way, not just a missing MakeMKV', () => {
  const mk = { available: true, path: 'makemkvcon', version: '1.18.1' };
  const noMk = { available: false, path: 'makemkvcon', error: 'makemkvcon was not found at "makemkvcon"' };
  const noNative = tools({ available: false, missing: ['FFmpeg was built without libbluray'] });
  // Native with MakeMKV installed: it is the setting, not a missing program
  const n = noBackendReason('native', { makemkv: mk, native: noNative });
  assert.match(n, /Backend is Native, so MakeMKV is not used; the native reader cannot run: FFmpeg was built without libbluray/);
  assert.doesNotMatch(n, /not found/);
  // MakeMKV without MakeMKV, while FFmpeg could do it: say so
  assert.match(noBackendReason('makemkv', { makemkv: noMk, native: tools() }), /not found.*set it to Auto/s);
  // Auto with neither
  assert.match(noBackendReason('auto', { makemkv: noMk, native: noNative }), /not found.*native reader cannot run: FFmpeg was built without libbluray/s);
});

// ---- the deferred handle ----

const settle = () => new Promise((r) => setTimeout(r, 5));

test('a cancel before the process exists means it never starts', async () => {
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = deferredHandle(async (signal) => {
    await gate;
    if (signal.aborted) throw new Error('stopped');
    started = true;
    return { done: Promise.resolve(0), cancel: () => {} };
  });
  h.cancel();
  release();
  assert.equal(await h.done, null);
  assert.equal(started, false);
});

test('a failure before the process exists is reported, and done is -1', async () => {
  const lines: string[] = [];
  const h = deferredHandle(async () => {
    throw new Error('playlist 00800.mpls is not on the disc');
  }, { onLog: (l) => lines.push(l) });
  assert.equal(await h.done, -1);
  assert.equal(h.failure?.(), 'playlist 00800.mpls is not on the disc');
  assert.deepEqual(lines, ['playlist 00800.mpls is not on the disc']);
});

test('the inner handle carries the result, and its failure', async () => {
  const inner: RipHandle = { done: Promise.resolve(3), cancel: () => {}, failure: () => 'FFmpeg stopped making progress' };
  const h = deferredHandle(async () => inner);
  assert.equal(await h.done, 3);
  assert.equal(h.failure?.(), 'FFmpeg stopped making progress');
});

test('cancel after start reaches the process, and an outside signal cancels too', async () => {
  let cancelled = 0;
  let finish!: (c: number) => void;
  const inner: RipHandle = { done: new Promise<number>((r) => (finish = r)), cancel: () => (cancelled++, finish(143)) };
  const ac = new AbortController();
  const h = deferredHandle(async () => inner, { signal: ac.signal });
  await settle();
  ac.abort();
  assert.equal(await h.done, null);
  assert.equal(cancelled, 1);
});
