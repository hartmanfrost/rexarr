import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BdPlaylist, BdStream, DvdTitleInfo, NativeRipRequest, NativeToolsInfo } from './types.js';
import {
  BLURAY_INPUT,
  ProgressReader,
  blurayRipArgs,
  blurayRipStreams,
  chaptersFfmetadata,
  clipShortfall,
  concatDurationsUs,
  concatQuote,
  concatScript,
  coversClip,
  dvdRipArgs,
  parseProbe,
  pickInputIndexes,
  pidJoin,
  isReadError,
  matroskaDuration,
  ripFailureReason,
  ripShortfall,
  ripTitleNative,
  runRipProcess,
  safeLine,
  sameLayout,
} from './rip.js';

const node = process.execPath;

function argAfter(args: string[], flag: string, nth = 0) {
  let seen = 0;
  for (let i = 0; i < args.length; i++) if (args[i] === flag && seen++ === nth) return args[i + 1];
  return undefined;
}
function maps(args: string[]) {
  return args.filter((_, i) => args[i - 1] === '-map');
}
const stream = (over: Partial<BdStream> & Pick<BdStream, 'kind' | 'pid' | 'codingType' | 'codec'>): BdStream => ({ language: '', ...over });

// The main feature of the test disc: 00800.mpls, STN as decoded from its bytes.
const STN_800: BdStream[] = [
  stream({ kind: 'video', pid: 0x1011, codingType: 0x1b, codec: 'Mpeg4' }),
  stream({ kind: 'audio', pid: 0x1100, codingType: 0x81, codec: 'AC3', language: 'eng' }),
  stream({ kind: 'audio', pid: 0x1101, codingType: 0x82, codec: 'DTS', language: 'rus' }),
  stream({ kind: 'audio', pid: 0x1102, codingType: 0x80, codec: 'LPCM', language: 'jpn' }),
  stream({ kind: 'subtitle', pid: 0x1200, codingType: 0x90, codec: 'PGS', language: 'eng' }),
  stream({ kind: 'subtitle', pid: 0x1201, codingType: 0x90, codec: 'PGS', language: 'deu' }),
];

test('the ripped streams: the first primary video, every primary audio and PG stream, nothing secondary', () => {
  const streams = [
    ...STN_800,
    stream({ kind: 'interactive', pid: 0x1400, codingType: 0x91, codec: 'IG' }),
    stream({ kind: 'audio', pid: 0x1a00, codingType: 0xa1, codec: 'AC3', language: 'eng', secondary: true }),
    stream({ kind: 'video', pid: 0x1b00, codingType: 0x1b, codec: 'Mpeg4', secondary: true }),
    stream({ kind: 'text', pid: 0x1800, codingType: 0x92, codec: 'TextST', language: 'eng' }),
  ];
  assert.deepEqual(
    blurayRipStreams(streams).map((s) => s.pid),
    STN_800.map((s) => s.pid),
  );
});

