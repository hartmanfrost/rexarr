import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDiscInfo } from '../makemkv.js';
import { CODEC } from './model.js';
import type { BdClipInfo, BdPlayItem, BdPlaylist, BdStream, NativeSource, NativeToolsInfo } from './types.js';
import {
  blurayTitle,
  choosePlaylists,
  discNameFromMeta,
  droppedMessages,
  isoClipSizes,
  leftOutMessage,
  missingClip,
  playlistKey,
  playlistLoop,
  playlistSizeBytes,
  readBlurayPlaylist,
  rippedStreams,
  scanBluray,
  scanSummary,
  withClipLanguages,
} from './bluray.js';
import { blurayRipArgs, blurayRipStreams } from './rip.js';

// ---- building playlists like the ones on the synthetic test disc ------------------------------------------

const TICKS = 45000;

function item(clip: string, inS: number, outS: number, connectionCondition = 1): BdPlayItem {
  return { clip, codecId: 'M2TS', inTime: Math.round(inS * TICKS), outTime: Math.round(outS * TICKS), connectionCondition, stcId: 0 };
}

function stream(kind: BdStream['kind'], pid: number, codingType: number, codec: string, language = '', extra: Partial<BdStream> = {}): BdStream {
  return { kind, pid, codingType, codec, language, ...extra };
}

const VIDEO = stream('video', 0x1011, 0x1b, CODEC.h264, '', { resolution: '1920x1080', frameRate: '23.976', videoFormat: 6, frameRateCode: 1 });
const ac3 = (pid: number, language: string, channels: number) => stream('audio', pid, 0x81, CODEC.ac3, language, { channels, sampleRate: 48000 });
const pgs = (pid: number, language: string) => stream('subtitle', pid, 0x90, CODEC.pgs, language);

function playlist(number: number, playItems: BdPlayItem[], streams: BdStream[], chapters: number[] = [0]): BdPlaylist {
  const durationSeconds = playItems.reduce((sum, i) => sum + (i.outTime - i.inTime) / TICKS, 0);
  return { file: `${String(number).padStart(5, '0')}.mpls`, number, playItems, streams, marks: chapters.map((c) => ({ type: 1, playItem: 0, time: Math.round(c * TICKS) })), durationSeconds, chapters };
}

/** The STN of the main feature: H.264, AC-3 5.1 eng, DTS 5.1 rus, LPCM stereo jpn, PGS eng + rus. */
const FEATURE_STREAMS = [
  VIDEO,
  ac3(0x1100, 'eng', 6),
  stream('audio', 0x1101, 0x82, CODEC.dts, 'rus', { channels: 6, sampleRate: 48000 }),
  stream('audio', 0x1102, 0x80, CODEC.lpcm, 'jpn', { channels: 2, sampleRate: 48000 }),
  pgs(0x1200, 'eng'),
  pgs(0x1201, 'rus'),
];
const EXTRA_STREAMS = [VIDEO, ac3(0x1100, 'eng', 2), ac3(0x1101, 'jpn', 2), pgs(0x1200, 'eng')];

/** The playlists of the test disc (GROUND_TRUTH.md), in the readdir order a folder may give them in. */
function testDisc(): BdPlaylist[] {
  const feature = [item('00000', 600, 790.023156)];
  return [
    playlist(820, Array.from({ length: 40 }, () => item('00020', 600, 605.005)), [VIDEO, ac3(0x1100, 'eng', 2)], Array.from({ length: 40 }, (_, i) => i * 5.005)),
    playlist(801, [item('00001', 600, 630.03)], [VIDEO, ac3(0x1100, 'eng', 2)]),
    playlist(803, feature, FEATURE_STREAMS, [0]),
    playlist(800, feature, FEATURE_STREAMS, Array.from({ length: 10 }, (_, i) => i * 20)),
    playlist(811, [item('00010', 600, 610.01), item('00013', 600, 607.007, 5), item('00012', 620.02, 630.03, 5)], EXTRA_STREAMS, [0, 10.01, 17.017]),
    playlist(802, feature, FEATURE_STREAMS, Array.from({ length: 10 }, (_, i) => i * 20)),
    playlist(810, [item('00010', 600, 610.01), item('00011', 610.01, 620.02, 6), item('00012', 620.02, 630.03, 6)], EXTRA_STREAMS),
  ];
}

const numbers = (pls: BdPlaylist[]) => pls.map((p) => p.number);

// ---- choosing titles --------------------------------------------------------------------------------------

