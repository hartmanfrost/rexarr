import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { NativeToolsInfo } from './types.js';
import {
  listsDemuxer,
  listsEncoder,
  listsInputProtocol,
  nativeToolsInfo,
  parseBsdtarVersion,
  parseFfmpegVersion,
  parseLsdvdVersion,
  parseSevenZipVersion,
  sevenZipReadsBluray,
  summariseTools,
} from './tools.js';

// Captured from FFmpeg 7.1 (Debian trixie) and trimmed; the layout is what matters
const PROTOCOLS = `Supported file protocols:
Input:
  async
  bluray
  cache
  file
  pipe
Output:
  file
  md5
  pipe
  tee
`;

const DEMUXERS = `Formats:
 D.. = Demuxing supported
 .E. = Muxing supported
 ..d = Is a device
 ---
 D   ac3             raw AC-3
 D   dvdvideo        DVD-Video
 D   matroska,webm   Matroska / WebM
 D   mpegts          MPEG-TS (MPEG-2 Transport Stream)
`;

const FORMATS = `Formats:
 D.. = Demuxing supported
 .E. = Muxing supported
 ..d = Is a device
 ---
  E  dvd             MPEG-2 PS (DVD VOB)
 D   dvdvideo        DVD-Video
  E  matroska        Matroska
 DE  microdvd        MicroDVD subtitle format
`;

// FFmpeg 6 and older print two flag columns
const DEMUXERS_OLD = `File formats:
 D. = Demuxing supported
 .E = Muxing supported
 --
 D  mpegts          MPEG-TS (MPEG-2 Transport Stream)
 DE matroska,webm   Matroska / WebM
`;

const ENCODERS = `Encoders:
 V..... = Video
 A..... = Audio
 S..... = Subtitle
 ------
 V....D a64multi             Multicolor charset for Commodore 64 (codec a64_multi)
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D mp2                  MP2 (MPEG audio layer 2)
`;

test('FFmpeg versions from distro, release, git and other builds', () => {
  assert.deepEqual(parseFfmpegVersion('ffmpeg version 7.1.5-0+deb13u1 Copyright (c) 2000-2026 the FFmpeg developers\nbuilt with gcc 14'), { version: '7.1.5', major: 7 });
  assert.deepEqual(parseFfmpegVersion('ffmpeg version 7.1.1-1+b1 Copyright (c) 2000-2025'), { version: '7.1.1', major: 7 });
  assert.deepEqual(parseFfmpegVersion('ffmpeg version n7.1-6-g48c0f071d4-20241118 Copyright'), { version: '7.1', major: 7 });
  assert.deepEqual(parseFfmpegVersion('ffmpeg version 7.0.2-Jellyfin Copyright'), { version: '7.0.2', major: 7 });
  assert.deepEqual(parseFfmpegVersion('ffprobe version 6.1.1-3ubuntu5 Copyright'), { version: '6.1.1', major: 6 });
  assert.deepEqual(parseFfmpegVersion('ffmpeg version N-117770-g1234abcd-20241001 Copyright'), { version: 'N-117770-g1234abcd-20241001' });
  assert.deepEqual(parseFfmpegVersion('something else entirely'), { version: '' });
});

test('an input protocol counts only when it is listed under Input', () => {
  assert.equal(listsInputProtocol(PROTOCOLS, 'bluray'), true);
  assert.equal(listsInputProtocol(PROTOCOLS, 'file'), true);
  assert.equal(listsInputProtocol(PROTOCOLS, 'tee'), false);
  assert.equal(listsInputProtocol(PROTOCOLS, 'md5'), false);
  assert.equal(listsInputProtocol(PROTOCOLS.replace('  bluray\n', ''), 'bluray'), false);
  assert.equal(listsInputProtocol('', 'bluray'), false);
});

test('demuxers: comma-joined names, the demuxing flag, both listing layouts, never the legend', () => {
  assert.equal(listsDemuxer(DEMUXERS, 'dvdvideo'), true);
  assert.equal(listsDemuxer(DEMUXERS, 'webm'), true);
  assert.equal(listsDemuxer(DEMUXERS, 'dvd'), false);
  assert.equal(listsDemuxer(FORMATS, 'dvdvideo'), true);
  assert.equal(listsDemuxer(FORMATS, 'microdvd'), true);
  // a muxer of that name is not a demuxer
  assert.equal(listsDemuxer(FORMATS, 'dvd'), false);
  assert.equal(listsDemuxer(FORMATS, 'matroska'), false);
  assert.equal(listsDemuxer(DEMUXERS_OLD, 'mpegts'), true);
  assert.equal(listsDemuxer(DEMUXERS_OLD, 'webm'), true);
  assert.equal(listsDemuxer(DEMUXERS_OLD, 'dvdvideo'), false);
  assert.equal(listsDemuxer(' D.. = Demuxing supported\n', 'D..'), false);
});