test('a Blu-ray through libbluray: playlist, PID maps in STN order, languages from the MPLS, LPCM to FLAC', () => {
  const a = blurayRipArgs({ input: 'bluray:/discs/Movie', playlist: 800, streams: STN_800, chaptersFile: '/tmp/x/chapters.ffmeta', output: '/work/title_t00.mkv.partial', containerTitle: 'Movie' });
  assert.equal(argAfter(a, '-playlist'), '800');
  assert.equal(argAfter(a, '-i'), 'bluray:/discs/Movie');
  // the demuxer is named and the protocols are limited, before the input: a clip is never probed for its format
  const input = a.indexOf('-i');
  assert.deepEqual(a.slice(input - BLURAY_INPUT.length - 2, input), [...BLURAY_INPUT, '-playlist', '800']);
  assert.equal(argAfter(a, '-f'), 'mpegts');
  assert.equal(argAfter(a, '-protocol_whitelist'), 'file,bluray');
  assert.equal(argAfter(a, '-i', 1), 'file:/tmp/x/chapters.ffmeta');
  assert.equal(argAfter(a, '-f', 1), 'ffmetadata');
  assert.deepEqual(maps(a), ['0:i:0x1011', '0:i:0x1100', '0:i:0x1101', '0:i:0x1102', '0:i:0x1200', '0:i:0x1201']);
  assert.equal(argAfter(a, '-map_chapters'), '1');
  assert.equal(argAfter(a, '-map_metadata'), '-1');
  // one codec option per output stream (no "-c copy" for FFmpeg to override), so nothing is converted by accident
  assert.equal(argAfter(a, '-c:v:0'), 'copy');
  assert.deepEqual([argAfter(a, '-c:a:0'), argAfter(a, '-c:a:1'), argAfter(a, '-c:a:2')], ['copy', 'copy', 'flac']);
  assert.deepEqual([argAfter(a, '-c:s:0'), argAfter(a, '-c:s:1')], ['copy', 'copy']);
  assert.ok(!a.includes('-c') && !a.includes('-codec'));
  assert.deepEqual([argAfter(a, '-metadata:s:a:0'), argAfter(a, '-metadata:s:a:1'), argAfter(a, '-metadata:s:a:2')], ['language=eng', 'language=rus', 'language=jpn']);
  assert.equal(argAfter(a, '-metadata:s:s:1'), 'language=ger', 'Matroska wants the bibliographic code');
  assert.deepEqual([argAfter(a, '-disposition:v:0'), argAfter(a, '-disposition:a:0'), argAfter(a, '-disposition:a:1'), argAfter(a, '-disposition:s:0')], ['default', 'default', '0', '0']);
  assert.equal(argAfter(a, '-default_mode'), 'passthrough');
  assert.equal(argAfter(a, '-metadata'), 'title=Movie');
  assert.deepEqual(a.slice(-3), ['-f', 'matroska', 'file:/work/title_t00.mkv.partial']);
  assert.ok(a.includes('-nostdin') && a.includes('-y'));
  assert.equal(argAfter(a, '-progress'), 'pipe:1');
});

test('probed indexes replace PID maps, and no chapters means none are mapped', () => {
  const a = blurayRipArgs({ input: 'bluray:/x.iso', playlist: 1, streams: STN_800.slice(0, 2), output: '/w/t.mkv.partial', inputIndexes: [0, 2] });
  assert.deepEqual(maps(a), ['0:0', '0:2']);
  assert.equal(argAfter(a, '-map_chapters'), '-1');
  assert.ok(!a.includes('ffmetadata'));
  assert.ok(!a.includes('-metadata'), 'no container title given');
});

test('clip by clip: the concat script is the input, the playlist option is not used', () => {
  const a = blurayRipArgs({ input: 'bluray:/discs/Movie', playlist: 811, streams: STN_800.slice(0, 2), output: '/w/t.mkv.partial', concatFile: '/tmp/r/clips.ffconcat', inputIndexes: [0, 1] });
  assert.deepEqual(a.slice(a.indexOf('-f'), a.indexOf('-f') + 6), ['-f', 'concat', '-safe', '0', '-i', 'file:/tmp/r/clips.ffconcat']);
  // every clip the concat demuxer opens may only be MPEG-TS, read from a file
  assert.equal(argAfter(a, '-format_whitelist'), 'concat,mpegts');
  assert.equal(argAfter(a, '-protocol_whitelist'), 'file');
  assert.ok(a.indexOf('-format_whitelist') < a.indexOf('-i'));
  assert.ok(!a.includes('-playlist'));
  assert.deepEqual(maps(a), ['0:0', '0:1']);
});

