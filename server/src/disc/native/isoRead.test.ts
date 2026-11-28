import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IsoEntry, NativeToolsInfo } from './types.js';
import {
  blurayMetadataPlan,
  checkExtracted,
  decodeDstring,
  discKindFromListing,
  duplicateEntry,
  extractBlurayMetadata,
  extractIsoFiles,
  isoDiscKind,
  listIso,
  parse7zList,
  parseBsdtarList,
  parseIso9660Directory,
  readIso9660Directory,
  readIsoFileHead,
  readIsoVolumeLabel,
  safeEntryPath,
  udfTagOk,
} from './isoRead.js';
import { nativeToolsInfo, sevenZipReadsBluray } from './tools.js';
import { withTempDir } from './exec.js';

const SECTOR = 2048;

test('entry names: relative, inside, printable', () => {
  assert.equal(safeEntryPath('BDMV/PLAYLIST/00800.mpls'), 'BDMV/PLAYLIST/00800.mpls');
  assert.equal(safeEntryPath('BDMV\\CLIPINF\\00001.clpi'), 'BDMV/CLIPINF/00001.clpi');
  assert.equal(safeEntryPath('./VIDEO_TS//VIDEO_TS.IFO'), 'VIDEO_TS/VIDEO_TS.IFO');
  assert.equal(safeEntryPath('Disc Name/With Spaces.xml'), 'Disc Name/With Spaces.xml');
  for (const bad of ['', '.', '/etc/passwd', '\\\\server\\share', 'C:\\x', 'c:x', '../x', 'BDMV/../../x', 'a/..', 'BDMV/a\u0000b', 'BDMV/a\nb', 'BDMV/x\u007f', 'BDMV/file.xml:stream']) {
    assert.equal(safeEntryPath(bad), null, JSON.stringify(bad));
  }
});

// `7zz l -slt` of a Blu-ray image, trimmed, plus entries a hostile image could carry
const LIST_7Z = `
7-Zip (z) 26.06 (arm64) : Copyright (c) 1999-2026 Igor Pavlov : 2026-11-06

Listing archive: disc.iso

--
Path = disc.iso
Type = Udf
Physical Size = 131465216

----------
Path = BDMV
Folder = +
Size =
Packed Size =
Links = 9

Path = BDMV/index.bdmv
Folder = -
Size = 120
Packed Size = 2048

Path = BDMV\\STREAM\\00000.m2ts
Folder = -
Size = 116084736

Path = BDMV/link.mpls
Folder = -
Size = 10
Symbolic Link = /etc/hostname

Path = ../escape.mpls
Folder = -
Size = 10

Path = Name = with equals.xml
Folder = -
Size = 5
`;

test('7-Zip listings: files and folders, links and unsafe names left out', () => {
  assert.deepEqual(parse7zList(LIST_7Z), [
    { path: 'BDMV', size: 0, dir: true },
    { path: 'BDMV/index.bdmv', size: 120, dir: false },
    { path: 'BDMV/STREAM/00000.m2ts', size: 116084736, dir: false },
    { path: 'Name = with equals.xml', size: 5, dir: false },
  ]);
  assert.deepEqual(parse7zList(LIST_7Z.replace(/\n/g, '\r\n')).length, 4);
  assert.deepEqual(parse7zList(''), []);
});

test('bsdtar listings: files and folders, never the root, links or devices', () => {
  const out = [
    'drwx------  4 0      0        2048 Nov 28 02:19 .',
    'drwx------  2 0      0        2048 Nov 28 02:19 VIDEO_TS',
    '-r--------  1 0      0        8192 Nov  8 02:19 VIDEO_TS/VIDEO_TS.IFO',
    '-r--r--r--  1 0      0    20463616 Nov 28  2024 VIDEO_TS/VTS_01_1.VOB',
    '-r--r--r--  1 0      0          12 Nov 28  2024 Extras/A File.txt',
    'lrwxrwxrwx  1 0      0           0 Nov 28 02:19 VIDEO_TS/evil -> /etc/passwd',
    'crw-r--r--  1 0      0           0 Nov 28 02:19 dev',
    '-r--r--r--  1 0      0          10 Nov 28 02:19 ../escape',
    'bsdtar: Error exit delayed from previous errors.',
  ].join('\n');
  assert.deepEqual(parseBsdtarList(out), [
    { path: 'VIDEO_TS', size: 0, dir: true },
    { path: 'VIDEO_TS/VIDEO_TS.IFO', size: 8192, dir: false },
    { path: 'VIDEO_TS/VTS_01_1.VOB', size: 20463616, dir: false },
    { path: 'Extras/A File.txt', size: 12, dir: false },
  ]);
});

