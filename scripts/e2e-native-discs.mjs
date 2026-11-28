#!/usr/bin/env node
// End-to-end check of the native rip (server/src/disc/native/rip.ts) against the synthetic test discs that
// scripts/make-test-discs.sh authors (test-media/discs, see GROUND_TRUTH.md there). Every title of every disc,
// folder and image, is ripped and the MKV compared with the ground truth: duration, streams, codecs, languages,
// default flags, chapters, a full decode, the first video/audio timestamps and the timestamp warnings FFmpeg
// printed. It also checks that the source is untouched and that a cancelled rip leaves nothing behind.
//
// It needs FFmpeg 7 with libbluray and libdvdnav, ffprobe and mkvmerge, i.e. the dev image:
//
//   docker build -t rexarr-dev:local - < docker/Dockerfile.dev-native
//   docker run --rm -v "$PWD":/work -w /work rexarr-dev:local node --import tsx scripts/e2e-native-discs.mjs
//
// Options: --discs <dir> (default test-media/discs), --only <substring> (case name filter), --keep (leave the
// MKVs in the printed folder), --scan (also scan each disc with the native readers and rip every title they
// list), --server (instead of calling the rip directly, drive the built server over its HTTP API, see serverMode:
// `npm run build` first, and run the container with --network none so nothing leaves it). Playlists and titles
// come from the native readers (bluray.ts readBlurayPlaylist, dvd.ts readDvdTitle); the ground truth below is
// what the rips are checked against.
//
//   docker run --rm --network none -v "$PWD":/work -v "$PWD/test-media/discs":/work/test-media/discs:ro -w /work \
//     rexarr-dev:local node --import tsx scripts/e2e-native-discs.mjs --server
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ripTitleNative } from '../server/src/disc/native/rip.ts';
import { readBlurayPlaylist, scanBluray } from '../server/src/disc/native/bluray.ts';
import { readDvdTitle, scanDvd } from '../server/src/disc/native/dvd.ts';
import { nativeToolsInfo } from '../server/src/disc/native/tools.ts';
import { resolveNativeSource } from '../server/src/disc/native/source.ts';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const DISCS = path.resolve(opt('--discs') ?? 'test-media/discs');
const ONLY = opt('--only');
const KEEP = argv.includes('--keep');
const SCAN = argv.includes('--scan');
const SERVER = argv.includes('--server');

if (!fs.existsSync(path.join(DISCS, 'GROUND_TRUTH.md'))) {
  console.log(`No synthetic discs in ${DISCS}: run scripts/make-test-discs.sh first. Nothing checked.`);
  process.exit(0);
}

// ---- ground truth (GROUND_TRUTH.md) -------------------------------------------------------------------

const T = 45000;
const IN0 = 600 * T; // tsMuxer starts every clip at PTS 600 s
const item = (clip, inS, outS, cc = 1) => ({ clip, codecId: 'M2TS', inTime: Math.round(inS * T), outTime: Math.round(outS * T), connectionCondition: cc, stcId: 0 });
const V = { kind: 'video', pid: 0x1011, codingType: 0x1b, codec: 'Mpeg4', language: '', resolution: '1920x1080', frameRate: '23.976' };
const ac3 = (pid, language, channels = 2) => ({ kind: 'audio', pid, codingType: 0x81, codec: 'AC3', language, channels, sampleRate: 48000 });
const pgs = (pid, language) => ({ kind: 'subtitle', pid, codingType: 0x90, codec: 'PGS', language });
const STN_800 = [V, ac3(0x1100, 'eng', 6), { kind: 'audio', pid: 0x1101, codingType: 0x82, codec: 'DTS', language: 'rus', channels: 6, sampleRate: 48000 }, { kind: 'audio', pid: 0x1102, codingType: 0x80, codec: 'LPCM', language: 'jpn', channels: 2, sampleRate: 48000 }, pgs(0x1200, 'eng'), pgs(0x1201, 'rus')];
const STN_801 = [V, ac3(0x1100, 'eng')];
const STN_810 = [V, ac3(0x1100, 'eng'), ac3(0x1101, 'jpn'), pgs(0x1200, 'eng')];

const playlist = (n, items, streams, chapters) => ({
  file: `${String(n).padStart(5, '0')}.mpls`,
  number: n,
  playItems: items,
  streams,
  marks: [],
  durationSeconds: items.reduce((s, it) => s + (it.outTime - it.inTime) / T, 0),
  chapters,
});
const PLAYLISTS = {
  800: playlist(800, [{ ...item('00000', 600, 0), outTime: 35551042 }], STN_800, Array.from({ length: 10 }, (_, i) => i * 20)),
  801: playlist(801, [item('00001', 600, 630.03)], STN_801, [0]),
  803: playlist(803, [{ ...item('00000', 600, 0), outTime: 35551042 }], STN_800, [0]),
  810: playlist(810, [item('00010', 600, 610.01), item('00011', 610.01, 620.02, 6), item('00012', 620.02, 630.03, 6)], STN_810, [0]),
  811: playlist(811, [item('00010', 600, 610.01), item('00013', 600, 607.007, 5), item('00012', 620.02, 630.03, 5)], STN_810, [0, 10.01, 17.017]),
};
void IN0;

// expected tracks: [ffprobe codec, language] in order
const BD_TRACKS = {
  800: [['h264'], ['ac3', 'eng'], ['dts', 'rus'], ['flac', 'jpn'], ['hdmv_pgs_subtitle', 'eng'], ['hdmv_pgs_subtitle', 'rus']],
  801: [['h264'], ['ac3', 'eng']],
  810: [['h264'], ['ac3', 'eng'], ['ac3', 'jpn'], ['hdmv_pgs_subtitle', 'eng']],
};
BD_TRACKS[803] = BD_TRACKS[800];
BD_TRACKS[811] = BD_TRACKS[810];