test('a DVD: the title by its number, MPEG audio copied as MP2, LPCM to FLAC, VobSub copied', () => {
  const a = dvdRipArgs({
    input: '/discs/DVD_MOVIE.iso',
    title: 4,
    audio: [
      { index: 0, codec: 'MP2', language: 'fr' },
      { index: 1, codec: 'LPCM', language: 'en', name: "Director's comments" },
      { index: 2, codec: 'AC3', language: '' },
    ],
    subtitles: [{ index: 0, language: 'de' }],
    output: '/w/title_t03.mkv.partial',
    containerTitle: 'Title 4',
  });
  const i = a.indexOf('-i');
  assert.deepEqual(a.slice(a.indexOf('-f'), a.indexOf('-f') + 6), ['-f', 'dvdvideo', '-preindex', '1', '-title', '4']);
  // the input-side codec is what makes the copy MP2; it has to come before -i
  assert.ok(a.indexOf('-c:a:0') < i && argAfter(a, '-c:a:0') === 'mp2');
  assert.equal(argAfter(a, '-i'), '/discs/DVD_MOVIE.iso', 'libdvdread gets a plain path');
  assert.deepEqual(maps(a), ['0:v:0', '0:a:0', '0:a:1', '0:a:2', '0:s:0']);
  const output = a.slice(i);
  assert.deepEqual([argAfter(output, '-c:a:0'), argAfter(output, '-c:a:1'), argAfter(output, '-c:a:2'), argAfter(output, '-c:s:0')], ['copy', 'flac', 'copy', 'copy']);
  assert.equal(argAfter(output, '-metadata:s:a:0'), 'language=fre');
  assert.deepEqual([argAfter(output, '-metadata:s:a:1'), argAfter(output, '-metadata:s:a:1', 1)], ['language=eng', "title=Director's comments"]);
  assert.equal(argAfter(output, '-metadata:s:a:2'), undefined, 'no language: whatever the IFO says stays');
  assert.equal(argAfter(output, '-metadata:s:s:0'), 'language=ger');
  assert.deepEqual([argAfter(output, '-disposition:v:0'), argAfter(output, '-disposition:a:0'), argAfter(output, '-disposition:a:1'), argAfter(output, '-disposition:s:0')], ['default', 'default', '0', '0']);
  assert.equal(argAfter(output, '-map_chapters'), '0');
  assert.deepEqual(a.slice(-3), ['-f', 'matroska', 'file:/w/title_t03.mkv.partial']);
});

test('a DVD with nothing to force keeps every input option off the streams', () => {
  const a = dvdRipArgs({ input: '/d/X', title: 1, audio: [{ index: 0, codec: 'AC3', language: 'en' }], subtitles: [], output: '/w/o.partial' });
  assert.equal(a.indexOf('-c:a:0') > a.indexOf('-i'), true);
});

test('chapters as an ffmetadata file', () => {
  assert.equal(
    chaptersFfmetadata([0, 20, 40.5], 61.25),
    [';FFMETADATA1', '', '[CHAPTER]', 'TIMEBASE=1/1000', 'START=0', 'END=20000', 'title=Chapter 01', '', '[CHAPTER]', 'TIMEBASE=1/1000', 'START=20000', 'END=40500', 'title=Chapter 02', '', '[CHAPTER]', 'TIMEBASE=1/1000', 'START=40500', 'END=61250', 'title=Chapter 03', ''].join('\n'),
  );
  // unsorted, doubled, past the end, not a number
  const text = chaptersFfmetadata([30, 0, 30, 90, NaN, -1], 60);
  assert.deepEqual(text.match(/START=\d+/g), ['START=0', 'START=30000']);
  assert.deepEqual(text.match(/END=\d+/g), ['END=30000', 'END=60000']);
  assert.equal(chaptersFfmetadata([], 100), '');
  assert.equal(chaptersFfmetadata([120], 100), '');
});

// ffprobe -show_entries ... -of json on the test disc's clip 00011 (cut from the same source as 00010 and 00012)
const CLIP_00011 = JSON.stringify({
  programs: [],
  streams: [
    { index: 0, codec_name: 'h264', codec_type: 'video', r_frame_rate: '24000/1001', id: '0x1011', start_time: '610.010000', duration: '10.009989' },
    { index: 1, codec_name: 'ac3', codec_type: 'audio', r_frame_rate: '0/0', id: '0x1100', start_time: '609.952000', duration: '10.016000' },
    { index: 2, codec_name: 'ac3', codec_type: 'audio', r_frame_rate: '0/0', id: '0x1101', start_time: '609.952000', duration: '10.016000' },
    { index: 3, codec_name: 'hdmv_pgs_subtitle', codec_type: 'subtitle', r_frame_rate: '0/0', id: '0x1200', start_time: '611.011011', duration: '8.008011' },
  ],
  format: { start_time: '609.952000', duration: '10.068000' },
});

test('ffprobe output: PIDs, start times in microseconds, one frame', () => {
  const p = parseProbe(CLIP_00011);
  assert.equal(p.startUs, 609_952_000);
  assert.deepEqual(p.streams[0], { index: 0, id: 0x1011, codec: 'h264', type: 'video', startUs: 610_010_000, durationUs: 10_009_989, frameUs: 41_708 });
  assert.equal(p.streams[3].id, 0x1200);
  assert.equal(p.streams[1].frameUs, undefined);
});