test('the test disc gives the titles of the ground truth, in playlist order, with no minimum', () => {
  const choice = choosePlaylists(testDisc(), 0);
  assert.deepEqual(numbers(choice.kept), [800, 801, 810, 811]);
  assert.deepEqual(choice.dropped, [
    { file: '00802.mpls', reason: 'duplicate', detail: '00800.mpls' },
    // the same play item with other marks: libbluray keeps it, the play-item rule does not
    { file: '00803.mpls', reason: 'duplicate', detail: '00800.mpls' },
    { file: '00820.mpls', reason: 'loop', detail: 'clip 00020 40 times, 0:05 of distinct content in 3:20' },
  ]);
});

test('at a 60 s minimum only the feature is left, and the longer loop is still dropped as a loop', () => {
  const choice = choosePlaylists(testDisc(), 60);
  assert.deepEqual(numbers(choice.kept), [800]);
  const reasons = Object.fromEntries(choice.dropped.map((d) => [d.file, d.reason]));
  assert.deepEqual(reasons, { '00801.mpls': 'short', '00802.mpls': 'duplicate', '00803.mpls': 'duplicate', '00810.mpls': 'short', '00811.mpls': 'short', '00820.mpls': 'loop' });
});

test('the minimum compares whole seconds, as the duration downstream does', () => {
  const pl = playlist(1, [item('00001', 0, 59.97)], [VIDEO]);
  assert.equal(choosePlaylists([pl], 60).kept.length, 0);
  assert.equal(choosePlaylists([pl], 59).kept.length, 1);
  // nothing to play is no title, even with no minimum
  assert.deepEqual(choosePlaylists([playlist(2, [], [VIDEO])], 0).dropped, [{ file: '00002.mpls', reason: 'short', detail: '0:00' }]);
});

test('a playlist per audio language over the same clips is kept once per language', () => {
  const feature = [item('00000', 600, 790.023156)];
  const fr = playlist(801, feature, [VIDEO, ac3(0x1100, 'fre', 6)]);
  const en = playlist(800, feature, [VIDEO, ac3(0x1100, 'eng', 6)]);
  assert.deepEqual(numbers(choosePlaylists([fr, en], 0).kept), [800, 801]);
  // streams the rip does not map do not tell two playlists apart
  const withMenu = playlist(802, feature, [VIDEO, ac3(0x1100, 'eng', 6), stream('interactive', 0x1400, 0x91, CODEC.ig, 'eng')]);
  assert.equal(playlistKey(withMenu), playlistKey(en));
});

test('a play-all with the same opening before every episode is not a loop; a shuffled one-clip loop is', () => {
  const op = () => item('00010', 600, 690); // the 90 s opening, the same every time
  const playAll = playlist(900, [op(), item('00001', 600, 1900), op(), item('00002', 600, 1900), op(), item('00003', 600, 1900), op(), item('00004', 600, 1900)], [VIDEO]);
  assert.equal(playlistLoop(playAll), null);
  assert.deepEqual(numbers(choosePlaylists([playAll], 0).kept), [900]);

  // the same clip at shifting IN/OUT: no two items identical, still five seconds played forty times
  const shuffled = playlist(901, Array.from({ length: 40 }, (_, i) => item('00030', 600 + (i % 4) * 0.5, 605 + (i % 4) * 0.5)), [VIDEO]);
  assert.equal(playlistLoop(shuffled)?.times, 40);
  assert.equal(choosePlaylists([shuffled], 0).dropped[0].reason, 'loop');

  // a clip cut into consecutive pieces is played once, however many items it takes
  const pieces = playlist(902, [item('00040', 600, 700), item('00040', 700, 800), item('00040', 800, 900)], [VIDEO]);
  assert.equal(playlistLoop(pieces), null);
});

test('a playlist without primary video is no title', () => {
  const audioOnly = playlist(1, [item('00001', 0, 3600)], [ac3(0x1100, 'eng', 6)]);
  const pip = playlist(2, [item('00002', 0, 3600)], [stream('video', 0x1b00, 0x1b, CODEC.h264, '', { secondary: true })]);
  const mvcOnly = playlist(3, [item('00003', 0, 3600)], [stream('video', 0x1012, 0x20, CODEC.mvc)]);
  const choice = choosePlaylists([audioOnly, pip, mvcOnly], 0);
  assert.equal(choice.kept.length, 0);
  assert.deepEqual(
    choice.dropped.map((d) => d.reason),
    ['no-video', 'no-video', 'no-video'],
  );
});