const entry = (p: string, size = 100): IsoEntry => (p.endsWith('/') ? { path: p.slice(0, -1), size: 0, dir: true } : { path: p, size, dir: false });

test('the Blu-ray metadata plan names the small files, and BACKUP copies only for missing ones', () => {
  const listing = [
    'BDMV/',
    'BDMV/index.bdmv',
    'BDMV/MovieObject.bdmv',
    'BDMV/PLAYLIST/',
    'BDMV/PLAYLIST/00800.mpls',
    'BDMV/PLAYLIST/sub/00001.mpls',
    'BDMV/CLIPINF/',
    'BDMV/CLIPINF/00000.clpi',
    'BDMV/STREAM/00000.m2ts',
    'BDMV/META/DL/bdmt_eng.xml',
    'BDMV/META/DL/thumb.jpg',
    'BDMV/AUXDATA/sound.bdmv',
    'BDMV/BACKUP/index.bdmv',
    'BDMV/BACKUP/PLAYLIST/00800.mpls',
    'BDMV/BACKUP/PLAYLIST/00801.mpls',
    'BDMV/BACKUP/CLIPINF/00001.clpi',
  ].map((p) => entry(p));
  const plan = blurayMetadataPlan(listing);
  assert.deepEqual(plan.extract, [
    'BDMV/index.bdmv',
    'BDMV/MovieObject.bdmv',
    'BDMV/PLAYLIST/00800.mpls',
    'BDMV/CLIPINF/00000.clpi',
    'BDMV/META/DL/bdmt_eng.xml',
    'BDMV/BACKUP/PLAYLIST/00801.mpls',
    'BDMV/BACKUP/CLIPINF/00001.clpi',
  ]);
  assert.deepEqual(plan.moves, [
    { from: 'BDMV/BACKUP/PLAYLIST/00801.mpls', to: 'BDMV/PLAYLIST/00801.mpls' },
    { from: 'BDMV/BACKUP/CLIPINF/00001.clpi', to: 'BDMV/CLIPINF/00001.clpi' },
  ]);
  // only a BACKUP copy of index.bdmv: it stands in, at the main path
  assert.deepEqual(blurayMetadataPlan(['BDMV/', 'BDMV/BACKUP/index.bdmv', 'BDMV/PLAYLIST/00001.mpls'].map((p) => entry(p))).moves, [{ from: 'BDMV/BACKUP/index.bdmv', to: 'BDMV/index.bdmv' }]);
});

test('a listing is a Blu-ray or a DVD by the same rule as a folder', () => {
  assert.equal(discKindFromListing(['BDMV/', 'BDMV/PLAYLIST/', 'CERTIFICATE/'].map((p) => entry(p))), 'bluray');
  assert.equal(discKindFromListing(['bdmv/', 'bdmv/index.bdmv'].map((p) => entry(p))), 'bluray');
  assert.equal(discKindFromListing(['VIDEO_TS/', 'VIDEO_TS/VIDEO_TS.IFO'].map((p) => entry(p))), 'dvd');
  assert.equal(discKindFromListing(['BDMV/PLAYLIST/', 'VIDEO_TS/VIDEO_TS.IFO'].map((p) => entry(p))), 'bluray');
  assert.equal(discKindFromListing(['BDMV/', 'README.TXT'].map((p) => entry(p))), null);
});

// ---- a synthetic image: ISO 9660 descriptors and directories, a UDF anchor and volume descriptor sequence ----

function udfTag(s: Buffer, id: number, location: number) {
  s.writeUInt16LE(id, 0);
  s.writeUInt16LE(2, 2);
  s.writeUInt32LE(location, 12);
  let sum = 0;
  for (let i = 0; i < 16; i++) if (i !== 4) sum = (sum + s[i]) & 0xff;
  s[4] = sum;
}

function dstring(text: string, size: number, comp: 8 | 16 = 8): Buffer {
  const b = Buffer.alloc(size);
  b[0] = comp;
  if (comp === 8) b.write(text, 1, 'latin1');
  else for (let i = 0; i < text.length; i++) b.writeUInt16BE(text.charCodeAt(i), 1 + 2 * i);
  b[size - 1] = 1 + text.length * (comp / 8);
  return b;
}