test('a TrueHD PID maps to the TrueHD stream, never to its AC-3 core; a PID not carried maps to nothing', () => {
  const probed = [
    { index: 0, id: 0x1011, codec: 'h264', type: 'video' },
    { index: 1, id: 0x1100, codec: 'truehd', type: 'audio' },
    { index: 2, id: 0x1100, codec: 'ac3', type: 'audio' },
    { index: 3, id: 0x1101, codec: 'ac3', type: 'audio' },
  ];
  const plan = [
    stream({ kind: 'video', pid: 0x1011, codingType: 0x1b, codec: 'Mpeg4' }),
    stream({ kind: 'audio', pid: 0x1100, codingType: 0x83, codec: 'TrueHD', language: 'eng' }),
    stream({ kind: 'audio', pid: 0x1101, codingType: 0x81, codec: 'AC3', language: 'eng' }),
    stream({ kind: 'subtitle', pid: 0x1200, codingType: 0x90, codec: 'PGS', language: 'eng' }),
  ];
  assert.deepEqual(pickInputIndexes(plan, probed), [0, 1, 3, undefined]);
  // the core first in the list does not change which is taken
  assert.deepEqual(pickInputIndexes(plan.slice(1, 2), [probed[2], probed[1]]), [1]);
});

test('clips with different layouts are joined by PID only when every PID is one stream of one codec', () => {
  const clip = (...s: [number, string][]) => ({ streams: s.map(([id, codec], index) => ({ index, id, codec })) });
  const plan = [stream({ kind: 'video', pid: 0x1011, codingType: 0x1b, codec: 'Mpeg4' }), stream({ kind: 'audio', pid: 0x1100, codingType: 0x81, codec: 'AC3' }), stream({ kind: 'audio', pid: 0x1101, codingType: 0x81, codec: 'AC3' })];
  // 0x1101 is not in the first clip: it is not declared (the scan would have it, the rip says it is left out)
  assert.deepEqual(pidJoin(plan, [clip([0x1011, 'h264'], [0x1100, 'ac3']), clip([0x1011, 'h264'], [0x1100, 'ac3'], [0x1101, 'ac3'], [0x1200, 'hdmv_pgs_subtitle'])]), { ids: [0x1011, 0x1100] });
  assert.match((pidJoin(plan, [clip([0x1011, 'h264'], [0x1100, 'truehd'], [0x1100, 'ac3'])]) as { why: string }).why, /TrueHD/);
  assert.match((pidJoin(plan, [clip([0x1011, 'h264'], [0x1100, 'ac3']), clip([0x1011, 'h264'], [0x1100, 'eac3'])]) as { why: string }).why, /changes codec.*ac3, eac3/);
});

test('clips are joined by index only when they carry the same streams in the same order', () => {
  const a = parseProbe(CLIP_00011);
  const b = parseProbe(CLIP_00011);
  assert.equal(sameLayout(a, b), true);
  b.streams = [b.streams[0], b.streams[2], b.streams[1], b.streams[3]];
  assert.equal(sameLayout(a, b), false);
});

test('a play item covers its clip when IN and OUT are at the clip ends, within half a frame', () => {
  const clip = parseProbe(CLIP_00011);
  // 00810's second item: IN 610.01, OUT 620.02 (45 kHz)
  assert.equal(coversClip({ inTime: 27_450_450, outTime: 27_900_900 }, clip), true);
  assert.equal(coversClip({ inTime: 27_450_450 + 45_000, outTime: 27_900_900 }, clip), false, 'starts a second in');
  assert.equal(coversClip({ inTime: 27_450_450, outTime: 27_900_900 - 4_500 }, clip), false, 'ends 0.1 s early');
  assert.equal(coversClip({ inTime: 27_450_450, outTime: 27_900_900 }, { streams: [] }), false, 'no video, no telling');
});