test('the rip maps the first primary video, every primary audio and every PG stream, in STN order', () => {
  const streams = [
    VIDEO,
    stream('video', 0x1012, 0x20, CODEC.mvc),
    ac3(0x1100, 'eng', 6),
    pgs(0x1200, 'eng'),
    stream('interactive', 0x1400, 0x91, CODEC.ig, 'eng'),
    stream('text', 0x1800, 0x92, CODEC.textst, 'eng'),
    stream('audio', 0x1a00, 0xa1, '0xA1', 'eng', { secondary: true }),
    stream('video', 0x1b00, 0x1b, CODEC.h264, '', { secondary: true }),
    ac3(0x1101, 'ger', 2),
  ];
  assert.deepEqual(
    rippedStreams({ streams }).map((s) => s.pid),
    [0x1011, 0x1100, 0x1200, 0x1101],
  );
  assert.equal(
    leftOutMessage(playlist(800, [item('00000', 0, 10)], streams)),
    '00800.mpls: not ripped: the 3D (MVC) view 0x1012, interactive graphics (menus) 0x1400 eng, text subtitles (TextST) 0x1800 eng, secondary audio 0x1A00 eng, secondary video 0x1B00',
  );
  assert.equal(leftOutMessage(playlist(801, [item('00001', 0, 10)], [VIDEO, ac3(0x1100, 'eng', 2)])), null);
});

// ---- one title --------------------------------------------------------------------------------------------

function clpi(clip: string, startS: number, endS: number, extra: Partial<BdClipInfo> = {}): BdClipInfo {
  return { clip, sequences: [{ stcId: 0, start: Math.round(startS * TICKS), end: Math.round(endS * TICKS) }], streams: [], ...extra };
}

test('a title reads exactly like the one MakeMKV would list', () => {
  const pl = testDisc().find((p) => p.number === 800)!;
  const t = blurayTitle(pl, 0, { discName: 'BD_MOVIE', clipSizes: new Map([['00000', 116_000_000]]), clipInfo: new Map([['00000', clpi('00000', 600, 790.023156)]]) });
  assert.deepEqual(t, {
    id: 0,
    name: 'BD_MOVIE',
    durationSeconds: 190,
    sizeBytes: 116_000_000,
    chapters: 10,
    fileName: 'title_t00.mkv',
    sourceFile: '00800.mpls',
    videoCodec: 'Mpeg4',
    resolution: '1920x1080',
    frameRate: '23.976',
    audio: ['AC3 6ch eng', 'DTS 6ch rus', 'LPCM 2ch jpn'],
    audioTracks: [
      { index: 0, codec: 'AC3', language: 'eng', languageName: 'English', channels: 6, bitrateKbps: undefined, name: undefined, lossless: false, label: 'English · AC3 5.1' },
      { index: 1, codec: 'DTS', language: 'rus', languageName: 'Russian', channels: 6, bitrateKbps: undefined, name: undefined, lossless: false, label: 'Russian · DTS 5.1' },
      { index: 2, codec: 'LPCM', language: 'jpn', languageName: 'Japanese', channels: 2, bitrateKbps: undefined, name: undefined, lossless: true, label: 'Japanese · LPCM Stereo' },
    ],
    subtitles: ['PGS eng', 'PGS rus'],
  });

  // the same fields, and the same audio track fields, as MakeMKV's own scan produces
  const made = parseDiscInfo(
    [
      'CINFO:1,6209,"Blu-ray disc"',
      'TINFO:0,2,0,"BD_MOVIE"',
      'TINFO:0,8,0,"10"',
      'TINFO:0,9,0,"0:03:10"',
      'TINFO:0,11,0,"116000000"',
      'TINFO:0,16,0,"00800.mpls"',
      'TINFO:0,27,0,"title_t00.mkv"',
      'SINFO:0,0,1,6201,"Video"',
      'SINFO:0,0,6,0,"Mpeg4"',
      'SINFO:0,0,19,0,"1920x1080"',
      'SINFO:0,0,21,0,"23.976 (24000/1001)"',
      'SINFO:0,1,1,6202,"Audio"',
      'SINFO:0,1,3,0,"eng"',
      'SINFO:0,1,4,0,"English"',
      'SINFO:0,1,6,0,"AC3"',
      'SINFO:0,1,14,0,"6"',
      'SINFO:0,1,40,0,"5.1"',
      'SINFO:0,2,1,6203,"Subtitles"',
      'SINFO:0,2,3,0,"eng"',
      'SINFO:0,2,6,0,"PGS"',
    ].join('\n'),
  ).titles[0];
  for (const key of Object.keys(t)) assert.ok(key in made || key === 'sourceTitleId', `MakeMKV's title has no ${key}`);
  assert.deepEqual(Object.keys(t.audioTracks![0]).sort(), Object.keys(made.audioTracks![0]).sort());
  assert.equal(t.audio[0], made.audio[0]);
  assert.equal(t.subtitles[0], made.subtitles[0]);
  assert.equal(t.audioTracks![0].label, made.audioTracks![0].label);
});