test('encoders by name, not by a word in the description', () => {
  assert.equal(listsEncoder(ENCODERS, 'flac'), true);
  assert.equal(listsEncoder(ENCODERS, 'mp2'), true);
  assert.equal(listsEncoder(ENCODERS, 'FLAC'), false);
  assert.equal(listsEncoder(ENCODERS.replace(/^.*flac.*$/m, ''), 'flac'), false);
});

test('7-Zip, bsdtar and lsdvd banners', () => {
  assert.deepEqual(parseSevenZipVersion('\n7-Zip 25.01 (arm64) : Copyright (c) 1999-2025 Igor Pavlov : 2025-08-03'), { version: '25.01', major: 25, minor: 1 });
  assert.deepEqual(parseSevenZipVersion('\n7-Zip (z) 26.06 (arm64) : Copyright (c) 1999-2026 Igor Pavlov'), { version: '26.06', major: 26, minor: 6 });
  assert.deepEqual(parseSevenZipVersion('7-Zip (a) 25.01 (x64) : Copyright'), { version: '25.01', major: 25, minor: 1 });
  assert.deepEqual(parseSevenZipVersion('7-Zip [64] 16.02 : Copyright (c) 1999-2016 Igor Pavlov : 2016-05-21\np7zip Version 16.02'), { version: '16.02', major: 16, minor: 2 });
  assert.equal(parseSevenZipVersion('Usage: something [options]'), undefined);
  assert.equal(parseBsdtarVersion('bsdtar 3.7.4 - libarchive 3.7.4 zlib/1.3.1 liblzma/5.8.1'), '3.7.4');
  assert.equal(parseBsdtarVersion('tar (GNU tar) 1.35'), undefined);
  assert.equal(parseLsdvdVersion('lsdvd 0.20 - GPL Copyright (c) 2002-2005, 2014'), '0.20');
  assert.equal(parseLsdvdVersion(''), undefined);
});

test('only 7-Zip 26 or later reads Blu-ray images', () => {
  assert.equal(sevenZipReadsBluray('26.06'), true);
  assert.equal(sevenZipReadsBluray('26.00'), true);
  assert.equal(sevenZipReadsBluray('25.01'), false);
  assert.equal(sevenZipReadsBluray('16.02'), false);
  assert.equal(sevenZipReadsBluray(undefined), false);
});

type Probed = Pick<NativeToolsInfo, 'ffmpeg' | 'ffprobe' | 'lsdvd' | 'iso'>;
const FULL: Probed = {
  ffmpeg: { available: true, path: 'ffmpeg', version: '7.1.5', major: 7, bluray: true, dvdvideo: true, flac: true },
  ffprobe: { available: true, path: 'ffprobe', version: '7.1.5' },
  lsdvd: { available: true, path: 'lsdvd', version: '0.20' },
  iso: { available: true, path: '7zz', version: '26.06', tool: '7z' },
};
const without = (patch: Partial<{ [K in keyof Probed]: Partial<Probed[K]> }>): Probed => ({
  ffmpeg: { ...FULL.ffmpeg, ...patch.ffmpeg },
  ffprobe: { ...FULL.ffprobe, ...patch.ffprobe },
  lsdvd: { ...FULL.lsdvd, ...patch.lsdvd },
  iso: { ...FULL.iso, ...patch.iso },
});
const can = (s: ReturnType<typeof summariseTools>) => [s.canReadBlurayFolder, s.canReadBlurayIso, s.canReadDvdFolder, s.canReadDvdIso];

test('everything there: every kind of source, nothing missing', () => {
  const s = summariseTools(FULL);
  assert.deepEqual(can(s), [true, true, true, true]);
  assert.equal(s.available, true);
  assert.deepEqual(s.missing, []);
});