test('concat durations put every clip where the MPLS has it', () => {
  // 00810: three clips cut from one source, each starting with audio 58 / 52 ms before its first frame
  assert.deepEqual(
    concatDurationsUs([
      { inTime: 27_000_000, outTime: 27_450_450, startUs: 600_000_000 },
      { inTime: 27_450_450, outTime: 27_900_900, startUs: 609_952_000 },
      { inTime: 27_900_900, outTime: 28_351_350, startUs: 619_968_000 },
    ]),
    [9_952_000, 10_016_000, 10_010_000],
  );
  // 00811: seamless branching, 00010 + 00013 (its own timeline from 600 s) + 00012
  assert.deepEqual(
    concatDurationsUs([
      { inTime: 27_000_000, outTime: 27_450_450, startUs: 600_000_000 },
      { inTime: 27_000_000, outTime: 27_315_315, startUs: 600_000_000 },
      { inTime: 27_900_900, outTime: 28_351_350, startUs: 619_968_000 },
    ]),
    [10_010_000, 6_955_000, 10_010_000],
  );
  // the obfuscation loop: one clip forty times, each exactly its length
  assert.deepEqual(concatDurationsUs(Array.from({ length: 3 }, () => ({ inTime: 27_000_000, outTime: 27_225_225, startUs: 600_000_000 }))), [5_005_000, 5_005_000, 5_005_000]);
});

test('the concat script: quoted paths, durations, and streams declared by PID when asked', () => {
  assert.equal(concatQuote("/discs/Director's Cut/BDMV/STREAM/00001.m2ts"), "'/discs/Director'\\''s Cut/BDMV/STREAM/00001.m2ts'");
  assert.throws(() => concatQuote('/a\nb'), /line break/);
  assert.equal(
    concatScript([
      { path: '/d/BDMV/STREAM/00010.m2ts', durationUs: 9_952_000 },
      { path: '/d/BDMV/STREAM/00011.m2ts', durationUs: 10_016_000 },
    ]),
    "ffconcat version 1.0\nfile 'file:/d/BDMV/STREAM/00010.m2ts'\nduration 9.952000\nfile 'file:/d/BDMV/STREAM/00011.m2ts'\nduration 10.016000\n",
  );
  assert.equal(concatScript([{ path: '/d/a.m2ts', durationUs: 1 }], [4113, 4352]), "ffconcat version 1.0\nstream\nexact_stream_id 4113\nstream\nexact_stream_id 4352\nfile 'file:/d/a.m2ts'\nduration 0.000001\n");
});

test('failures in words, and never in the words that make the disc manager retry', () => {
  assert.match(ripFailureReason(1, null, ['aacs.c:121: No usable AACS libraries found!', '[bluray @ 0x1] Media stream encrypted with AACS, install and configure libaacs', 'bluray:/x.iso: Input/output error']), /AACS folder/);
  assert.match(ripFailureReason(1, null, ['[bluray @ 0x1] 0 usable playlists:', 'bluray:/x.iso: Input/output error']), /at least three minutes/);
  assert.match(ripFailureReason(1, null, ['[dvdvideo @ 0x1] Title 9 not found']), /no title 9/);
  assert.equal(ripFailureReason(234, null, ['libdvdnav: Couldn\'t find device name.', 'Conversion failed!']), 'FFmpeg exited with code 234: Conversion failed!');
  assert.equal(ripFailureReason(null, 'SIGKILL', []), 'FFmpeg was killed (SIGKILL)');
  assert.equal(safeLine('Failed to open disc, could not open the disc'), 'could not read disc, could not read the disc');
});

test('progress: out_time against the duration, and only real movement counts as activity', () => {
  const p = new ProgressReader(200);
  assert.deepEqual(p.line('out_time_us=N/A'), { moved: false });
  assert.deepEqual(p.line('out_time_us=50000000'), { moved: true });
  assert.deepEqual(p.line('total_size=1000'), { moved: true });
  assert.deepEqual(p.line('progress=continue'), { moved: false, report: 25 });
  assert.deepEqual(p.line('out_time_us=50000000'), { moved: false }, 'the same time again is not progress');
  assert.deepEqual(p.line('total_size=1000'), { moved: false });
  p.line('out_time_us=250000000');
  assert.equal(p.line('progress=continue').report, 99.9, 'never 100 before the end');
  assert.equal(p.line('progress=end').report, 100);
  assert.equal(p.outSeconds, 250);
});