test('playlists that list the same streams in another order are one title', () => {
  const feature = [item('00000', 600, 790.023156)];
  const a = playlist(800, feature, [VIDEO, ac3(0x1100, 'eng', 6), ac3(0x1101, 'fre', 6)]);
  const b = playlist(801, feature, [VIDEO, ac3(0x1101, 'fre', 6), ac3(0x1100, 'eng', 6)]);
  const choice = choosePlaylists([b, a], 0);
  assert.deepEqual(numbers(choice.kept), [800]);
  assert.deepEqual(choice.dropped, [{ file: '00801.mpls', reason: 'duplicate', detail: '00800.mpls' }]);
});

test('a language the STN leaves blank comes from the clip, in the title and in the rip alike', () => {
  const pl = playlist(5, [item('00005', 600, 660)], [VIDEO, ac3(0x1100, '', 6), pgs(0x1200, '')]);
  const info = clpi('00005', 600, 660, { streams: [ac3(0x1100, 'ger', 6), pgs(0x1200, 'ger')] });
  const t = blurayTitle(pl, 0, { clipSizes: new Map([['00005', 1000]]), clipInfo: new Map([['00005', info]]) });
  assert.deepEqual(
    t.audioTracks!.map((a) => a.language),
    ['ger'],
  );
  assert.deepEqual(t.subtitles, ['PGS ger']);
  const args = blurayRipArgs({ input: 'bluray:/d', playlist: 5, streams: blurayRipStreams(withClipLanguages(pl.streams, info)), output: '/o/x.partial' });
  assert.deepEqual(
    args.filter((a) => a.startsWith('language=')),
    ['language=ger', 'language=ger'],
  );
  // what the STN does say stands, and a clip that says nothing changes nothing
  assert.equal(withClipLanguages([ac3(0x1100, 'eng', 6)], info)[0].language, 'eng');
  assert.deepEqual(withClipLanguages(pl.streams, undefined), pl.streams);
});

test('a title without a disc name is named after its playlist, and the CLPI fills in what the STN leaves out', () => {
  const pl = playlist(5, [item('00005', 600, 660)], [stream('video', 0x1011, 0xea, CODEC.vc1), stream('audio', 0x1100, 0x83, CODEC.truehd, 'eng')]);
  const info = clpi('00005', 600, 660, {
    streams: [stream('video', 0x1011, 0xea, CODEC.vc1, '', { resolution: '1920x1080', frameRate: '24' }), stream('audio', 0x1100, 0x83, CODEC.truehd, 'eng', { channels: 8 })],
  });
  const t = blurayTitle(pl, 3, { clipSizes: new Map([['00005', 1000]]), clipInfo: new Map([['00005', info]]) });
  assert.equal(t.name, 'Playlist 00005');
  assert.equal(t.fileName, 'title_t03.mkv');
  assert.equal(t.sourceFile, '00005.mpls');
  assert.equal(t.sourceTitleId, undefined);
  assert.equal(t.resolution, '1920x1080');
  assert.equal(t.frameRate, '24');
  assert.equal(t.audioTracks![0].channels, 8);
  assert.equal(t.audioTracks![0].lossless, true);
  assert.equal(t.audio[0], 'TrueHD 8ch eng');
});

test('the size is each clip\'s share, the whole clip without a CLPI, and never 0', () => {
  const half = playlist(1, [item('00001', 600, 650)], [VIDEO]);
  const sizes = new Map([['00001', 1_000_000]]);
  assert.equal(playlistSizeBytes(half, sizes, new Map([['00001', clpi('00001', 600, 700)]])), 500_000);
  assert.equal(playlistSizeBytes(half, sizes, new Map()), 1_000_000, 'no CLPI: the whole clip');
  // an item cannot be more than its clip
  assert.equal(playlistSizeBytes(half, sizes, new Map([['00001', clpi('00001', 600, 610)]])), 1_000_000);
  assert.equal(playlistSizeBytes(half, new Map(), new Map([['00001', clpi('00001', 600, 700, { recordingRate: 6_000_000 })]])), 300_000_000);
  assert.ok(playlistSizeBytes(half, new Map(), new Map()) > 0);
  // a clip with two STC sequences holds both, so the share is of both
  const twoSeq: BdClipInfo = { clip: '00001', streams: [], sequences: [{ stcId: 0, start: 600 * TICKS, end: 650 * TICKS }, { stcId: 1, start: 0, end: 50 * TICKS }] };
  assert.equal(playlistSizeBytes(half, sizes, new Map([['00001', twoSeq]])), 500_000);
  // the seamless-branching extra: three whole clips
  const branching = testDisc().find((p) => p.number === 811)!;
  const all = new Map([['00010', 100], ['00013', 10], ['00012', 1]]);
  assert.equal(playlistSizeBytes(branching, all, new Map()), 111);
});