function dirRecord(name: string | number, lba: number, size: number, dir: boolean): Buffer {
  const nm = typeof name === 'number' ? Buffer.from([name]) : Buffer.from(name, 'latin1');
  const len = 33 + nm.length + (nm.length % 2 === 0 ? 1 : 0);
  const b = Buffer.alloc(len);
  b[0] = len;
  b.writeUInt32LE(lba, 2);
  b.writeUInt32BE(lba, 6);
  b.writeUInt32LE(size, 10);
  b.writeUInt32BE(size, 14);
  b[25] = dir ? 2 : 0;
  b[32] = nm.length;
  nm.copy(b, 33);
  return b;
}

interface ImageSpec {
  iso?: { label: string; root: { name: string; dir: boolean; children?: string[] }[] };
  udf?: { pvd: string; lvd: string; revision: number; comp?: 8 | 16 };
}

function makeImage(spec: ImageSpec): string {
  const img = Buffer.alloc(300 * SECTOR);
  const sector = (n: number) => img.subarray(n * SECTOR, (n + 1) * SECTOR);
  if (spec.iso) {
    const pvd = sector(16);
    pvd[0] = 1;
    pvd.write('CD001', 1, 'latin1');
    pvd[6] = 1;
    pvd.write(spec.iso.label.padEnd(32, ' '), 40, 'latin1');
    dirRecord(0, 20, SECTOR, true).copy(pvd, 156);
    const term = sector(17);
    term[0] = 255;
    term.write('CD001', 1, 'latin1');
    let next = 21;
    const root = [dirRecord(0, 20, SECTOR, true), dirRecord(1, 20, SECTOR, true)];
    for (const e of spec.iso.root) {
      if (e.dir) {
        const at = next++;
        root.push(dirRecord(e.name, at, SECTOR, true));
        Buffer.concat([dirRecord(0, at, SECTOR, true), dirRecord(1, 20, SECTOR, true), ...(e.children ?? []).map((c) => dirRecord(`${c};1`, 100, 8192, false))]).copy(sector(at));
      } else root.push(dirRecord(`${e.name};1`, 100, 10, false));
    }
    Buffer.concat(root).copy(sector(20));
  }
  if (spec.udf) {
    const avdp = sector(256);
    avdp.writeUInt32LE(3 * SECTOR, 16);
    avdp.writeUInt32LE(32, 20);
    udfTag(avdp, 2, 256);
    const pvd = sector(32);
    dstring(spec.udf.pvd, 32, spec.udf.comp).copy(pvd, 24);
    udfTag(pvd, 1, 32);
    const lvd = sector(33);
    dstring(spec.udf.lvd, 128, spec.udf.comp).copy(lvd, 84);
    lvd.write('*OSTA UDF Compliant', 217, 'latin1');
    lvd.writeUInt16LE(spec.udf.revision, 240);
    udfTag(lvd, 6, 33);
    udfTag(sector(34), 8, 34);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-isoread-test-'));
  made.push(dir);
  const file = path.join(dir, 'disc.iso');
  fs.writeFileSync(file, img);
  return file;
}

const made: string[] = [];
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const NO_TOOLS = { iso: { available: false, path: '7zz' } } as NativeToolsInfo;

test('ISO 9660 directories: records, no "." or "..", versions dropped, sector padding skipped', () => {
  const s0 = Buffer.concat([dirRecord(0, 20, SECTOR, true), dirRecord(1, 20, SECTOR, true), dirRecord('VIDEO_TS', 21, SECTOR, true)]);
  const buf = Buffer.alloc(2 * SECTOR);
  s0.copy(buf);
  dirRecord('VIDEO_TS.IFO;1', 300, 8192, false).copy(buf, SECTOR);
  assert.deepEqual(parseIso9660Directory(buf), [
    { name: 'VIDEO_TS', lba: 21, size: SECTOR, dir: true },
    { name: 'VIDEO_TS.IFO', lba: 300, size: 8192, dir: false },
  ]);
  assert.deepEqual(parseIso9660Directory(Buffer.alloc(SECTOR)), []);
  // a record claiming to run past the buffer ends the parse
  const cut = Buffer.alloc(40);
  cut[0] = 80;
  assert.deepEqual(parseIso9660Directory(cut), []);
});

test('UDF tags and dstrings', () => {
  const s = Buffer.alloc(SECTOR);
  udfTag(s, 6, 33);
  assert.equal(udfTagOk(s, 33), true);
  assert.equal(udfTagOk(s, 34), false);
  s[7] ^= 1;
  assert.equal(udfTagOk(s), false);
  assert.equal(decodeDstring(dstring('BD_MOVIE', 128)), 'BD_MOVIE');
  assert.equal(decodeDstring(dstring('Фильм', 128, 16)), 'Фильм');
  const noLength = dstring('LABEL', 32);
  noLength[31] = 0;
  assert.equal(decodeDstring(noLength), 'LABEL');
  assert.equal(decodeDstring(Buffer.alloc(32)), '');
});

test('the volume label: UDF logical volume, else UDF primary volume, else ISO 9660', async () => {
  assert.equal(await readIsoVolumeLabel(makeImage({ udf: { pvd: 'PRIMARY', lvd: 'LOGICAL', revision: 0x0250 } })), 'LOGICAL');
  assert.equal(await readIsoVolumeLabel(makeImage({ udf: { pvd: 'PRIMARY', lvd: '', revision: 0x0250 } })), 'PRIMARY');
  assert.equal(await readIsoVolumeLabel(makeImage({ udf: { pvd: 'ДИСК', lvd: 'ДИСК', revision: 0x0250, comp: 16 } })), 'ДИСК');
  assert.equal(await readIsoVolumeLabel(makeImage({ iso: { label: 'DVD_VIDEO', root: [] } })), 'DVD_VIDEO');
  assert.equal(await readIsoVolumeLabel(makeImage({ iso: { label: 'BRIDGE', root: [] }, udf: { pvd: 'UDF_LABEL', lvd: 'UDF_LABEL', revision: 0x0102 } })), 'UDF_LABEL');
  assert.equal(await readIsoVolumeLabel(makeImage({})), undefined);
  assert.equal(await readIsoVolumeLabel('/nonexistent/disc.iso'), undefined);
});

test('without a tool, the kind of image comes from its ISO 9660 root, then its UDF revision', async () => {
  const dvd = makeImage({ iso: { label: 'DVD', root: [{ name: 'AUDIO_TS', dir: true }, { name: 'VIDEO_TS', dir: true, children: ['VIDEO_TS.IFO', 'VTS_01_0.IFO'] }] }, udf: { pvd: 'DVD', lvd: 'DVD', revision: 0x0102 } });
  assert.equal(await isoDiscKind(dvd, NO_TOOLS), 'dvd');
  assert.deepEqual((await readIso9660Directory(dvd, ['video_ts']))?.map((r) => r.name), ['VIDEO_TS.IFO', 'VTS_01_0.IFO']);
  assert.equal(await readIso9660Directory(dvd, ['NOPE']), null);
  assert.equal(await isoDiscKind(makeImage({ iso: { label: 'BD', root: [{ name: 'BDMV', dir: true }] } }), NO_TOOLS), 'bluray');
  // UDF 2.50 with no ISO 9660 bridge is how a BD-ROM looks
  assert.equal(await isoDiscKind(makeImage({ udf: { pvd: 'BD', lvd: 'BD', revision: 0x0250 } }), NO_TOOLS), 'bluray');
  assert.equal(await isoDiscKind(makeImage({ udf: { pvd: 'DATA', lvd: 'DATA', revision: 0x0102 } }), NO_TOOLS), null);
  assert.equal(await isoDiscKind(makeImage({ iso: { label: 'DATA', root: [{ name: 'README.TXT', dir: false }, { name: 'VIDEO_TS', dir: true }] } }), NO_TOOLS), null);
  assert.equal(await isoDiscKind(makeImage({}), NO_TOOLS), null);
});

test('after an extraction, a symlink or anything not asked for is removed and fails it', async () => {
  await withTempDir('isoread-check', async (dir) => {
    fs.mkdirSync(path.join(dir, 'BDMV/PLAYLIST'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'BDMV/PLAYLIST/00800.mpls'), 'x');
    const requested = new Set(['BDMV/PLAYLIST/00800.mpls', 'BDMV/PLAYLIST/00801.mpls']);
    assert.deepEqual(await checkExtracted(dir, new Set(), requested), [path.join(dir, 'BDMV/PLAYLIST/00800.mpls')]);
    fs.symlinkSync('/etc/hostname', path.join(dir, 'BDMV/PLAYLIST/00801.mpls'));
    await assert.rejects(checkExtracted(dir, new Set(), requested), /not asked for/);
    assert.equal(fs.existsSync(path.join(dir, 'BDMV/PLAYLIST/00801.mpls')), false);
    fs.writeFileSync(path.join(dir, 'BDMV/extra.bin'), 'x');
    await assert.rejects(checkExtracted(dir, new Set(), requested), /BDMV\/extra\.bin/);
    assert.equal(fs.existsSync(path.join(dir, 'BDMV/extra.bin')), false);
    // what was there before the extraction is not this extraction's doing
    fs.writeFileSync(path.join(dir, 'earlier.txt'), 'x');
    assert.equal((await checkExtracted(dir, new Set(['earlier.txt']), requested)).length, 1);
  });
});

test('extraction refuses unsafe names, folders and oversized requests before running anything', async () => {
  const tools = { iso: { available: true, path: '/nonexistent/7zz', version: '26.06', tool: '7z' } } as NativeToolsInfo;
  const listing = ['BDMV/', 'BDMV/PLAYLIST/00800.mpls', 'BDMV/STREAM/00000.m2ts'].map((p) => entry(p, p.endsWith('.m2ts') ? 30e9 : 360));
  await withTempDir('isoread-refuse', async (dir) => {
    await assert.rejects(extractIsoFiles('/x.iso', ['../etc/passwd'], dir, tools, { listing }), /not a plain relative path/);
    await assert.rejects(extractIsoFiles('/x.iso', ['/etc/passwd'], dir, tools, { listing }), /not a plain relative path/);
    await assert.rejects(extractIsoFiles('/x.iso', ['BDMV'], dir, tools, { listing }), /folder/);
    await assert.rejects(extractIsoFiles('/x.iso', ['BDMV/STREAM/00000.m2ts'], dir, tools, { listing }), /Refusing to extract/);
    await assert.rejects(extractIsoFiles('/x.iso', ['BDMV/PLAYLIST/00800.mpls'], dir, tools, { listing, maxBytes: 100 }), /Refusing to extract/);
    // names the image does not have are skipped, and nothing is left to run
    assert.deepEqual(await extractIsoFiles('/x.iso', ['BDMV/PLAYLIST/09999.mpls'], dir, tools, { listing }), []);
    await assert.rejects(extractIsoFiles('/x.iso', ['BDMV/PLAYLIST/00800.mpls'], dir, NO_TOOLS, { listing }), /No program to read disc images/);
    await assert.rejects(readIsoFileHead('/x.iso', '../x', 10, tools), /not a plain relative path/);
    // one name twice: 7-Zip would extract both, and only one of them was measured
    const twice = [...listing, entry('bdmv/playlist/00800.MPLS', 10)];
    assert.equal(duplicateEntry(twice), 'bdmv/playlist/00800.MPLS');
    assert.equal(duplicateEntry([...listing, entry('BDMV/', 0)]), undefined, 'a folder listed twice is not a file listed twice');
    await assert.rejects(extractIsoFiles('/x.iso', ['BDMV/PLAYLIST/00800.mpls'], dir, tools, { listing: twice }), /more than once/);
  });
});

test('a file that is not a disc image is not handed to any tool', async () => {
  // a ZIP (or anything) named .iso: no ISO 9660 or UDF descriptors, so no tool gets to guess its format
  const tools = { iso: { available: true, path: '/nonexistent/7zz', version: '26.06', tool: '7z' } } as NativeToolsInfo;
  const bsdtar = { iso: { available: true, path: '/nonexistent/bsdtar', tool: 'bsdtar' } } as NativeToolsInfo;
  await withTempDir('isoread-notimage', async (dir) => {
    const file = path.join(dir, 'disc.iso');
    fs.writeFileSync(file, Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(300 * SECTOR)]));
    await assert.rejects(listIso(file, tools), /not a disc image/);
    await assert.rejects(listIso(file, bsdtar), /not a disc image/);
    await assert.rejects(readIsoFileHead(file, 'BDMV/STREAM/00000.m2ts', 10, bsdtar), /not a disc image/);
  });
});