const dvdTitle = (number, vts, durationSeconds, chapters, audio, subtitles, pal) => ({
  number,
  vts,
  durationSeconds,
  chapters,
  angles: 1,
  width: 720,
  height: pal ? 576 : 480,
  frameRate: pal ? '25' : '29.97',
  videoCodec: 'Mpeg2',
  audio: audio.map(([codec, language, channels], index) => ({ index, codec, language, channels })),
  subtitles: subtitles.map((language, index) => ({ index, language })),
  sizeBytes: 1,
  reader: 'ffprobe',
});
const DVD_TITLES = {
  'dvd-movie': {
    1: dvdTitle(1, 1, 94.934, 5, [['AC3', 'en', 6], ['AC3', 'ru', 2]], ['en', 'ru']),
    2: dvdTitle(2, 1, 12, 1, [['AC3', 'en', 6], ['AC3', 'ru', 2]], []),
    3: dvdTitle(3, 2, 39.967, 2, [['LPCM', 'en', 2]], []),
    4: dvdTitle(4, 3, 60.967, 2, [['MP2', 'fr', 2]], ['de']),
  },
  'dvd-series': {
    1: dvdTitle(1, 1, 8, 1, [['AC3', 'ja', 2], ['AC3', 'en', 2]], [], true),
    2: dvdTitle(2, 1, 60, 3, [['AC3', 'ja', 2], ['AC3', 'en', 2]], ['en'], true),
    3: dvdTitle(3, 1, 61, 3, [['AC3', 'ja', 2], ['AC3', 'en', 2]], ['en'], true),
    4: dvdTitle(4, 1, 60, 3, [['AC3', 'ja', 2], ['AC3', 'en', 2]], ['en'], true),
    5: dvdTitle(5, 1, 62, 3, [['AC3', 'ja', 2], ['AC3', 'en', 2]], ['en'], true),
  },
};
const DVD_CODEC = { AC3: 'ac3', LPCM: 'flac', MP2: 'mp2' };
const LANG = { en: 'eng', ru: 'rus', fr: 'fre', de: 'ger', ja: 'jpn' };
const dvdTracks = (t) => [['mpeg2video'], ...t.audio.map((a) => [DVD_CODEC[a.codec], LANG[a.language]]), ...t.subtitles.map((s) => ['dvd_subtitle', LANG[s.language]])];

// ---- cases ---------------------------------------------------------------------------------------------

/** Cases: disc folder or image, key, what to expect. `nonMonotonic` bounds the rip's "Non-monotonic DTS" lines. */
const cases = [];
const bd = (name, rel, container, n, extra = {}) =>
  cases.push({ name, kind: 'bluray', container, rel, key: { sourceFile: `${String(n).padStart(5, '0')}.mpls` }, n, duration: PLAYLISTS[n].durationSeconds, chapters: PLAYLISTS[n].chapters.length, tracks: BD_TRACKS[n], nonMonotonic: 0, decodeErrors: 0, ...extra });
for (const n of [800, 801, 803, 810, 811]) {
  // 00811 is real seamless branching. Clip by clip, the one join that overlaps (00012's audio starts 52 ms before
  // its first frame, where 00013's audio still runs) costs one bumped audio timestamp per audio track. Through
  // libbluray (the image) FFmpeg's discontinuity correction leaves a few more and loses about 0.12 s.
  const join = n === 811;
  bd(`bd-movie ${n} folder`, 'bd-movie', 'folder', n, join ? { nonMonotonic: 2, decodeErrors: 2, via: 'clip by clip' } : { via: 'clip by clip' });
  bd(`bd-movie ${n} image`, 'bd-movie.iso', 'iso', n, join ? { nonMonotonic: 12, decodeErrors: 12, durationTolerance: 0.5, via: 'libbluray' } : { via: 'libbluray' });
}
// only short playlists: libbluray (FFmpeg 7) refuses this disc outright, clip by clip does not
bd('bd-short 801 folder', 'bd-short', 'folder', 801, { via: 'clip by clip' });
// an AACS/ folder beside clear streams: libbluray refuses it, clip by clip does not care
bd('bd-aacs-clear 800 folder', 'bd-aacs-clear', 'folder', 800, { via: 'clip by clip' });
bd('bd-aacs-clear 811 folder', 'bd-aacs-clear', 'folder', 811, { nonMonotonic: 2, decodeErrors: 2, via: 'clip by clip' });
// a play item that ends a second before its clip does: that folder has to go through libbluray, which only reads
// it with the AACS/ folder out of sight (rip.ts links BDMV alone into a work folder). Only rip.ts is shown the
// shortened playlist; libbluray plays the disc's own, so the rip is the whole 190 s.
{
  const pl = PLAYLISTS[800];
  const cut = { ...pl, playItems: [{ ...pl.playItems[0], outTime: pl.playItems[0].outTime - T }], durationSeconds: pl.durationSeconds - 1 };
  bd('bd-aacs-clear 800 folder, one second short', 'bd-aacs-clear', 'folder', 800, { via: 'libbluray', playlist: cut, durationTolerance: 0.1 });
}
for (const disc of ['dvd-movie', 'dvd-series']) {
  for (const container of ['folder', 'iso']) {
    for (const [n, t] of Object.entries(DVD_TITLES[disc])) {
      cases.push({
        name: `${disc} title ${n} ${container === 'iso' ? 'image' : 'folder'}`,
        kind: 'dvd',
        container,
        rel: container === 'iso' ? `${disc}.iso` : disc,
        key: { sourceTitleId: String(n).padStart(2, '0') },
        n: Number(n),
        duration: t.durationSeconds,
        // FFmpeg writes no chapter for a one-chapter title
        chapters: t.chapters > 1 ? t.chapters : 0,
        tracks: dvdTracks(t),
        nonMonotonic: 0,
        decodeErrors: 0,
      });
    }
  }
}

// ---- tools ---------------------------------------------------------------------------------------------

const run = (cmd, args, timeout = 600_000) => {
  try {
    return { code: 0, out: execFileSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }), err: '' };
  } catch (e) {
    return { code: e.status ?? -1, out: e.stdout ?? '', err: e.stderr ?? e.message };
  }
};

