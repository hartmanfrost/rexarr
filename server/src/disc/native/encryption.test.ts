import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NativeSource, NativeToolsInfo } from './types.js';
import { bdVerdict, detectEncryption, dvdVerdict, inspectBdUnits, inspectDvdSectors, largestTitleSet } from './encryption.js';
import { nativeToolsInfo, sevenZipReadsBluray } from './tools.js';
import { ToolError } from './exec.js';

const UNIT = 6144;
const SECTOR = 2048;

/** A pseudo-random filler, so "scrambled" bytes look like ciphertext and not like a pattern. */
function noise(len: number, seed: number): Buffer {
  const b = Buffer.alloc(len);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < len; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
}

/**
 * One 6144-byte aligned unit of 32 source packets. `scrambled` replaces everything after the first 16 bytes
 * with noise, as AACS does; `cpi` sets the copy_permission_indicator; `broken` packets lose their sync byte.
 */
function bdUnit(opts: { cpi?: number; scrambled?: boolean; broken?: number; seed?: number } = {}): Buffer {
  const u = Buffer.alloc(UNIT);
  for (let k = 0; k < 32; k++) {
    const p = k * 192;
    u.writeUInt32BE(k * 1000, p);
    u[p + 4] = 0x47;
    u[p + 5] = 0x10;
    u[p + 6] = 0x11;
    u[p + 7] = 0x10 | (k & 0x0f);
  }
  if (opts.scrambled) noise(UNIT - 16, opts.seed ?? 7).copy(u, 16);
  for (let k = 1; k <= (opts.broken ?? 0); k++) u[k * 192 + 4] = 0x00;
  if (opts.cpi) u[0] = (u[0] & 0x3f) | (opts.cpi << 6);
  return u;
}

test('aligned units: clear, AACS-scrambled, flagged, damaged and not transport stream at all', () => {
  const buf = Buffer.concat([
    bdUnit(),
    bdUnit(),
    bdUnit(),
    bdUnit({ cpi: 3, scrambled: true, seed: 1 }),
    bdUnit({ cpi: 1, scrambled: true, seed: 2 }),
    // payload scrambled but the indicator cleared: still no sync after the first packet
    bdUnit({ scrambled: true, seed: 3 }),
    // decrypted content whose indicator was left set: libbluray refuses it without a decryption library
    bdUnit({ cpi: 2 }),
    // a clear unit with a few damaged packets: neither
    bdUnit({ broken: 4 }),
    noise(UNIT, 9).fill(0, 0, 8),
    // a partial unit at the end is not looked at
    bdUnit().subarray(0, 3000),
  ]);
  assert.deepEqual(inspectBdUnits(buf), { units: 9, clear: 3, scrambled: 4 });
  assert.deepEqual(inspectBdUnits(Buffer.alloc(0)), { units: 0, clear: 0, scrambled: 0 });
});

/** One 2048-byte MPEG-2 program stream pack carrying a PES packet of `sid`, with PES flags `flags`. */
function pack(sid: number, opts: { scrambling?: number; stuffing?: number; mpeg1?: boolean; byte14?: number } = {}): Buffer {
  const s = Buffer.alloc(SECTOR);
  s.writeUInt32BE(0x000001ba, 0);
  s[4] = opts.mpeg1 ? 0x21 : 0x44;
  const stuffing = opts.stuffing ?? 0;
  s[13] = 0xf8 | stuffing;
  const pes = 14 + stuffing;
  s.writeUInt32BE(0x00000100 | sid, pes);
  s.writeUInt16BE(SECTOR - pes - 6, pes + 4);
  s[pes + 6] = 0x80 | ((opts.scrambling ?? 0) << 4);
  s[pes + 7] = 0x80;
  s[pes + 8] = 5;
  if (opts.scrambling) noise(SECTOR - 0x80, sid).copy(s, 0x80);
  if (opts.byte14 !== undefined) s[0x14] = opts.byte14;
  return s;
}