test('a playlist whose clip is not on the disc is found', () => {
  const pl = testDisc().find((p) => p.number === 810)!;
  assert.equal(missingClip(pl, new Map([['00010', 1], ['00011', 1], ['00012', 1]])), null);
  assert.equal(missingClip(pl, new Map([['00010', 1], ['00012', 1]])), '00011');
  assert.equal(missingClip(pl, new Map([['00010', 1], ['00011', 0], ['00012', 1]])), '00011', 'an empty clip counts as missing');
  assert.deepEqual(
    isoClipSizes([
      { path: 'BDMV/STREAM/00010.m2ts', size: 5, dir: false },
      { path: 'BDMV/STREAM/00011.M2TS', size: 6, dir: false },
      { path: 'BDMV/STREAM', size: 0, dir: true },
      { path: 'BDMV/STREAM/SSIF/00010.ssif', size: 7, dir: false },
      { path: 'BDMV/CLIPINF/00010.clpi', size: 8, dir: false },
    ]),
    new Map([['00010', 5], ['00011', 6]]),
  );
});

test('the disc name comes from the title block of bdmt_*.xml', () => {
  const xml = `﻿<?xml version="1.0" encoding="UTF-8"?>
<disclib xmlns="urn:BDA:bdmv;disclib" xmlns:di="urn:BDA:bdmv;discinfo">
  <di:discinfo>
    <di:date>2019-01-01</di:date>
    <di:title>
      <di:name>Tom &amp; Jerry:
        The &#x201C;Movie&#x201D;</di:name>
      <di:numSets>1</di:numSets>
    </di:title>
    <di:description><di:thumbnail href="x.jpg" size="416x240" /></di:description>
    <di:language>eng</di:language>
  </di:discinfo>
</disclib>`;
  assert.equal(discNameFromMeta(xml), 'Tom & Jerry: The “Movie”');
  assert.equal(discNameFromMeta('<di:title><di:name><![CDATA[A <b> C]]></di:name></di:title>'), 'A <b> C');
  assert.equal(discNameFromMeta('<name>Plain</name>'), 'Plain');
  assert.equal(discNameFromMeta('<di:title><di:name>  </di:name></di:title>'), undefined);
  assert.equal(discNameFromMeta('<di:discinfo><di:titleName>Not this</di:titleName></di:discinfo>'), undefined);
  assert.equal(discNameFromMeta(''), undefined);
});

test('a hostile disc name file takes no time to read', () => {
  // each of these took seconds to minutes with the lazy-match regexes, holding the event loop
  const big = 64 * 1024;
  for (const xml of ['<di:title>'.repeat(big / 10), `<name>${'<a'.repeat(big / 2)}</name>`, `<di:title>${'<di:name '.repeat(big / 9)}`, '<'.repeat(big)]) {
    const at = performance.now();
    discNameFromMeta(xml);
    assert.ok(performance.now() - at < 200, `${Math.round(performance.now() - at)} ms for ${xml.slice(0, 12)}...`);
  }
  assert.equal(discNameFromMeta(`<name>${'<a'.repeat(100)}</name>`), '<a'.repeat(100), 'a "<" that opens no tag is text');
});

test('a playlist of tens of thousands of play items, or of duplicates, takes no time to sort out', () => {
  const items = Array.from({ length: 65_535 }, (_, i) => item('00001', 600 + (i % 7), 605 + (i % 7)));
  let at = performance.now();
  assert.ok(playlistLoop({ playItems: items, durationSeconds: 65_535 * 5 }));
  assert.ok(performance.now() - at < 1000, `${Math.round(performance.now() - at)} ms`);
  const dupes = Array.from({ length: 99_998 }, (_, i) => ({ file: `${String(i + 2).padStart(5, '0')}.mpls`, reason: 'duplicate' as const, detail: '00001.mpls' }));
  at = performance.now();
  assert.equal(droppedMessages(dupes, 0).length, 1);
  assert.ok(performance.now() - at < 1000, `${Math.round(performance.now() - at)} ms`);
});