// ---- the synthetic discs (test-media/discs, from scripts/make-test-discs.sh; absent in CI) ------------------

const DISCS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../test-media/discs');
const fixture = (name: string) => path.join(DISCS, name);
const haveFixtures = fs.existsSync(fixture('bd-movie.iso')) && fs.existsSync(fixture('bd-movie/BDMV'));

async function realTools(t: TestContext, want: 'bluray' | 'any'): Promise<NativeToolsInfo | null> {
  if (!haveFixtures) {
    t.skip('test-media/discs is not there');
    return null;
  }
  const tools = await nativeToolsInfo({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  if (!tools.iso.available || (want === 'bluray' && !(tools.iso.tool === '7z' && sevenZipReadsBluray(tools.iso.version)))) {
    t.skip(want === 'bluray' ? 'no 7-Zip 26 or later here' : 'no image tool here');
    return null;
  }
  return tools;
}

test('the synthetic images: labels and kinds, with and without a tool', { skip: !haveFixtures && 'test-media/discs is not there' }, async () => {
  assert.equal(await readIsoVolumeLabel(fixture('bd-movie.iso')), 'BD_MOVIE');
  assert.equal(await readIsoVolumeLabel(fixture('dvd-movie.iso')), 'DVD_MOVIE');
  assert.equal(await readIsoVolumeLabel(fixture('dvd-series.iso')), 'DVD_SERIES');
  assert.equal(await isoDiscKind(fixture('bd-movie.iso'), NO_TOOLS), 'bluray');
  assert.equal(await isoDiscKind(fixture('dvd-movie.iso'), NO_TOOLS), 'dvd');
});

test('the synthetic Blu-ray image is listed and its metadata extracted byte for byte', async (t) => {
  const tools = await realTools(t, 'bluray');
  if (!tools) return;
  const iso = fixture('bd-movie.iso');
  const listing = await listIso(iso, tools);
  assert.deepEqual(
    listing.find((e) => e.path === 'BDMV/STREAM/00000.m2ts'),
    { path: 'BDMV/STREAM/00000.m2ts', size: fs.statSync(fixture('bd-movie/BDMV/STREAM/00000.m2ts')).size, dir: false },
  );
  assert.equal(await isoDiscKind(iso, tools), 'bluray');
  await withTempDir('isoread-bd', async (dir) => {
    assert.equal(await extractBlurayMetadata(iso, dir, tools), dir);
    const folder = fixture('bd-movie/BDMV');
    for (const sub of ['PLAYLIST', 'CLIPINF']) {
      const names = fs.readdirSync(path.join(folder, sub)).sort();
      assert.deepEqual(fs.readdirSync(path.join(dir, 'BDMV', sub)).sort(), names);
      for (const n of names) assert.ok(fs.readFileSync(path.join(dir, 'BDMV', sub, n)).equals(fs.readFileSync(path.join(folder, sub, n))), `${sub}/${n}`);
    }
    for (const n of ['index.bdmv', 'MovieObject.bdmv']) assert.ok(fs.readFileSync(path.join(dir, 'BDMV', n)).equals(fs.readFileSync(path.join(folder, n))), n);
    // streams and the BACKUP folder are never extracted
    assert.equal(fs.existsSync(path.join(dir, 'BDMV/STREAM')), false);
    assert.equal(fs.existsSync(path.join(dir, 'BDMV/BACKUP')), false);
  });
  const head = await readIsoFileHead(iso, 'BDMV/STREAM/00000.m2ts', 300_000, tools);
  assert.ok(head.equals(fs.readFileSync(fixture('bd-movie/BDMV/STREAM/00000.m2ts')).subarray(0, 300_000)));
  assert.equal((await readIsoFileHead(iso, 'BDMV/STREAM/99999.m2ts', 1000, tools)).length, 0);
});

test('the synthetic DVD image is listed and an IFO extracted byte for byte', async (t) => {
  const tools = await realTools(t, 'any');
  if (!tools) return;
  const iso = fixture('dvd-movie.iso');
  assert.equal(await isoDiscKind(iso, tools), 'dvd');
  await withTempDir('isoread-dvd', async (dir) => {
    const written = await extractIsoFiles(iso, ['VIDEO_TS/VTS_01_0.IFO', 'VIDEO_TS/NOPE.IFO'], dir, tools);
    assert.deepEqual(written, [path.join(dir, 'VIDEO_TS/VTS_01_0.IFO')]);
    assert.ok(fs.readFileSync(written[0]).equals(fs.readFileSync(fixture('dvd-movie/VIDEO_TS/VTS_01_0.IFO'))));
  });
});