test('program stream sectors: only audio and video PES packs are judged', () => {
  const buf = Buffer.concat([
    pack(0xe0),
    pack(0xbd),
    pack(0xc0),
    pack(0xe0, { scrambling: 1 }),
    pack(0xbd, { scrambling: 2 }),
    pack(0xc1, { scrambling: 3 }),
    // a stuffed pack header moves the PES header; the flags are read where it really is
    pack(0xe0, { scrambling: 1, stuffing: 3 }),
    pack(0xe0, { stuffing: 2, byte14: 0x30 }),
    // the navigation, system header and padding packets carry no PES flags at 0x14
    pack(0xbf, { byte14: 0x30 }),
    pack(0xbb, { byte14: 0x30 }),
    pack(0xbe, { byte14: 0x30 }),
    // an MPEG-1 pack is a pack, but not one this judges
    pack(0xe0, { mpeg1: true, byte14: 0x30 }),
    // not a pack
    noise(SECTOR, 5),
  ]);
  assert.deepEqual(inspectDvdSectors(buf), { sectors: 13, packs: 12, scrambled: 4 });
});

test('verdicts: too little is unknown, a real share of scrambled units is encrypted, a stray one is not', () => {
  assert.equal(bdVerdict({ clear: 2, scrambled: 1 }, [], '00000.m2ts').state, 'unknown');
  const enc = bdVerdict({ clear: 0, scrambled: 128 }, ['AACS'], '00000.m2ts');
  assert.deepEqual(enc, { state: 'encrypted', scheme: 'aacs', markers: ['AACS'], detail: 'AACS/ present; 128 of 128 aligned units scrambled in 00000.m2ts' });
  assert.equal(bdVerdict({ clear: 90, scrambled: 10 }, [], 'x').state, 'encrypted');
  assert.equal(bdVerdict({ clear: 99, scrambled: 1 }, [], 'x').state, 'clear');
  assert.equal(bdVerdict({ clear: 200, scrambled: 0 }, [], 'x').detail, '0 of 200 aligned units scrambled in x');
  assert.match(bdVerdict({ clear: 200, scrambled: 0 }, ['AACS', 'BDSVM'], 'x').detail, /^AACS\/, BDSVM\/ present; .*BD\+ .*cannot be checked/);
  assert.equal(dvdVerdict({ packs: 7, scrambled: 7 }, [], 'VTS_01').state, 'unknown');
  assert.deepEqual(dvdVerdict({ packs: 512, scrambled: 500 }, [], 'VTS_01'), { state: 'encrypted', scheme: 'css', markers: [], detail: '500 of 512 sampled sectors CSS-scrambled in VTS_01' });
  assert.equal(dvdVerdict({ packs: 512, scrambled: 1 }, [], 'VTS_01').state, 'clear');
  assert.equal(dvdVerdict({ packs: 512, scrambled: 0 }, [], 'VTS_01').state, 'clear');
});

test('the title set sampled is the one with the most VOB data, never the menu VOB', () => {
  const set = largestTitleSet([
    { name: 'VIDEO_TS.VOB', size: 50e6, at: 0 },
    { name: 'VTS_01_0.VOB', size: 4e6, at: 0 },
    { name: 'VTS_01_1.VOB', size: 9e6, at: 0 },
    { name: 'VTS_02_2.VOB', size: 6e6, at: 0 },
    { name: 'VTS_02_1.VOB', size: 6e6, at: 0 },
    { name: 'VTS_03_1.vob', size: 1e6, at: 0 },
  ]);
  assert.equal(set?.vts, '02');
  assert.deepEqual(set?.parts.map((p) => p.name), ['VTS_02_1.VOB', 'VTS_02_2.VOB']);
  assert.equal(largestTitleSet([{ name: 'VIDEO_TS.VOB', size: 1e6, at: 0 }]), null);
});

// ---- whole sources, built in a temporary folder ----------------------------------------------------------

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