test('streams that only a later play item lists are named as not ripped', () => {
  const pl = { ...playlist(810, [item('00010', 600, 610), item('00011', 610, 620, 6)], [VIDEO, ac3(0x1100, 'eng', 2)]), laterStreams: [ac3(0x1101, 'fre', 2), pgs(0x1200, 'fre')] };
  assert.equal(leftOutMessage(pl), '00810.mpls: not ripped: audio 0x1101 fre (listed from a later play item on), subtitle 0x1200 fre (listed from a later play item on)');
});

test('the scan log says what was dropped, once per reason, with long lists cut short', () => {
  const dropped = [
    { file: '00802.mpls', reason: 'duplicate' as const, detail: '00800.mpls' },
    { file: '00803.mpls', reason: 'duplicate' as const, detail: '00800.mpls' },
    { file: '00820.mpls', reason: 'loop' as const, detail: 'clip 00020 40 times' },
    { file: '00900.mpls', reason: 'unreadable' as const, detail: 'cut short' },
    { file: '00901.mpls', reason: 'missing-clip' as const, detail: '00055.m2ts' },
    ...Array.from({ length: 20 }, (_, i) => ({ file: `0${1000 + i}.mpls`, reason: 'short' as const, detail: '0:10' })),
  ];
  const lines = droppedMessages(dropped, 60);
  assert.equal(lines.length, 5);
  assert.match(lines.find((l) => /merged/.test(l))!, /^00802\.mpls, 00803\.mpls play the same as 00800\.mpls and were merged into it$/);
  assert.match(lines.find((l) => /looping/.test(l))!, /00820\.mpls \(clip 00020 40 times\)/);
  assert.match(lines.find((l) => /shorter/.test(l))!, /^20 playlist\(s\) shorter than the 60s minimum: .* and 8 more$/);
  assert.match(lines.find((l) => /not in BDMV\/STREAM/.test(l))!, /00901\.mpls \(00055\.m2ts\)/);
  // these two phrases make the manager retry MakeMKV or unmount a drive
  for (const l of lines) assert.doesNotMatch(l, /could not open the disc|failed to open disc/i);

  // the last line, which an empty scan's note quotes, says it all in one
  assert.equal(scanSummary(26, [], dropped), 'Blu-ray playlists: 26 found, none kept as a title; left out: 1 unreadable, 1 with missing clips, 1 looping, 20 shorter than the minimum, 2 duplicates');
  assert.equal(scanSummary(1, [{ number: 800 }], []), 'Blu-ray playlists: 1 found, 1 kept as titles (00800.mpls)');
});

// ---- reading folders --------------------------------------------------------------------------------------

function tree(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rexarr-bluray-test-'));
  for (const [f, content] of Object.entries(files)) {
    const full = path.join(root, f);
    fs.mkdirSync(f.endsWith('/') ? full : path.dirname(full), { recursive: true });
    if (!f.endsWith('/')) fs.writeFileSync(full, content);
  }
  return root;
}

const NO_TOOLS = {} as NativeToolsInfo;
const folder = (p: string): NativeSource => ({ kind: 'bluray', container: 'folder', path: p, source: `file:${p}` });