test('Blu-ray images need 7-Zip 26: older 7-Zip, bsdtar or nothing each say why', () => {
  const old = summariseTools(without({ iso: { path: '7z', version: '25.01' } }));
  assert.deepEqual(can(old), [true, false, true, true]);
  assert.match(old.missing.join('\n'), /7-Zip 25\.01 \(7z\) cannot read Blu-ray images.*26/);
  const bsdtar = summariseTools(without({ iso: { path: 'bsdtar', version: '3.7.4', tool: 'bsdtar' } }));
  assert.deepEqual(can(bsdtar), [true, false, true, true]);
  assert.match(bsdtar.missing.join('\n'), /bsdtar 3\.7\.4 has no UDF reader/);
  const none = summariseTools(without({ iso: { available: false, version: undefined, tool: undefined } }));
  assert.deepEqual(can(none), [true, false, true, true]);
  assert.match(none.missing.join('\n'), /Neither 7-Zip nor bsdtar/);
});

test('FFmpeg without libbluray, too old for dvdvideo, a git build, without FLAC, or missing', () => {
  const noBd = summariseTools(without({ ffmpeg: { bluray: false } }));
  assert.deepEqual(can(noBd), [false, false, true, true]);
  assert.match(noBd.missing.join('\n'), /without libbluray/);
  // no 7-Zip complaint when Blu-ray is out of reach anyway
  assert.equal(summariseTools(without({ ffmpeg: { bluray: false }, iso: { available: false } })).missing.length, 1);
  const six = summariseTools(without({ ffmpeg: { version: '6.1.1', major: 6, dvdvideo: false } }));
  assert.deepEqual(can(six), [true, true, false, false]);
  assert.match(six.missing.join('\n'), /older than 7\.0/);
  const noDvd = summariseTools(without({ ffmpeg: { dvdvideo: false } }));
  assert.match(noDvd.missing.join('\n'), /without libdvdnav/);
  const git = summariseTools(without({ ffmpeg: { version: 'N-117770-g1234abcd', major: undefined } }));
  assert.deepEqual(can(git), [true, true, true, true]);
  const noFlac = summariseTools(without({ ffmpeg: { flac: false } }));
  assert.deepEqual(can(noFlac), [true, true, true, true]);
  assert.match(noFlac.missing.join('\n'), /no FLAC encoder.*LPCM/);
  const gone = summariseTools(without({ ffmpeg: { available: false, version: undefined, error: 'ffmpeg was not found at "/opt/ff"' } }));
  assert.deepEqual(can(gone), [false, false, false, false]);
  assert.equal(gone.available, false);
  assert.match(gone.missing.join('\n'), /FFmpeg could not be run \(ffmpeg was not found/);
});

test('DVDs need ffprobe or lsdvd to list titles', () => {
  assert.deepEqual(can(summariseTools(without({ ffprobe: { available: false } }))), [true, true, true, true]);
  assert.deepEqual(can(summariseTools(without({ lsdvd: { available: false } }))), [true, true, true, true]);
  const neither = summariseTools(without({ ffprobe: { available: false }, lsdvd: { available: false } }));
  assert.deepEqual(can(neither), [true, true, false, false]);
  assert.match(neither.missing.join('\n'), /Neither ffprobe .* nor lsdvd/);
});

test('missing programs give a full answer, never a rejection; answers are cached and shared', async () => {
  const paths = { ffmpegPath: '/nonexistent/ffmpeg-tools-test', ffprobePath: '/nonexistent/ffprobe-tools-test' };
  const [a, b] = await Promise.all([nativeToolsInfo(paths), nativeToolsInfo(paths)]);
  assert.equal(a, b);
  assert.equal(a.ffmpeg.available, false);
  assert.equal(a.ffprobe.available, false);
  assert.equal(a.canReadBlurayFolder, false);
  assert.equal(a.canReadDvdFolder, false);
  assert.match(a.missing[0], /FFmpeg could not be run/);
  assert.ok(Date.parse(a.checkedAt));
  assert.equal(await nativeToolsInfo(paths), a);
  assert.notEqual(await nativeToolsInfo(paths, true), a);
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

test('the FFmpeg on this machine is probed', { skip: !hasFfmpeg && 'ffmpeg is not on the PATH' }, async () => {
  const info = await nativeToolsInfo({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' }, true);
  assert.equal(info.ffmpeg.available, true);
  assert.ok(info.ffmpeg.version);
  // what each answer requires holds for whatever this machine has
  assert.equal(info.canReadBlurayFolder, info.ffmpeg.bluray);
  if (info.canReadBlurayIso) assert.ok(info.iso.tool === '7z' && sevenZipReadsBluray(info.iso.version));
  if (info.canReadDvdFolder) assert.ok(info.ffmpeg.dvdvideo && (info.ffprobe.available || info.lsdvd.available));
  assert.equal(info.available, info.canReadBlurayFolder || info.canReadBlurayIso || info.canReadDvdFolder || info.canReadDvdIso);
});
