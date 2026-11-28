import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bounded, readToolBytes, runTool, sweepStaleTempDirs, ToolError, withTempDir } from './exec.js';

const node = process.execPath;

test('a run hands back the exit code and both streams, whatever the code', async () => {
  const r = await runTool(node, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'], { timeoutMs: 20_000 });
  assert.deepEqual([r.code, r.stdout, r.stderr], [3, 'out', 'err']);
});

test('a program that is not there, one that hangs, one that is cancelled, one that talks too much', async () => {
  await assert.rejects(runTool('/nonexistent/tool', [], { timeoutMs: 5000 }), (e: ToolError) => e.kind === 'spawn' && /not found/.test(e.message));
  await assert.rejects(runTool(node, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 }), (e: ToolError) => e.kind === 'timeout');
  const ac = new AbortController();
  const p = runTool(node, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 20_000, signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  await assert.rejects(p, (e: ToolError) => e.kind === 'aborted');
  await assert.rejects(runTool(node, ['-e', 'process.stdout.write("x".repeat(5000))'], { timeoutMs: 20_000, maxBuffer: 1000 }), (e: ToolError) => e.kind === 'overflow');
});

// A configured tool that is a wrapper script: its program is a child of the shell, not the process Node started.
const unix = process.platform !== 'win32';
const made: string[] = [];
after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function wrapper(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-exec-test-'));
  made.push(dir);
  const file = path.join(dir, 'tool.sh');
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

test('a timeout or a cancel stops a wrapper and the program it started, and does not wait for them', { skip: !unix }, async () => {
  const tool = wrapper('sleep 30');
  let at = Date.now();
  await assert.rejects(runTool(tool, [], { timeoutMs: 500 }), (e: ToolError) => e.kind === 'timeout');
  assert.ok(Date.now() - at < 5000, `settled after ${Date.now() - at} ms`);
  const ac = new AbortController();
  at = Date.now();
  setTimeout(() => ac.abort(), 300);
  await assert.rejects(runTool(tool, [], { timeoutMs: 60_000, signal: ac.signal }), (e: ToolError) => e.kind === 'aborted');
  assert.ok(Date.now() - at < 5000, `settled after ${Date.now() - at} ms`);
  at = Date.now();
  await assert.rejects(readToolBytes(tool, [], { maxBytes: 10, timeoutMs: 500 }), (e: ToolError) => e.kind === 'timeout');
  assert.ok(Date.now() - at < 5000, `settled after ${Date.now() - at} ms`);
});

test('a run is given up on when something outside its process group keeps its pipes open', { skip: !unix }, async () => {
  // a grandchild in a group of its own, holding stdout: no signal to the group reaches it, and 'close' never comes
  const escape = `${JSON.stringify(process.execPath)} -e "require('child_process').spawn('sleep', ['8'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref()"`;
  const tool = wrapper(`${escape}\nsleep 30`);
  const at = Date.now();
  await assert.rejects(runTool(tool, [], { timeoutMs: 300, giveUpMs: 700 }), (e: ToolError) => e.kind === 'timeout');
  assert.ok(Date.now() - at < 5000, `settled after ${Date.now() - at} ms`);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const at2 = Date.now();
  await assert.rejects(readToolBytes(tool, [], { maxBytes: 10, timeoutMs: 60_000, signal: ac.signal, giveUpMs: 700 }), (e: ToolError) => e.kind === 'aborted');
  assert.ok(Date.now() - at2 < 5000, `settled after ${Date.now() - at2} ms`);
});

test('a file system call that does not answer is given up on, and a cancel ends it at once', async () => {
  const never = new Promise<never>(() => undefined);
  await assert.rejects(bounded(never, 'Listing /x', undefined, 50), /did not answer/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(bounded(never, 'Listing /x', ac.signal), /cancelled/);
  assert.equal(await bounded(Promise.resolve(3), 'x'), 3);
});

test('reading the head of an endless stream stops it once there is enough', async () => {
  const buf = await readToolBytes(node, ['-e', 'const b = Buffer.alloc(65536, 0x47); (function w() { process.stdout.write(b, w); })()'], { maxBytes: 100_000, timeoutMs: 20_000 });
  assert.equal(buf.length, 100_000);
  assert.equal(buf[99_999], 0x47);
});

test('a temporary folder is gone afterwards, also after a failure', async () => {
  let kept = '';
  await assert.rejects(
    withTempDir('test', async (dir) => {
      kept = dir;
      fs.writeFileSync(`${dir}/x`, 'x');
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.ok(kept);
  assert.equal(fs.existsSync(kept), false);
});

test('work folders a killed run left behind are swept, and nothing else', async () => {
  const old = (name: string) => {
    const dir = path.join(os.tmpdir(), name);
    fs.mkdirSync(path.join(dir, 'disc'), { recursive: true });
    made.push(dir);
    return dir;
  };
  const stale = old('rexarr-rip-Ab12Cd');
  const target = old('rexarr-sweep-target');
  if (unix) fs.symlinkSync(target, path.join(stale, 'disc', 'BDMV'));
  const recent = old('rexarr-bd-scan-Ef34Gh');
  const other = old('rexarr-other-Ij56Kl');
  const hours = (h: number) => new Date(Date.now() - h * 3600_000);
  for (const d of [stale, other]) fs.utimesSync(d, hours(10), hours(10));
  fs.utimesSync(recent, hours(1), hours(1));
  const removed = await sweepStaleTempDirs(Date.now(), Date.now());
  assert.ok(removed.includes(stale));
  assert.ok(!removed.includes(recent) && !removed.includes(other));
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(target), true, 'a link is removed, never what it points to');
  assert.equal(fs.existsSync(recent) && fs.existsSync(other), true);
  // a folder newer than this server is never one a killed run left
  fs.utimesSync(recent, hours(10), hours(10));
  assert.deepEqual(await sweepStaleTempDirs(Date.now(), Date.now() - 11 * 3600_000), []);
});