test('a folder without playlists, or with none that reads, is refused as a whole', async () => {
  const empty = tree({ 'BDMV/PLAYLIST/': '', 'BDMV/index.bdmv': '' });
  const garbage = tree({ 'BDMV/PLAYLIST/00001.mpls': 'not a playlist', 'BDMV/STREAM/00001.m2ts': 'x' });
  try {
    await assert.rejects(scanBluray(folder(empty), { minLengthSeconds: 0, tools: NO_TOOLS }), /no playlists in BDMV\/PLAYLIST/);
    await assert.rejects(scanBluray(folder(garbage), { minLengthSeconds: 0, tools: NO_TOOLS }), /None of the 1 playlist\(s\) of .* could be read: 00001\.mpls/);
    await assert.rejects(readBlurayPlaylist(folder(empty), 800, { tools: NO_TOOLS }), /00800\.mpls .*could not be read/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(scanBluray(folder(garbage), { minLengthSeconds: 0, tools: NO_TOOLS, signal: abort.signal }), /cancelled/);
    // nothing was written into the source
    assert.deepEqual(fs.readdirSync(path.join(garbage, 'BDMV')).sort(), ['PLAYLIST', 'STREAM']);
  } finally {
    for (const d of [empty, garbage]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a playlist folder Rexarr may not read is said to be unreadable, not incomplete', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const locked = tree({ 'BDMV/PLAYLIST/00001.mpls': 'x', 'BDMV/STREAM/00001.m2ts': 'x' });
  fs.chmodSync(path.join(locked, 'BDMV', 'PLAYLIST'), 0o000);
  try {
    await assert.rejects(scanBluray(folder(locked), { minLengthSeconds: 0, tools: NO_TOOLS }), /permission denied/);
    await assert.rejects(readBlurayPlaylist(folder(locked), 1, { tools: NO_TOOLS }), /permission denied/);
  } finally {
    fs.chmodSync(path.join(locked, 'BDMV', 'PLAYLIST'), 0o755);
    fs.rmSync(locked, { recursive: true, force: true });
  }
});

// ---- the synthetic discs (scripts/make-test-discs.sh) -----------------------------------------------------

const DISCS = process.env.REXARR_TEST_DISCS ?? fileURLToPath(new URL('../../../../test-media/discs/', import.meta.url));
const disc = (name: string) => path.join(DISCS, name);
const hasDisc = (name: string) => fs.existsSync(disc(name));
const NO_DISCS = !hasDisc('bd-movie') && 'the synthetic discs are not there (scripts/make-test-discs.sh)';

/** 7-Zip 26 or later reads a Blu-ray image (UDF 2.50 with real-time files); Debian's 7z 25.01 does not. */
const SEVEN_ZIP = ['/usr/local/bin/7zz', '/usr/bin/7zz', '/opt/homebrew/bin/7zz'].find((p) => fs.existsSync(p));

function isoTools(sevenZip: string): NativeToolsInfo {
  return {
    available: true,
    ffmpeg: { available: false, path: 'ffmpeg', bluray: false, dvdvideo: false, flac: false },
    ffprobe: { available: false, path: 'ffprobe' },
    lsdvd: { available: false, path: 'lsdvd' },
    iso: { available: true, path: sevenZip, tool: '7z' },
    canReadBlurayFolder: false,
    canReadBlurayIso: true,
    canReadDvdFolder: false,
    canReadDvdIso: false,
    missing: [],
    checkedAt: new Date(0).toISOString(),
  };
}

const keys = (info: { titles: { sourceFile?: string }[] }) => info.titles.map((t) => t.sourceFile);

function assertFeature(info: Awaited<ReturnType<typeof scanBluray>>, m2tsBytes: number) {
  const t = info.titles[0];
  assert.equal(t.id, 0);
  assert.equal(t.sourceFile, '00800.mpls');
  assert.equal(t.durationSeconds, 190);
  assert.equal(t.chapters, 10);
  assert.equal(t.videoCodec, 'Mpeg4');
  assert.equal(t.resolution, '1920x1080');
  assert.equal(t.frameRate, '23.976');
  assert.deepEqual(
    t.audioTracks!.map((a) => [a.codec, a.language, a.channels, a.lossless]),
    [
      ['AC3', 'eng', 6, false],
      ['DTS', 'rus', 6, false],
      ['LPCM', 'jpn', 2, true],
    ],
  );
  assert.deepEqual(t.subtitles, ['PGS eng', 'PGS rus']);
  assert.ok(Math.abs(t.sizeBytes - m2tsBytes) / m2tsBytes < 0.01, `${t.sizeBytes} is about the size of 00000.m2ts (${m2tsBytes})`);
}

test('bd-movie folder: the titles of the ground truth', { skip: NO_DISCS }, async () => {
  const info = await scanBluray(folder(disc('bd-movie')), { minLengthSeconds: 0, tools: NO_TOOLS });
  assert.equal(info.type, 'bluray');
  assert.equal(info.volumeName, '', 'a folder has no volume label');
  assert.equal(info.name, 'bd-movie', 'no bdmt_*.xml and no label: the folder name');
  assert.deepEqual(keys(info), ['00800.mpls', '00801.mpls', '00810.mpls', '00811.mpls']);
  assert.deepEqual(info.titles.map((x) => x.id), [0, 1, 2, 3]);
  assert.deepEqual(info.titles.map((x) => x.durationSeconds), [190, 30, 30, 27]);
  assert.deepEqual(info.titles.map((x) => x.chapters), [10, 1, 1, 3]);
  assert.deepEqual(info.titles.map((x) => x.fileName), ['title_t00.mkv', 'title_t01.mkv', 'title_t02.mkv', 'title_t03.mkv']);
  assert.deepEqual(info.titles.map((x) => x.name), ['Playlist 00800', 'Playlist 00801', 'Playlist 00810', 'Playlist 00811']);
  assertFeature(info, fs.statSync(disc('bd-movie/BDMV/STREAM/00000.m2ts')).size);
  assert.deepEqual(info.titles[2].audio, ['AC3 2ch eng', 'AC3 2ch jpn']);
  assert.deepEqual(info.titles[3].subtitles, ['PGS eng']);
  for (const x of info.titles) assert.ok(x.sizeBytes > 0);
  assert.ok(info.messages.some((m) => /00802\.mpls, 00803\.mpls play the same as 00800\.mpls/.test(m)), info.messages.join('\n'));
  assert.ok(info.messages.some((m) => /looping .*00820\.mpls/.test(m)), info.messages.join('\n'));
  assert.equal(info.messages[info.messages.length - 1], 'Blu-ray playlists: 7 found, 4 kept as titles (00800.mpls, 00801.mpls, 00810.mpls, 00811.mpls); left out: 1 looping, 2 duplicates');

  const feature = await scanBluray(folder(disc('bd-movie')), { minLengthSeconds: 60, tools: NO_TOOLS });
  assert.deepEqual(keys(feature), ['00800.mpls']);
  assert.ok(feature.messages.some((m) => /shorter than the 60s minimum/.test(m)));
});

test('bd-movie folder: one playlist read again for the rip', { skip: NO_DISCS }, async () => {
  const pl = await readBlurayPlaylist(folder(disc('bd-movie')), 800, { tools: NO_TOOLS });
  assert.equal(pl.number, 800);
  assert.deepEqual(rippedStreams(pl).map((s) => s.pid), [0x1011, 0x1100, 0x1101, 0x1102, 0x1200, 0x1201]);
  assert.deepEqual(rippedStreams(pl).map((s) => s.language), ['', 'eng', 'rus', 'jpn', 'eng', 'rus']);
  assert.equal(pl.chapters.length, 10);
  await assert.rejects(readBlurayPlaylist(folder(disc('bd-movie')), 999, { tools: NO_TOOLS }), /00999\.mpls/);
});

test('bd-aacs-clear and bd-short: a linked BDMV, and a disc of one short playlist', { skip: NO_DISCS }, async () => {
  if (hasDisc('bd-aacs-clear')) assert.deepEqual(keys(await scanBluray(folder(disc('bd-aacs-clear')), { minLengthSeconds: 0, tools: NO_TOOLS })), ['00800.mpls', '00801.mpls', '00810.mpls', '00811.mpls']);
  if (hasDisc('bd-short')) {
    const short = await scanBluray(folder(disc('bd-short')), { minLengthSeconds: 0, tools: NO_TOOLS });
    assert.deepEqual(keys(short), ['00801.mpls']);
    assert.ok(short.titles[0].sizeBytes > 0, 'the linked clip counts at its real size');
    assert.deepEqual(keys(await scanBluray(folder(disc('bd-short')), { minLengthSeconds: 60, tools: NO_TOOLS })), []);
  }
});

const NO_ISO = NO_DISCS || (!hasDisc('bd-movie.iso') && 'bd-movie.iso is not there') || (!SEVEN_ZIP && 'no 7-Zip 26 (7zz) to read a Blu-ray image with');

test('bd-movie.iso: the same titles as the folder, and the image\'s volume label', { skip: NO_ISO }, async () => {
  const tools = isoTools(SEVEN_ZIP!);
  const src: NativeSource = { kind: 'bluray', container: 'iso', path: disc('bd-movie.iso'), source: `iso:${disc('bd-movie.iso')}` };
  const ours = () => new Set(fs.readdirSync(os.tmpdir()).filter((e) => /^rexarr-bd-(scan|playlist)-/.test(e)));
  const before = ours();
  const info = await scanBluray(src, { minLengthSeconds: 0, tools });
  assert.equal(info.type, 'bluray');
  assert.equal(info.volumeName, 'BD_MOVIE');
  assert.equal(info.name, 'BD_MOVIE');
  assert.deepEqual(keys(info), ['00800.mpls', '00801.mpls', '00810.mpls', '00811.mpls']);
  assert.deepEqual(info.titles.map((x) => x.durationSeconds), [190, 30, 30, 27]);
  assert.deepEqual(info.titles.map((x) => x.chapters), [10, 1, 1, 3]);
  assert.ok(info.titles.every((x) => x.name === 'BD_MOVIE'), 'titles carry the disc name');
  assertFeature(info, fs.statSync(disc('bd-movie/BDMV/STREAM/00000.m2ts')).size);

  const pl = await readBlurayPlaylist(src, 811, { tools });
  assert.equal(pl.playItems.length, 3);
  assert.deepEqual(pl.chapters.map((c) => Math.round(c * 1000)), [0, 10010, 17017]);
  await assert.rejects(readBlurayPlaylist(src, 999, { tools }), /00999\.mpls is not in bd-movie\.iso/);
  // the temporary extracts are gone
  assert.deepEqual([...ours()].filter((e) => !before.has(e)), []);
});