function tree(files: Record<string, Buffer | string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-encryption-test-'));
  made.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(rel.endsWith('/') ? full : path.dirname(full), { recursive: true });
    if (!rel.endsWith('/')) fs.writeFileSync(full, body);
  }
  return root;
}

const clip = (n: number, opts: Parameters<typeof bdUnit>[0] = {}) => Buffer.concat(Array.from({ length: n }, (_, i) => bdUnit({ ...opts, seed: i + 1 })));
const vob = (n: number, scrambling = 0) => Buffer.concat(Array.from({ length: n }, (_, i) => (i % 20 === 0 ? pack(0xbf) : pack(i % 3 ? 0xe0 : 0xbd, { scrambling }))));
const NONE = { iso: { available: false, path: '7zz' } } as NativeToolsInfo;
const folder = (kind: NativeSource['kind'], p: string): NativeSource => ({ kind, container: 'folder', path: p, source: `file:${p}` });

test('a decrypted Blu-ray folder that kept AACS/ is clear, a scrambled one encrypted', async () => {
  const clear = tree({ 'AACS/Unit_Key_RO.inf': 'x', 'BDMV/STREAM/00000.m2ts': clip(200), 'BDMV/STREAM/00001.m2ts': clip(40), 'BDMV/PLAYLIST/00800.mpls': '' });
  const v = await detectEncryption(folder('bluray', clear), { tools: NONE });
  assert.equal(v.state, 'clear');
  assert.deepEqual(v.markers, ['AACS']);
  assert.match(v.detail, /^AACS\/ present; 0 of \d+ aligned units scrambled in 00000\.m2ts, 00001\.m2ts$/);
  const scrambled = tree({ 'AACS/MKB_RO.inf': 'x', 'BDSVM/00000.svm': 'x', 'BDMV/STREAM/00000.m2ts': clip(200, { cpi: 3, scrambled: true }) });
  const e = await detectEncryption(folder('bluray', scrambled), { tools: NONE });
  assert.equal(e.state, 'encrypted');
  assert.equal(e.scheme, 'aacs');
  assert.deepEqual(e.markers, ['AACS', 'BDSVM']);
  const noStream = await detectEncryption(folder('bluray', tree({ 'AACS/x': 'x', 'BDMV/PLAYLIST/00800.mpls': '' })), { tools: NONE });
  assert.deepEqual([noStream.state, noStream.markers], ['unknown', ['AACS']]);
});

test('a DVD folder is judged by its biggest title set, not by the menu', async () => {
  const clear = tree({ 'VIDEO_TS/VIDEO_TS.IFO': '', 'VIDEO_TS/VIDEO_TS.VOB': vob(200, 1), 'VIDEO_TS/VTS_01_1.VOB': vob(600), 'VIDEO_TS/VTS_01_2.VOB': vob(300), 'VIDEO_TS/VTS_02_1.VOB': vob(50, 1) });
  const v = await detectEncryption(folder('dvd', clear), { tools: NONE });
  assert.deepEqual([v.state, v.scheme], ['clear', undefined]);
  assert.match(v.detail, /^0 of \d+ sampled sectors CSS-scrambled in VTS_01$/);
  const css = tree({ 'VIDEO_TS/VIDEO_TS.IFO': '', 'VIDEO_TS/VTS_01_1.VOB': vob(800, 1) });
  const e = await detectEncryption(folder('dvd', css), { tools: NONE });
  assert.deepEqual([e.state, e.scheme], ['encrypted', 'css']);
  const empty = await detectEncryption(folder('dvd', tree({ 'VIDEO_TS/VIDEO_TS.IFO': '' })), { tools: NONE });
  assert.equal(empty.state, 'unknown');
});

const posix = process.platform !== 'win32';