async function tools() {
  const t = await nativeToolsInfo({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
  return { tools: t, from: `tools.ts (${t.iso.tool ?? 'no image tool'} ${t.iso.version ?? ''}, lsdvd ${t.lsdvd.available ? 'yes' : 'no'})` };
}

/**
 * Folders made here, for what the authored discs do not have: a TrueHD track (whose PID also carries an AC-3 core
 * stream in FFmpeg), a playlist whose clips carry different streams (joined by PID), and a disc path with an
 * apostrophe and Cyrillic in it (the concat script's quoting). The clips are FFmpeg's lavfi output or links to
 * the authored disc's clips; the playlists are given to the rip directly.
 */
function syntheticCases(work) {
  const root = path.join(work, "Фильм (it's) BD");
  const stream = path.join(root, 'BDMV', 'STREAM');
  fs.mkdirSync(stream, { recursive: true });
  const truehd = path.join(stream, '00099.m2ts');
  const made = run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24000/1001:d=6', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=6', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-g', '24', '-c:a', 'truehd', '-strict', '-2', '-ac', '2', '-f', 'mpegts', '-mpegts_m2ts_mode', '1', truehd]);
  for (const clip of ['00001', '00010']) fs.symlinkSync(path.join(DISCS, 'bd-movie', 'BDMV', 'STREAM', `${clip}.m2ts`), path.join(stream, `${clip}.m2ts`));
  const src = { kind: 'bluray', container: 'folder', path: root, source: `file:${root}` };
  const out = [];
  if (made.code === 0) {
    const v = (JSON.parse(run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=start_time,duration', '-of', 'json', truehd]).out).streams ?? [])[0];
    const start = Number(v.start_time);
    const end = start + Number(v.duration);
    const stn = [V, { kind: 'audio', pid: 0x1100, codingType: 0x83, codec: 'TrueHD', language: 'eng', channels: 2, sampleRate: 48000 }];
    const pl = { ...playlist(99, [item('00099', start, end)], stn, [0]), file: '00099.mpls' };
    out.push({ name: 'synthetic TrueHD folder', kind: 'bluray', container: 'folder', src, key: { sourceFile: '00099.mpls' }, playlist: pl, duration: pl.durationSeconds, chapters: 1, tracks: [['h264'], ['truehd', 'eng']], nonMonotonic: 0, decodeErrors: 0, via: 'clip by clip', offsetClip: truehd });
  } else {
    console.log(`skip synthetic TrueHD folder: FFmpeg could not make the clip (${made.err.trim().split('\n').pop()})`);
  }
  // 00001 carries video + one AC-3, 00010 video + two AC-3 + PGS: the same PIDs, different layouts
  const mixed = playlist(98, [item('00001', 600, 630.03), item('00010', 600, 610.01, 1)], STN_801, [0, 30.03]);
  out.push({ name: 'synthetic folder, clips with different streams', kind: 'bluray', container: 'folder', src, key: { sourceFile: '00098.mpls' }, playlist: { ...mixed, file: '00098.mpls' }, duration: mixed.durationSeconds, chapters: 2, tracks: [['h264'], ['ac3', 'eng']], nonMonotonic: 0, decodeErrors: 0, via: 'clip by clip', logIncludes: /by PID/, offsetClip: path.join(stream, '00001.m2ts') });
  return out;
}

async function nativeSource(c, t) {
  if (c.src) return c.src;
  return resolveNativeSource(`${c.container === 'iso' ? 'iso' : 'file'}:${path.join(DISCS, c.rel)}`, { tools: t });
}

const deps = { readBlurayPlaylist, readDvdTitle };

/** Every file under the disc: path, size, mtime. The source must look exactly the same afterwards. */
function snapshot(root) {
  const out = [];
  const walk = (p) => {
    const st = fs.lstatSync(p);
    out.push(`${path.relative(DISCS, p)} ${st.isDirectory() ? 'd' : st.size} ${st.mtimeMs} ${st.mode}`);
    if (st.isDirectory()) for (const e of fs.readdirSync(p).sort()) walk(path.join(p, e));
  };
  walk(root);
  return out.join('\n');
}

/** The source's own audio start against its video start: the first clip of the playlist, or the DVD title. */
function sourceOffset(c) {
  let args;
  if (c.offsetClip) {
    args = [c.offsetClip];
  } else if (c.kind === 'bluray') {
    // the image holds the same clips as the folder (bd-short and bd-aacs-clear link to them)
    args = [path.join(DISCS, 'bd-movie', 'BDMV', 'STREAM', `${PLAYLISTS[c.n].playItems[0].clip}.m2ts`)];
  } else {
    args = ['-f', 'dvdvideo', '-title', String(c.n), '-i', path.join(DISCS, c.rel)];
  }
  const streams = JSON.parse(run('ffprobe', ['-v', 'error', ...args, '-show_entries', 'stream=codec_type,start_time', '-of', 'json']).out || '{}').streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  return v && a ? Number(a.start_time) - Number(v.start_time) : 0;
}

function rip(c, src, t, outDir, { cancelOnStart } = {}) {
  const logs = [];
  let last = 0;
  let handle;
  handle = ripTitleNative(
    {
      src,
      title: { id: 0, name: c.name, fileName: 'title_t00.mkv', durationSeconds: Math.trunc(c.duration), ...c.key },
      outDir,
      tools: t,
      onProgress: (p) => (last = p),
      onLog: (l) => {
        logs.push(l);
        // the command line is logged just before FFmpeg is started: cancel it while it runs
        if (cancelOnStart && /^ffmpeg /.test(l)) setTimeout(() => handle.cancel(), 50);
      },
      stallTimeoutMs: 120_000,
    },
    c.playlist ? { ...deps, readBlurayPlaylist: async () => c.playlist } : deps,
  );
  return handle.done.then((code) => ({ code, logs, last, failure: handle.failure?.(), started: !!handle.process }));
}

// ---- checks ---------------------------------------------------------------------------------------------

function check(c, outDir, r) {
  const problems = [];
  const facts = {};
  const files = fs.readdirSync(outDir);
  if (r.code !== 0) return { problems: [`rip failed (${r.code}): ${r.failure ?? ''}`], facts };
  if (files.join() !== 'title_t00.mkv') problems.push(`work folder holds ${JSON.stringify(files)}`);
  const mkv = path.join(outDir, 'title_t00.mkv');
  const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', mkv]).out || '{}');
  const mkvmerge = JSON.parse(run('mkvmerge', ['-J', mkv]).out || '{}');
  const duration = Number(probe.format?.duration);
  facts.duration = duration.toFixed(3);
  if (!(Math.abs(duration - c.duration) <= (c.durationTolerance ?? 1))) problems.push(`duration ${duration} (expected ${c.duration.toFixed(3)})`);
  const got = (probe.streams ?? []).map((s) => [s.codec_name, s.codec_type === 'video' ? undefined : s.tags?.language]);
  const want = c.tracks.map(([codec, lang]) => [codec, lang]);
  facts.tracks = got.map(([codec, lang]) => (lang ? `${codec}:${lang}` : codec)).join(' ');
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`tracks ${JSON.stringify(got)} (expected ${JSON.stringify(want)})`);
  const chapters = (probe.chapters ?? []).length;
  facts.chapters = chapters;
  if (chapters !== c.chapters) problems.push(`${chapters} chapters (expected ${c.chapters})`);
  // flags and codec ids as Matroska stores them
  const tracks = mkvmerge.tracks ?? [];
  const firstAudio = tracks.find((x) => x.type === 'audio');
  if (tracks.find((x) => x.type === 'video')?.properties?.default_track !== true) problems.push('video track not default');
  if (firstAudio && firstAudio.properties?.default_track !== true) problems.push('first audio track not default');
  if (tracks.some((x) => x.type === 'audio' && x !== firstAudio && x.properties?.default_track)) problems.push('a second audio track is default');
  if (tracks.some((x) => x.type === 'subtitles' && x.properties?.default_track)) problems.push('a subtitle track is default');
  for (const x of tracks) {
    if (x.properties?.codec_id === 'A_MPEG/L1') problems.push('MPEG audio written as layer I (A_MPEG/L1)');
    if (x.properties?.codec_id === 'S_VOBSUB' && !(x.properties?.codec_private_length > 0)) problems.push('VobSub without its palette (no CodecPrivate)');
  }
  // the whole file decodes: video and audio through the null muxer, the bitmap subtitles through ffprobe (the
  // null muxer would need a subtitle encoder for them)
  const decode = run('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-i', mkv, '-map', '0:v', '-map', '0:a', '-f', 'null', '-']);
  const decodeLines = `${decode.err}`.split('\n').filter((l) => l.trim());
  facts.decodeErrors = decodeLines.length;
  if (decode.code !== 0) problems.push(`decode exited ${decode.code}: ${decodeLines.at(-1)}`);
  if (decodeLines.length > c.decodeErrors) problems.push(`decode printed ${decodeLines.length} error line(s) (at most ${c.decodeErrors} expected): ${decodeLines[0]}`);
  const subtitleCount = (probe.streams ?? []).filter((s) => s.codec_type === 'subtitle').length;
  const captions = [];
  for (let k = 0; k < subtitleCount; k++) {
    // ffprobe decodes them: one line per event, with the number of pictures it shows (0 for a PGS "clear")
    const subs = run('ffprobe', ['-v', 'error', '-select_streams', `s:${k}`, '-show_entries', 'subtitle=num_rects', '-of', 'csv=p=0', mkv]);
    const shown = subs.out.split('\n').filter((l) => Number(l) > 0).length;
    captions.push(shown);
    if (subs.code !== 0 || subs.err.trim()) problems.push(`subtitle track ${k} does not decode: ${subs.err.trim().split('\n')[0]}`);
    if (!shown) problems.push(`subtitle track ${k} has no captions`);
  }
  if (captions.length) facts.captions = captions.join('/');
  // A/V start: the first audio frame against the first video frame, as in the source itself
  const offset = (streams) => {
    const v = streams.find((s) => s.codec_type === 'video');
    const a = streams.find((s) => s.codec_type === 'audio');
    return v && a ? Number(a.start_time) - Number(v.start_time) : 0;
  };
  const av = offset(probe.streams ?? []);
  const reference = sourceOffset(c);
  facts.avStart = `${av.toFixed(3)} (source ${reference.toFixed(3)})`;
  if (Math.abs(av - reference) > 0.05) problems.push(`audio starts ${av.toFixed(3)} s after video, ${reference.toFixed(3)} s in the source`);
  const nonMonotonic = r.logs.filter((l) => /Non-monotonic DTS/i.test(l)).length + r.logs.filter((l) => /more like “.*Non-monotonic/.test(l)).reduce((n, l) => n + Number(/… (\d+) more/.exec(l)?.[1] ?? 0), 0);
  facts.nonMonotonic = nonMonotonic;
  if (nonMonotonic > c.nonMonotonic) problems.push(`${nonMonotonic} "Non-monotonic DTS" warnings (at most ${c.nonMonotonic} expected)`);
  const via = r.logs.some((l) => /^Reading it clip by clip/.test(l)) ? 'clip by clip' : 'libbluray';
  if (c.kind === 'bluray') {
    facts.via = via;
    if (c.via && c.via !== via) problems.push(`read ${via}, expected ${c.via}`);
  }
  if (c.logIncludes && !r.logs.some((l) => c.logIncludes.test(l))) problems.push(`no log line matches ${c.logIncludes}`);
  if (r.last !== 100) problems.push(`progress ended at ${r.last}`);
  if (r.logs.some((l) => /could not open the disc|failed to open disc/i.test(l))) problems.push('a log line says what MakeMKV says when a disc will not open');
  return { problems, facts };
}

// ---- --server: the real server, through its public API -----------------------------------------------------

/**
 * The same discs through the server a user runs. The built server (server/dist) is started with a throw-away
 * config folder and Backend set to Native, and driven over HTTP the way docs/reference/api.md describes it:
 * POST /api/disc/open with a path, wait for "ready", compare the titles with the ground truth, POST .../start
 * with transcoding and delivery off (the files then end in the rip folder, Settings → Disc ripping → Rip
 * directory), and check every MKV with the same checks as the direct rips above. Also: /api/disc/status,
 * /api/system and health; encrypted and AACS-marked sources; a full title list at no minimum length; two rips
 * cancelled while FFmpeg runs; and every source byte for byte unchanged (content hashes, sizes, mtimes, modes).
 */
async function serverMode() {
  const entry = path.resolve('server/dist/server/src/index.js');
  if (!fs.existsSync(entry)) {
    console.log(`FAIL no built server at ${entry}: run npm run build first`);
    return 1;
  }
  let failed = 0;
  const say = (ok, line) => {
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${line}`);
    return ok;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-e2e-server-'));
  const config = path.join(work, 'config');
  const ripFolder = path.join(work, 'rip-folder');
  fs.mkdirSync(ripFolder, { recursive: true });
  const port = 17000 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const logFile = path.join(work, 'server.log');
  const log = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, [entry], { env: { ...process.env, REXARR_CONFIG_DIR: config, REXARR_PORT: String(port), REXARR_HOST: '127.0.0.1' }, stdio: ['ignore', log, log] });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  };

  const api = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    if (!res.ok) throw new Error(`${method} ${p}: HTTP ${res.status} ${typeof json === 'object' ? json.error ?? text : text}`);
    return json;
  };
  const rip = async (id) => (await api('GET', '/api/disc/rips')).find((r) => r.id === id);
  const waitFor = async (id, until, timeoutMs = 600_000, every = 200) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const r = await rip(id);
      if (!r || until(r)) return r;
      if (Date.now() > end) throw new Error(`rip ${id} still ${r.status} after ${timeoutMs / 1000}s`);
      await sleep(every);
    }
  };
  const settled = (r) => !['inserted', 'scanning'].includes(r.status);
  const finished = (r) => ['done', 'failed', 'cancelled'].includes(r.status);
  const plain = (lines) => lines.map((l) => l.replace(/^\[\d\d:\d\d:\d\d\] /, ''));
  const open = async (rel) => {
    const r = await api('POST', '/api/disc/open', { path: path.isAbsolute(rel) ? rel : path.join(DISCS, rel) });
    return waitFor(r.id, settled);
  };
  const setDisc = async (patch) => {
    const s = await api('GET', '/api/settings');
    return api('PUT', '/api/settings', { ...s, ...patch(s) });
  };
  // the whole source: every path with size, mtime, mode and a content hash
  const fingerprint = (root) => {
    const lines = [];
    const walk = (p) => {
      const st = fs.lstatSync(p);
      const hash = st.isFile() ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') : st.isSymbolicLink() ? `-> ${fs.readlinkSync(p)}` : '';
      lines.push(`${path.relative(DISCS, p)} ${st.isDirectory() ? 'd' : st.size} ${st.mtimeMs} ${st.mode} ${hash}`);
      if (st.isDirectory()) for (const e of fs.readdirSync(p).sort()) walk(path.join(p, e));
    };
    walk(root);
    return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
  };
  // what a rip left on disk: any .mkv or .partial under the cache and the rip folder
  const leftovers = () => {
    const out = [];
    const walk = (p) => {
      if (!fs.existsSync(p)) return;
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        const full = path.join(p, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(mkv|partial)$/i.test(e.name)) out.push(path.relative(work, full));
      }
    };
    walk(config);
    walk(ripFolder);
    return out;
  };

  // Two Blu-ray images made here (udf250pack, the packer make-test-discs.sh uses) from folders the authored set
  // has: one that keeps an AACS/ folder beside clear streams, and one whose only playlist is 30 s. Both read fine
  // and neither can be ripped by FFmpeg's Blu-ray reader, so the scan must say so instead of offering titles.
  const made = path.join(work, 'made');
  const MADE = {};
  const packer = run('sh', ['-c', 'command -v udf250pack']).code === 0;
  if (!packer) console.log('skip the made Blu-ray images: no udf250pack here (it is in docker/Dockerfile.dev-native)');
  if (packer) {
    fs.mkdirSync(made, { recursive: true });
    // the packer stores a symlink's target path rather than the file, and both folders link into bd-movie
    const pack = (rel, name, label) => {
      const copy = path.join(made, `${name}-folder`);
      const ok = run('cp', ['-rL', path.join(DISCS, rel), copy]).code === 0 && run('udf250pack', [copy, path.join(made, `${name}.iso`), label]).code === 0;
      fs.rmSync(copy, { recursive: true, force: true });
      return ok ? path.join(made, `${name}.iso`) : undefined;
    };
    MADE.aacs = pack('bd-aacs-clear', 'bd-aacs', 'BD_AACS');
    MADE.short = pack('bd-short', 'bd-short', 'BD_SHORT');
  }

  const ROOTS = ['bd-movie', 'bd-movie.iso', 'dvd-movie', 'dvd-movie.iso', 'dvd-series', 'dvd-series.iso', 'bd-aacs-clear', 'bd-short', 'bd-scrambled', 'dvd-css-scrambled'].filter((r) => fs.existsSync(path.join(DISCS, r)));
  const before = new Map(ROOTS.map((r) => [r, fingerprint(path.join(DISCS, r))]));

  try {
    for (let i = 0; ; i++) {
      try {
        if ((await api('GET', '/api/health')).ok) break;
      } catch (e) {
        if (i > 150 || child.exitCode !== null) throw new Error(`the server did not start: ${e.message}\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`);
      }
      await sleep(200);
    }
    console.log(`server ${base}, config ${config}, rip folder ${ripFolder}\n`);

    // Native backend, nothing that reaches out, a minimum that keeps the main titles of the synthetic discs
    const MIN = 50;
    await setDisc((s) => ({
      disc: { ...s.disc, enabled: true, backend: 'native', ripDirectory: ripFolder, minTitleSeconds: MIN, includeExtras: false, autoRip: false, autoTranscode: false, autoDeliver: false, autoEject: false, keepRaw: false, cd: { ...s.disc.cd, enabled: false } },
      thediscdb: { ...s.thediscdb, enabled: false },
      rexdb: { ...s.rexdb, enabled: false },
      musicbrainz: { ...s.musicbrainz, enabled: false },
      cddb: { ...s.cddb, enabled: false },
      omdb: { ...s.omdb, enabled: false },
      anidb: { ...s.anidb, enabled: false },
    }));

    // what the server says it can do
    const st = await api('GET', '/api/disc/status?refresh=1');
    say(st.backend === 'native' && st.native?.available && st.rippable?.pathSources === true && st.rippable?.drives === false, `/api/disc/status: backend ${st.backend}, native ${st.native?.available}, rippable ${JSON.stringify(st.rippable)}, MakeMKV ${st.makemkv?.available ? 'found' : 'not found'}`);
    const sys = await api('GET', '/api/system?refresh=1');
    const dn = sys.discNative;
    say(Boolean(dn?.canReadBlurayFolder && dn.canReadBlurayIso && dn.canReadDvdFolder && dn.canReadDvdIso), `/api/system discNative: BD folder ${dn?.canReadBlurayFolder}, BD image ${dn?.canReadBlurayIso}, DVD folder ${dn?.canReadDvdFolder}, DVD image ${dn?.canReadDvdIso} (${dn?.iso?.tool} ${dn?.iso?.version ?? ''})`);
    const health = (await api('GET', '/api/system/health')).filter((h) => h.source === 'Disc ripping');
    say(!health.some((h) => h.type === 'error'), `health on Native: ${health.length ? health.map((h) => `${h.type}: ${h.message}`).join(' | ') : 'no disc ripping problem'}`);

    // ---- every source: scan, titles, rip, MKV ----
    const caseFor = (rel, t) => cases.find((c) => c.rel === rel && (c.key.sourceFile ? c.key.sourceFile === t.sourceFile : c.key.sourceTitleId === t.sourceTitleId));
    const audioLangs = (c) => c.tracks.filter(([codec]) => !['h264', 'mpeg2video', 'hdmv_pgs_subtitle', 'dvd_subtitle'].includes(codec)).map(([, l]) => l);
    const subCount = (c) => c.tracks.filter(([codec]) => ['hdmv_pgs_subtitle', 'dvd_subtitle'].includes(codec)).length;
    const EXPECT = {
      'bd-movie': ['00800.mpls'],
      'bd-movie.iso': ['00800.mpls'],
      'dvd-movie': ['01', '04'],
      'dvd-movie.iso': ['01', '04'],
      'dvd-series': ['02', '03', '04', '05'],
      'dvd-series.iso': ['02', '03', '04', '05'],
      'bd-aacs-clear': ['00800.mpls'],
    };
    const keyOf = (t) => t.sourceFile ?? t.sourceTitleId;
    const checkTitles = (rel, r, want) => {
      const problems = [];
      const got = r.titles.map(keyOf);
      if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`titles ${JSON.stringify(got)} (expected ${JSON.stringify(want)})`);
      if (r.backend !== 'native') problems.push(`rip.backend ${r.backend}`);
      if (!plain(r.log).some((l) => /^Reading disc structure with the native reader \(FFmpeg\)/.test(l))) problems.push('no "Reading disc structure with the native reader" log line');
      const kind = rel.startsWith('bd') ? 'bluray' : 'dvd';
      if (r.discType !== kind) problems.push(`disc type ${r.discType}`);
      r.titles.forEach((t, i) => {
        if (t.id !== i) problems.push(`title ${keyOf(t)} has id ${t.id}, not ${i}`);
        if (kind === 'dvd' && t.sourceFile) problems.push(`DVD title ${t.sourceTitleId} has sourceFile ${t.sourceFile} (RexDB keys DVDs by index)`);
        if (kind === 'bluray' && t.sourceTitleId) problems.push(`Blu-ray title ${t.sourceFile} has sourceTitleId`);
        if (!(t.sizeBytes > 0)) problems.push(`title ${keyOf(t)} has size ${t.sizeBytes}`);
        if (!/^title_t\d\d\.mkv$/.test(t.fileName)) problems.push(`title ${keyOf(t)} file name ${t.fileName}`);
        const c = caseFor(rel, t);
        if (!c) return;
        if (t.durationSeconds !== Math.trunc(c.duration)) problems.push(`title ${keyOf(t)} lasts ${t.durationSeconds}s (expected ${Math.trunc(c.duration)})`);
        const chapters = kind === 'bluray' ? c.chapters : Math.max(1, c.chapters);
        if (t.chapters !== chapters) problems.push(`title ${keyOf(t)} has ${t.chapters} chapters (expected ${chapters})`);
        const langs = (t.audioTracks ?? []).map((a) => a.language);
        if (JSON.stringify(langs) !== JSON.stringify(audioLangs(c))) problems.push(`title ${keyOf(t)} audio ${JSON.stringify(langs)} (expected ${JSON.stringify(audioLangs(c))})`);
        if (t.subtitles.length !== subCount(c)) problems.push(`title ${keyOf(t)} lists ${t.subtitles.length} subtitles (expected ${subCount(c)})`);
      });
      return problems;
    };
    const rows = [];
    for (const rel of Object.keys(EXPECT).filter((r) => ROOTS.includes(r) && (!ONLY || r.includes(ONLY)))) {
      const row = { rel, scan: 'FAIL', rip: '-', verified: '-' };
      rows.push(row);
      const r = await open(rel);
      const scanProblems = r.status === 'ready' ? checkTitles(rel, r, EXPECT[rel]) : [`status ${r.status}: ${r.error}`];
      if (!say(!scanProblems.length, `scan ${rel}: ${r.titles.map((t) => `${t.id}=${keyOf(t)} ${t.durationSeconds}s ${t.chapters}ch [${t.audio.join(' / ')}]${t.subtitles.length ? ` {${t.subtitles.join(', ')}}` : ''}`).join('; ')}${scanProblems.length ? `\n  ${scanProblems.join('\n  ')}\n  log: ${plain(r.log).slice(-8).join('\n       ')}` : ''}`)) continue;
      row.scan = 'ok';
      const ids = r.titles.map((t) => t.id);
      const t0 = Date.now();
      await api('POST', `/api/disc/rips/${r.id}/start`, { selectedTitleIds: ids, options: { transcode: false, deliver: false, eject: false, keepRaw: false } });
      const done = await waitFor(r.id, finished);
      const logs = plain(done.log);
      if (!say(done.status === 'done' && done.files.length === ids.length, `rip ${rel}: ${done.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${done.files.length} file(s)${done.error ? `: ${done.error}` : ''}${done.status !== 'done' ? `\n  log: ${logs.slice(-12).join('\n       ')}` : ''}`)) {
        row.rip = 'FAIL';
        continue;
      }
      row.rip = 'ok';
      let verified = true;
      for (const f of done.files) {
        const t = done.titles.find((x) => x.id === f.titleId);
        const c = caseFor(rel, t);
        const problems = [];
        const final = f.finalPath ?? f.path;
        if (!final || !fs.existsSync(final)) problems.push(`no file at ${final}`);
        else if (path.dirname(final) !== done.deliveryDir || !final.startsWith(ripFolder)) problems.push(`${final} is not in the rip folder ${done.deliveryDir}`);
        if (!c) problems.push(`no ground truth for ${keyOf(t)}`);
        if (!problems.length) {
          // this title's part of the rip log, for the checks that read FFmpeg's warnings
          const from = logs.findIndex((l) => l.startsWith(`Title ${t.id}: `));
          const to = logs.findIndex((l, k) => k > from && /^Title \d+: /.test(l));
          const part = logs.slice(from, to < 0 ? undefined : to);
          const dir = path.join(work, `check-${rel}-${t.id}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.symlinkSync(final, path.join(dir, 'title_t00.mkv'));
          const res = check(c, dir, { code: 0, logs: part, last: done.progress.percent });
          problems.push(...res.problems);
          console.log(`     ${path.basename(final)}: ${res.facts.via ? `[${res.facts.via}] ` : ''}${res.facts.duration}s, ${res.facts.tracks}, ${res.facts.chapters} chapters${res.facts.captions ? `, captions ${res.facts.captions}` : ''}, A/V start ${res.facts.avStart}s, ${res.facts.decodeErrors} decode lines`);
          fs.rmSync(dir, { recursive: true, force: true });
        }
        if (!say(!problems.length, `verify ${rel} title ${t.id} (${keyOf(t)})${problems.length ? `\n  ${problems.join('\n  ')}` : ''}`)) verified = false;
      }
      const stray = leftovers().filter((l) => /\.partial$/.test(l) || l.includes('.rexarr-rip-'));
      if (!say(!stray.length, `${rel}: no .partial or work-folder file left${stray.length ? `: ${stray.join(', ')}` : ''}`)) verified = false;
      row.verified = verified ? 'ok' : 'FAIL';
      // the next disc of the same name would land on the same file names
      if (!KEEP) for (const f of done.files) fs.rmSync(f.finalPath ?? f.path, { force: true });
    }

    // ---- sources that must not rip, and one that has nothing long enough ----
    for (const [rel, want] of [
      ['bd-scrambled', /AACS-encrypted.*never decrypts/s],
      ['dvd-css-scrambled', /CSS-encrypted.*never decrypts/s],
    ]) {
      if (!ROOTS.includes(rel)) continue;
      const r = await open(rel);
      say(r.status === 'failed' && want.test(r.error ?? '') && !/could not open the disc|failed to open disc/i.test(r.error ?? ''), `refused ${rel} on Native: ${r.status}: ${r.error}`);
    }
    if (ROOTS.includes('bd-short')) {
      const r = await open('bd-short');
      say(r.status === 'ready' && r.titles.length === 0 && /none reached the 50s minimum/.test(r.scanNote ?? ''), `bd-short at ${MIN}s: ${r.titles.length} titles, note: ${r.scanNote}`);
    }
    if (MADE.aacs) {
      const r = await open(MADE.aacs);
      say(r.status === 'failed' && /cannot rip this Blu-ray image: FFmpeg's Blu-ray reader refuses an image that keeps an AACS\/ folder/.test(r.error ?? ''), `refused a decrypted Blu-ray image with AACS/ on Native: ${r.status}: ${r.error}`);
    } else if (packer) say(false, 'could not make the AACS/ image (udf250pack)');
    let shortRip;
    if (MADE.short) {
      const r = await open(MADE.short);
      shortRip = r.id;
      say(r.status === 'ready' && r.titles.length === 0 && /found 1 title\(s\), but none reached the 50s minimum/.test(r.scanNote ?? ''), `a Blu-ray image with only a 30 s playlist at ${MIN}s: ${r.status}, note: ${r.scanNote}`);
    } else if (packer) say(false, 'could not make the short image (udf250pack)');

    // ---- cancelled while FFmpeg runs: nothing final-named, no .partial, no FFmpeg left ----
    // The synthetic titles rip in well under a second, so a cancel can land after FFmpeg has already finished.
    // First try to cancel part-way through the copy (FFmpeg has reported progress, but not 100 %); when the rip
    // is quicker than that, cancel the moment FFmpeg's command line is logged, i.e. just after it started.
    for (const [rel, key] of [
      ['bd-movie', '00800.mpls'],
      ['dvd-movie.iso', '01'],
    ]) {
      if (!ROOTS.includes(rel)) continue;
      let result = null;
      for (const mode of ['mid-copy', 'at start']) {
        const r = await open(rel);
        const t = r.titles.find((x) => keyOf(x) === key);
        if (!say(r.status === 'ready' && t, `cancel ${rel} (${mode}): scanned (${r.status})`)) break;
        const pre = new Set(leftovers());
        await api('POST', `/api/disc/rips/${r.id}/start`, { selectedTitleIds: [t.id], options: { transcode: false, deliver: false, eject: false, keepRaw: false } });
        const started = await waitFor(r.id, (x) => finished(x) || x.log.some((l) => /\] ffmpeg /.test(l)), 120_000, 5);
        const until = Date.now() + 3000;
        const seen = mode === 'at start' || finished(started) ? started : await waitFor(r.id, (x) => finished(x) || x.progress.percent > 0 || Date.now() > until, 10_000, 5);
        const at = { status: seen.status, percent: Math.round(seen.progress?.percent ?? 0), ffmpeg: seen.log.some((l) => /\] ffmpeg /.test(l)) };
        await api('POST', `/api/disc/rips/${r.id}/cancel`);
        const after = await waitFor(r.id, finished, 60_000);
        await sleep(7000); // past the SIGTERM → SIGKILL grace
        const left = leftovers().filter((l) => !pre.has(l));
        const ffmpegs = run('pgrep', ['-f', `ffmpeg.*${rel}`]).out.trim();
        // too late: FFmpeg had finished, the file is whole and was kept; that says nothing about a cancel mid-rip
        const late = at.status !== 'ripping' || at.percent >= 100;
        result = { mode, at, after: after.status, left, ffmpegs, late };
        for (const l of left) fs.rmSync(path.join(work, l), { force: true });
        if (!late) break;
        console.log(`     cancel ${rel} ${mode}: FFmpeg had already finished (${at.status}, ${at.percent}%), trying again`);
      }
      if (!result) continue;
      const { mode, at, after, left, ffmpegs, late } = result;
      say(!late && after === 'cancelled' && at.ffmpeg && !left.length && !ffmpegs, `cancel ${rel} ${key} ${mode} (cancelled at ${at.status}, ${at.percent}%, FFmpeg started: ${at.ffmpeg}): ${after}, left ${JSON.stringify(left)}, FFmpeg still running: ${ffmpegs ? 'yes' : 'no'}`);
    }

    // ---- every title at no minimum length (scan only) ----
    await setDisc((s) => ({ disc: { ...s.disc, minTitleSeconds: 0 } }));
    const ALL = {
      'bd-movie': ['00800.mpls', '00801.mpls', '00810.mpls', '00811.mpls'],
      'bd-movie.iso': ['00800.mpls', '00801.mpls', '00810.mpls', '00811.mpls'],
      'dvd-movie': ['01', '02', '03', '04'],
      'dvd-movie.iso': ['01', '02', '03', '04'],
      'dvd-series': ['01', '02', '03', '04', '05'],
      'dvd-series.iso': ['01', '02', '03', '04', '05'],
    };
    for (const [rel, want] of Object.entries(ALL)) {
      if (!ROOTS.includes(rel)) continue;
      const r = await open(rel);
      const problems = r.status === 'ready' ? checkTitles(rel, r, want) : [`status ${r.status}: ${r.error}`];
      say(!problems.length, `scan ${rel} at no minimum: ${r.titles.map((t) => `${keyOf(t)} ${t.durationSeconds}s`).join(', ')}${problems.length ? `\n  ${problems.join('\n  ')}` : ''}`);
      await api('DELETE', `/api/disc/rips/${r.id}`);
    }
    if (shortRip) {
      // read again (the Discs page's "Re-read"): now the 30 s playlist is a title, and FFmpeg's three-minute floor
      // makes it one that could never be ripped
      const r = await api('POST', `/api/disc/rips/${shortRip}/scan`);
      say(r.status === 'failed' && /at least 3 minutes, and the longest here runs 30s/.test(r.error ?? ''), `a Blu-ray image with only a 30 s playlist at no minimum on Native: ${r.status}: ${r.error}`);
    }

    // ---- Auto without MakeMKV: folders and images still go to the native reader, encrypted ones say why ----
    await setDisc((s) => ({ disc: { ...s.disc, backend: 'auto', minTitleSeconds: MIN } }));
    const autoHealth = (await api('GET', '/api/system/health')).filter((h) => h.source === 'Disc ripping');
    const mkHere = (await api('GET', '/api/disc/status')).makemkv?.available;
    say(mkHere || (autoHealth.some((h) => h.type === 'warning' && /drives cannot be ripped/.test(h.message)) && !autoHealth.some((h) => h.type === 'error')), `health on Auto: ${autoHealth.map((h) => `${h.type}: ${h.message}`).join(' | ') || 'no disc ripping problem'}`);
    {
      const r = await open('dvd-series.iso');
      say(r.status === 'ready' && r.backend === 'native' && r.titles.length === 4, `Auto, dvd-series.iso: ${r.status}, backend ${r.backend}, ${r.titles.length} titles`);
      await api('DELETE', `/api/disc/rips/${r.id}`);
    }
    if (MADE.aacs && !mkHere) {
      const r = await open(MADE.aacs);
      say(r.status === 'failed' && /AACS\/ folder.*MakeMKV, which could read it, was not found/s.test(r.error ?? ''), `Auto, a Blu-ray image with AACS/ without MakeMKV: ${r.status}: ${r.error}`);
    }
    if (ROOTS.includes('bd-scrambled') && !mkHere) {
      const r = await open('bd-scrambled');
      say(r.status === 'failed' && /AACS-encrypted/.test(r.error ?? '') && /MakeMKV, which can decrypt it, was not found/.test(r.error ?? ''), `Auto, bd-scrambled without MakeMKV: ${r.status}: ${r.error}`);
    }

    console.log('\nsource            scan  rip   verified');
    for (const row of rows) console.log(`${row.rel.padEnd(18)}${row.scan.padEnd(6)}${row.rip.padEnd(6)}${row.verified}`);
  } catch (e) {
    say(false, `server e2e stopped: ${e.message}`);
  } finally {
    await stop();
  }
  for (const r of ROOTS) say(fingerprint(path.join(DISCS, r)) === before.get(r), `source ${r} byte for byte unchanged`);
  const temps = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('rexarr-rip-'));
  say(!temps.length, `no temporary rip folders left${temps.length ? `: ${temps.join(', ')}` : ''}`);
  console.log(`\nserver log: ${logFile}`);
  console.log(`${failed} failure(s)`);
  if (!KEEP && !failed) fs.rmSync(work, { recursive: true, force: true });
  return failed ? 1 : 0;
}