// ---- the process ----

test('a rip is whole only when it reached the end, within a few seconds', () => {
  assert.equal(ripShortfall(99.965, 100), null);
  assert.equal(ripShortfall(95.5, 100), null, 'five seconds of slack');
  assert.match(ripShortfall(93, 100) ?? '', /stopped at 0:01:33 of 0:01:40/, 'a 7 % short rip was taken as whole before');
  assert.match(ripShortfall(14.4, 50) ?? '', /stopped at/, 'a short title is checked too');
  assert.equal(ripShortfall(7150, 7200), null, '1 % of a two-hour film');
  assert.match(ripShortfall(7000, 7200) ?? '', /stopped at/);
  assert.match(ripShortfall(undefined, 100) ?? '', /without saying how far/);
  assert.equal(ripShortfall(undefined, 0), null, 'no length known, nothing to compare');
  assert.equal(ripShortfall(26.905, 27.027), null, "libbluray's seamless-branching correction");
});

test('how long an MKV runs, from its Segment Info', () => {
  const el = (id: number[], data: Buffer) => Buffer.concat([Buffer.from(id), Buffer.from([0x80 | data.length]), data]);
  const double = (v: number) => {
    const b = Buffer.alloc(8);
    b.writeDoubleBE(v);
    return b;
  };
  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x82, 0x88, ...Buffer.from('matroska')]));
  const seekHead = el([0x11, 0x4d, 0x9b, 0x74], Buffer.alloc(4));
  const info = (duration: Buffer) => el([0x15, 0x49, 0xa9, 0x66], Buffer.concat([el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), el([0x44, 0x89], duration)]));
  // a Segment of unknown size, as FFmpeg starts one, then a SeekHead and the Info
  const segment = (...parts: Buffer[]) => Buffer.concat([Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), ...parts]);
  assert.equal(matroskaDuration(Buffer.concat([ebml, segment(seekHead, info(double(62011)))])), 62.011);
  const float = Buffer.alloc(4);
  float.writeFloatBE(30030);
  assert.ok(Math.abs(matroskaDuration(Buffer.concat([ebml, segment(info(float))]))! - 30.03) < 0.001);
  const cluster = el([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(2));
  assert.equal(matroskaDuration(Buffer.concat([ebml, segment(seekHead, cluster, info(double(1)))])), undefined, 'no Info before the first Cluster');
  assert.equal(matroskaDuration(Buffer.from('matroska')), undefined);
  assert.equal(matroskaDuration(Buffer.concat([ebml, segment(seekHead)])), undefined);
});

test('a clip that ends well before its play item does is found before the rip', () => {
  const clip = (startS: number, durationS: number) => ({ streams: [{ index: 0, type: 'video', startUs: startS * 1e6, durationUs: durationS * 1e6, frameUs: 41_708 }] });
  const item = { inTime: 600 * 45000, outTime: 660 * 45000 };
  assert.equal(clipShortfall(item, clip(600, 60)), null);
  assert.equal(clipShortfall(item, clip(600, 56)), null, 'within the margin');
  assert.match(clipShortfall(item, clip(600, 30)) ?? '', /ends 0:00:30 before/);
  // a play item that starts inside the clip is not compared
  assert.equal(clipShortfall({ inTime: 630 * 45000, outTime: 700 * 45000 }, clip(600, 60)), null);
});

test('lines that say the input could not be read', () => {
  for (const l of ['[in#0/concat @ 0x1] Error during demuxing: Input/output error', 'file:/x.m2ts: Stale file handle', 'Error reading: EIO']) assert.equal(isReadError(l), true, l);
  for (const l of ['[mpegts @ 0x1] PES packet size mismatch', 'Packet corrupt (stream = 1, dts = 5)', 'Non-monotonic DTS; previous: 1, current: 0']) assert.equal(isReadError(l), false, l);
});

