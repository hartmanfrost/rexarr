import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NativeToolsInfo } from './types.js';
import { childPath, folderDiscKind, isPathSource, parseSourceString, resolveNativeSource } from './source.js';

test('only images and folders are path sources', () => {
  assert.deepEqual(parseSourceString('iso:/discs/MOVIE.iso'), { container: 'iso', path: '/discs/MOVIE.iso' });
  assert.deepEqual(parseSourceString('file:/discs/MOVIE/'), { container: 'folder', path: '/discs/MOVIE' });
  assert.deepEqual(parseSourceString('ISO:C:\\discs\\X.iso'), { container: 'iso', path: 'C:\\discs\\X.iso' });
  for (const s of ['disc:0', 'dev:/dev/sr0', '', 'file:', '/discs/MOVIE']) assert.equal(isPathSource(s), false, s);
});

function discTree(layout: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-source-test-'));
  for (const f of layout) {
    const full = path.join(root, f);
    // "X/" is a folder, anything else an empty file
    fs.mkdirSync(f.endsWith('/') ? full : path.dirname(full), { recursive: true });
    if (!f.endsWith('/')) fs.writeFileSync(full, '');
  }
  return root;
}

test('a folder is told apart by what it holds, Blu-ray first', async () => {
  const bd = discTree(['BDMV/PLAYLIST/00800.mpls', 'BDMV/index.bdmv']);
  const dvd = discTree(['VIDEO_TS/VIDEO_TS.IFO']);
  const hybrid = discTree(['BDMV/PLAYLIST/', 'VIDEO_TS/VIDEO_TS.IFO']);
  const folded = discTree(['bdmv/playlist/00001.mpls']);
  const empty = discTree(['BDMV/']);
  try {
    assert.equal(await folderDiscKind(bd), 'bluray');
    assert.equal(await folderDiscKind(dvd), 'dvd');
    assert.equal(await folderDiscKind(hybrid), 'bluray');
    assert.equal(await folderDiscKind(folded), 'bluray', 'names in another case still count');
    assert.equal(await folderDiscKind(empty), null);
    assert.equal(await childPath(folded, 'BDMV'), path.join(folded, 'bdmv'));
    assert.equal(await childPath(path.join(bd, 'nope'), 'BDMV'), null, 'a folder that is not there has no children');

    const tools = {} as NativeToolsInfo;
    assert.deepEqual(await resolveNativeSource(`file:${bd}`, { tools }), { kind: 'bluray', container: 'folder', path: bd, source: `file:${bd}` });
    // the BDMV folder itself linked: the disc is its parent
    assert.equal((await resolveNativeSource(`file:${path.join(dvd, 'VIDEO_TS')}`, { tools })).path, dvd);
    await assert.rejects(resolveNativeSource(`file:${empty}`, { tools }), /neither a Blu-ray/);
    await assert.rejects(resolveNativeSource('dev:/dev/sr0', { tools }), /a drive/);
    await assert.rejects(resolveNativeSource(`file:${path.join(bd, 'nope')}`, { tools }), /does not exist/);
  } finally {
    for (const d of [bd, dvd, hybrid, folded, empty]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a folder Rexarr may not read is said to be unreadable, not "not a disc"', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const bd = discTree(['BDMV/PLAYLIST/00800.mpls']);
  fs.chmodSync(path.join(bd, 'BDMV'), 0o000);
  try {
    await assert.rejects(resolveNativeSource(`file:${bd}`, { tools: {} as NativeToolsInfo }), /permission denied/);
  } finally {
    fs.chmodSync(path.join(bd, 'BDMV'), 0o755);
    fs.rmSync(bd, { recursive: true, force: true });
  }
});

test('a cancelled lookup stops', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(childPath(os.tmpdir(), 'x', ac.signal), /cancelled/);
});