if (SERVER) process.exit(await serverMode());

// ---- main ---------------------------------------------------------------------------------------------

const { tools: t, from: toolsFrom } = await tools();
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-e2e-native-'));
const roots = [...new Set(cases.map((c) => c.rel))];
cases.push(...syntheticCases(work));
const before = new Map(roots.map((r) => [r, snapshot(path.join(DISCS, r))]));
const ffmpegVersion = run('ffmpeg', ['-hide_banner', '-version']).out.split('\n')[0];
console.log(`${ffmpegVersion}\ndiscs: ${DISCS}\ntools: ${toolsFrom}\nwork: ${work}\n`);

let failed = 0;
const rows = [];
const selected = cases.filter((c) => !ONLY || c.name.includes(ONLY));
for (const [i, c] of selected.entries()) {
  const outDir = path.join(work, String(i).padStart(2, '0'));
  const src = await nativeSource(c, t);
  const started = Date.now();
  const r = await rip(c, src, t, outDir);
  const { problems, facts } = check(c, outDir, r);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  rows.push({ name: c.name, ok: !problems.length, seconds, ...facts });
  if (problems.length) {
    failed++;
    console.log(`FAIL ${c.name}\n  ${problems.join('\n  ')}\n  log:\n    ${r.logs.slice(-25).join('\n    ')}`);
  } else {
    console.log(`ok   ${c.name} (${seconds}s) ${facts.via ? `[${facts.via}] ` : ''}${facts.duration}s, ${facts.tracks}, ${facts.chapters} chapters${facts.captions ? `, captions ${facts.captions}` : ''}, A/V start ${facts.avStart}s, ${facts.nonMonotonic} non-monotonic, ${facts.decodeErrors} decode lines`);
  }
  if (!KEEP) fs.rmSync(outDir, { recursive: true, force: true });
}