test('the time limit gives an unknown verdict, and a cancel rejects', { skip: !posix && 'needs a shell script' }, async () => {
  // an image tool that never answers, as one stuck on a share would
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-encryption-hang-'));
  made.push(dir);
  const hang = path.join(dir, 'hang.sh');
  fs.writeFileSync(hang, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const tools = { iso: { available: true, path: hang, version: '26.06', tool: '7z' } } as NativeToolsInfo;
  const iso: NativeSource = { kind: 'bluray', container: 'iso', path: path.join(dir, 'disc.iso'), source: '' };
  // an ISO 9660 primary volume descriptor, so the image is handed to the tool at all (isoRead looksLikeImage)
  const image = Buffer.alloc(20 * 2048);
  image[16 * 2048] = 1;
  image.write('CD001', 16 * 2048 + 1, 'latin1');
  image[17 * 2048] = 255;
  image.write('CD001', 17 * 2048 + 1, 'latin1');
  fs.writeFileSync(iso.path, image);
  const started = Date.now();
  const v = await detectEncryption(iso, { tools, timeLimitMs: 300 });
  assert.equal(v.state, 'unknown');
  assert.match(v.detail, /did not finish within/);
  assert.ok(Date.now() - started < 5000);
  const ac = new AbortController();
  const p = detectEncryption(iso, { tools, signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, (e: ToolError) => e.kind === 'aborted');
  ac.abort();
  await assert.rejects(detectEncryption(iso, { tools, signal: ac.signal }), (e: ToolError) => e.kind === 'aborted');
});

// ---- the synthetic discs (test-media/discs, from scripts/make-test-discs.sh; absent in CI) ------------------

const DISCS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../test-media/discs');
const haveFixtures = ['bd-movie', 'bd-aacs-clear', 'bd-scrambled', 'dvd-movie', 'dvd-css-scrambled', 'dvd-movie.iso'].every((d) => fs.existsSync(path.join(DISCS, d)));

test('the synthetic discs: clear ones clear, scrambled ones encrypted', { skip: !haveFixtures && 'test-media/discs is not there' }, async () => {
  const at = (kind: NativeSource['kind'], container: NativeSource['container'], name: string): NativeSource => ({ kind, container, path: path.join(DISCS, name), source: '' });
  const cases: [NativeSource, EncryptionState, string?, string[]?][] = [
    [at('bluray', 'folder', 'bd-movie'), 'clear', undefined, []],
    [at('bluray', 'folder', 'bd-aacs-clear'), 'clear', undefined, ['AACS']],
    [at('bluray', 'folder', 'bd-scrambled'), 'encrypted', 'aacs', ['AACS']],
    [at('dvd', 'folder', 'dvd-movie'), 'clear'],
    [at('dvd', 'folder', 'dvd-css-scrambled'), 'encrypted', 'css'],
    [at('dvd', 'iso', 'dvd-movie.iso'), 'clear'],
  ];
  for (const [src, state, scheme, markers] of cases) {
    const v = await detectEncryption(src, { tools: NONE });
    assert.equal(v.state, state, `${src.path}: ${v.detail}`);
    assert.equal(v.scheme, scheme, src.path);
    if (markers) assert.deepEqual(v.markers, markers, src.path);
  }
});

type EncryptionState = 'clear' | 'encrypted' | 'unknown';

test('the synthetic Blu-ray image is sampled through 7-Zip', async (t: TestContext) => {
  if (!fs.existsSync(path.join(DISCS, 'bd-movie.iso'))) return t.skip('test-media/discs is not there');
  const tools = await nativeToolsInfo({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  if (!(tools.iso.tool === '7z' && sevenZipReadsBluray(tools.iso.version))) return t.skip('no 7-Zip 26 or later here');
  const v = await detectEncryption({ kind: 'bluray', container: 'iso', path: path.join(DISCS, 'bd-movie.iso'), source: '' }, { tools });
  assert.equal(v.state, 'clear', v.detail);
  assert.match(v.detail, /^0 of \d+ aligned units scrambled in the start of 00000\.m2ts/);
});