/** A stand-in for FFmpeg: writes its last argument (file:<path>) and behaves as `mode` says. */
function fakeFfmpeg(mode: 'ok' | 'fail' | 'hang' | 'short' | 'empty' | 'nearly' | 'silent' | 'ioerror'): string[] {
  const script = `
    const out = process.argv[process.argv.length - 1].replace(/^file:/, '');
    const mode = ${JSON.stringify(mode)};
    if (mode !== 'empty') require('fs').writeFileSync(out, 'matroska');
    else require('fs').writeFileSync(out, '');
    if (mode === 'fail') { process.stderr.write('[mpegts] something\\nbluray:/x: Input/output error\\n'); process.exit(1); }
    if (mode === 'hang') { console.log('out_time_us=1000000'); console.log('progress=continue'); setTimeout(() => {}, 600000); }
    else if (mode === 'silent') console.log('progress=end');
    else {
      if (mode === 'ioerror') process.stderr.write('[in#0/concat @ 0x1] Error during demuxing: Input/output error\\n');
      console.log('out_time_us=' + (mode === 'short' ? 10e6 : mode === 'nearly' ? 93e6 : 100e6));
      console.log('progress=end');
    }
  `;
  return ['-e', script, '--', `file:placeholder`];
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-riptest-'));
}

function runFake(mode: Parameters<typeof fakeFfmpeg>[0], dir: string, over: { stallTimeoutMs?: number; signal?: AbortSignal } = {}) {
  const final = path.join(dir, 'title_t00.mkv');
  const partial = `${final}.partial`;
  const args = fakeFfmpeg(mode);
  args[args.length - 1] = `file:${partial}`;
  const logs: string[] = [];
  const progress: number[] = [];
  const h = runRipProcess({ cmd: node, args, partial, final, durationSeconds: 100, step: 'Copying', stallTimeoutMs: over.stallTimeoutMs ?? 60_000, checkEveryMs: 50, onProgress: (p) => progress.push(p), onLog: (l) => logs.push(l), signal: over.signal });
  return { h, final, partial, logs, progress };
}