// --scan: every title the native readers list, by its key
if (SCAN) {
  for (const rel of ['bd-movie', 'bd-movie.iso', 'dvd-movie', 'dvd-movie.iso', 'dvd-series', 'dvd-series.iso']) {
    const container = rel.endsWith('.iso') ? 'iso' : 'folder';
    const source = `${container === 'iso' ? 'iso' : 'file'}:${path.join(DISCS, rel)}`;
    try {
      const src = await resolveNativeSource(source, { tools: t });
      const info = src.kind === 'bluray' ? await scanBluray(src, { minLengthSeconds: 0, tools: t }) : await scanDvd(src, { minLengthSeconds: 0, tools: t });
      for (const title of info.titles) {
        const outDir = path.join(work, `scan-${rel}-${title.id}`);
        const logs = [];
        let last = 0;
        const h = ripTitleNative({ src, title, outDir, tools: t, onProgress: (p) => (last = p), onLog: (l) => logs.push(l), stallTimeoutMs: 120_000 });
        const code = await h.done;
        const problems = [];
        const mkv = path.join(outDir, title.fileName);
        if (code !== 0 || !fs.existsSync(mkv)) problems.push(`rip failed (${code}): ${h.failure?.() ?? ''}`);
        else {
          // the same checks as above, by the title's key
          const key = (k) => k.sourceFile ?? `title ${k.sourceTitleId}`;
          const c = cases.find((x) => x.rel === rel && key(x.key) === key(title));
          if (c) {
            fs.renameSync(mkv, path.join(outDir, 'title_t00.mkv'));
            problems.push(...check(c, outDir, { code, logs, last }).problems);
            fs.renameSync(path.join(outDir, 'title_t00.mkv'), mkv);
          } else problems.push('no ground truth for this title');
          // the scan's track list is the MKV's: audioTracks[N] is the Nth audio track
          const streams = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', mkv]).out || '{}').streams ?? [];
          const audio = streams.filter((s) => s.codec_type === 'audio').map((s) => s.tags?.language ?? '');
          const listed = (title.audioTracks ?? []).map((a) => a.language || 'und');
          if (JSON.stringify(audio) !== JSON.stringify(listed)) problems.push(`audio tracks ${JSON.stringify(audio)}, the scan lists ${JSON.stringify(listed)}`);
          const subtitles = streams.filter((s) => s.codec_type === 'subtitle').length;
          if (subtitles !== title.subtitles.length) problems.push(`${subtitles} subtitle tracks, the scan lists ${title.subtitles.length}`);
          if (title.chapters > 1 && JSON.parse(run('ffprobe', ['-v', 'error', '-show_chapters', '-of', 'json', mkv]).out || '{}').chapters?.length !== title.chapters) problems.push(`chapter count differs from the scan's ${title.chapters}`);
        }
        if (problems.length) failed++;
        console.log(`${problems.length ? 'FAIL' : 'ok  '} scan ${rel} title ${title.id} (${title.sourceFile ?? title.sourceTitleId}, ${title.durationSeconds}s, audio ${title.audio.join(' / ')})${problems.length ? `\n  ${problems.join('\n  ')}` : ''}`);
        if (!KEEP) fs.rmSync(outDir, { recursive: true, force: true });
      }
    } catch (e) {
      console.log(`FAIL scan ${rel}: ${e.message}`);
      failed++;
    }
  }
}

// a cancelled rip leaves nothing, and does not hang
{
  const c = cases.find((x) => x.name === 'bd-movie 800 folder');
  const outDir = path.join(work, 'cancel');
  const r = await rip(c, await nativeSource(c, t), t, outDir, { cancelOnStart: true });
  const left = fs.existsSync(outDir) ? fs.readdirSync(outDir) : [];
  const ok = r.code === null && r.started && left.length === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} cancel while FFmpeg runs: done=${r.code}, FFmpeg started=${r.started}, left ${JSON.stringify(left)}`);
}

for (const r of roots) {
  const same = snapshot(path.join(DISCS, r)) === before.get(r);
  if (!same) failed++;
  console.log(`${same ? 'ok  ' : 'FAIL'} source ${r} unchanged`);
}
const leftovers = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('rexarr-rip-'));
if (leftovers.length) {
  failed++;
  console.log(`FAIL temporary folders left: ${leftovers.join(', ')}`);
}

console.log(`${selected.length} rips, ${failed} failure(s)`);
if (!KEEP) fs.rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