test('a whole rip is renamed from .partial; a failed one leaves nothing', async () => {
  const dir = tmp();
  try {
    const ok = runFake('ok', dir);
    assert.equal(await ok.h.done, 0);
    assert.equal(fs.existsSync(ok.final), true);
    assert.equal(fs.existsSync(ok.partial), false);
    assert.equal(ok.progress.at(-1), 100);
    fs.rmSync(ok.final);

    const bad = runFake('fail', dir);
    assert.equal(await bad.h.done, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(bad.h.failure?.(), 'FFmpeg exited with code 1: bluray:/x: Input/output error');

    const empty = runFake('empty', dir);
    assert.equal(await empty.h.done, -1);
    assert.match(empty.h.failure?.() ?? '', /wrote nothing/);
    const short = runFake('short', dir);
    assert.equal(await short.h.done, -1);
    assert.match(short.h.failure?.() ?? '', /stopped at 0:00:10 of 0:01:40/);
    assert.deepEqual(fs.readdirSync(dir), []);

    // exit 0 is not enough: 93 % of the title, no progress at all, or an I/O error on the way all leave nothing
    const nearly = runFake('nearly', dir);
    assert.equal(await nearly.h.done, -1);
    assert.match(nearly.h.failure?.() ?? '', /stopped at 0:01:33 of 0:01:40/);
    const silent = runFake('silent', dir);
    assert.equal(await silent.h.done, -1);
    assert.match(silent.h.failure?.() ?? '', /without saying how far/);
    const io = runFake('ioerror', dir);
    assert.equal(await io.h.done, -1);
    assert.match(io.h.failure?.() ?? '', /could not be read \(.*Input\/output error\)/);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rip that stops making progress is stopped, and one that is cancelled is too', async () => {
  const dir = tmp();
  try {
    const stall = runFake('hang', dir, { stallTimeoutMs: 300 });
    assert.equal(await stall.h.done, -1);
    assert.match(stall.h.failure?.() ?? '', /no progress/);
    assert.deepEqual(fs.readdirSync(dir), []);

    const ac = new AbortController();
    const cancel = runFake('hang', dir, { signal: ac.signal });
    setTimeout(() => ac.abort(), 300);
    assert.equal(await cancel.h.done, null);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const TOOLS = (ffmpeg: string): NativeToolsInfo => ({
  available: true,
  ffmpeg: { available: true, path: ffmpeg, major: 7, bluray: true, dvdvideo: true, flac: true },
  ffprobe: { available: true, path: 'ffprobe' },
  lsdvd: { available: false, path: 'lsdvd' },
  iso: { available: false, path: '7z' },
  canReadBlurayFolder: true,
  canReadBlurayIso: false,
  canReadDvdFolder: true,
  canReadDvdIso: true,
  missing: [],
  checkedAt: new Date(0).toISOString(),
});

const DVD_T6: DvdTitleInfo = {
  number: 6,
  vts: 2,
  durationSeconds: 100,
  chapters: 3,
  angles: 1,
  width: 720,
  height: 576,
  frameRate: '25',
  videoCodec: 'Mpeg2',
  audio: [{ index: 0, codec: 'AC3', language: 'en' }],
  subtitles: [],
  sizeBytes: 1,
  reader: 'ffprobe',
};

test('a DVD title is ripped by its own number, not by its place in the list', async () => {
  const dir = tmp();
  try {
    // an executable stand-in for FFmpeg that records its arguments
    const bin = path.join(dir, 'ffmpeg');
    fs.writeFileSync(bin, `#!${node}\nconst fs = require('fs'); fs.writeFileSync(${JSON.stringify(path.join(dir, 'args.json'))}, JSON.stringify(process.argv.slice(2))); fs.writeFileSync(process.argv.at(-1).replace(/^file:/, ''), 'mkv'); console.log('out_time_us=100000000'); console.log('progress=end');\n`);
    fs.chmodSync(bin, 0o755);
    const out = path.join(dir, 'work');
    const asked: number[] = [];
    const req: NativeRipRequest = {
      src: { kind: 'dvd', container: 'iso', path: '/discs/SERIES.iso', source: 'iso:/discs/SERIES.iso' },
      title: { id: 4, name: 'Title 6', fileName: 'title_t04.mkv', durationSeconds: 100, sourceTitleId: '06' },
      outDir: out,
      tools: TOOLS(bin),
      onProgress: () => undefined,
      onLog: () => undefined,
      stallTimeoutMs: 60_000,
    };
    const h = ripTitleNative(req, {
      readDvdTitle: async (_src, n) => (asked.push(n), DVD_T6),
      readBlurayPlaylist: async () => assert.fail('not a Blu-ray') as never,
    });
    assert.equal(await h.done, 0);
    assert.deepEqual(asked, [6]);
    assert.equal(argAfter(JSON.parse(fs.readFileSync(path.join(dir, 'args.json'), 'utf8')), '-title'), '6');
    assert.deepEqual(fs.readdirSync(out), ['title_t04.mkv']);

    // no key, no rip: the id is display order only
    const none = ripTitleNative({ ...req, title: { ...req.title, sourceTitleId: undefined } }, { readDvdTitle: async () => DVD_T6, readBlurayPlaylist: async () => ({}) as BdPlaylist });
    assert.equal(await none.done, -1);
    assert.match(none.failure?.() ?? '', /no DVD title number/);

    // never into the source
    const into = ripTitleNative({ ...req, src: { kind: 'dvd', container: 'folder', path: dir, source: `file:${dir}` } }, { readDvdTitle: async () => DVD_T6, readBlurayPlaylist: async () => ({}) as BdPlaylist });
    assert.equal(await into.done, -1);
    assert.match(into.failure?.() ?? '', /inside the disc folder/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a rip cancelled while it is being prepared never starts FFmpeg', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = ripTitleNative(
    {
      src: { kind: 'dvd', container: 'iso', path: '/discs/X.iso', source: 'iso:/discs/X.iso' },
      title: { id: 0, name: 'Title 1', fileName: 'title_t00.mkv', durationSeconds: 100, sourceTitleId: '01' },
      outDir: path.join(os.tmpdir(), 'rexarr-riptest-never'),
      tools: TOOLS('/nonexistent/ffmpeg'),
      onProgress: () => undefined,
      onLog: () => undefined,
      stallTimeoutMs: 60_000,
    },
    { readDvdTitle: async () => (await gate, DVD_T6), readBlurayPlaylist: async () => ({}) as BdPlaylist },
  );
  setTimeout(() => {
    h.cancel();
    release();
  }, 50);
  assert.equal(await h.done, null);
  assert.equal(h.process, undefined);
  fs.rmSync(path.join(os.tmpdir(), 'rexarr-riptest-never'), { recursive: true, force: true });
});
