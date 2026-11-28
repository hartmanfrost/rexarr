import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codecRank } from '../audio.js';
import { CODEC, audioTrack, dvdTitleNumber, languageName, nativeTitle, normaliseLanguage, padTitleNumber, playlistFile, playlistNumber, subtitleSummary, titleFileName } from './model.js';

test('languages end up as ISO 639-2/B, whatever form the disc stores', () => {
  assert.equal(normaliseLanguage('en'), 'eng');
  assert.equal(normaliseLanguage('ENG'), 'eng');
  assert.equal(normaliseLanguage('de'), 'ger');
  assert.equal(normaliseLanguage('deu'), 'ger', 'terminology code to bibliographic');
  assert.equal(normaliseLanguage('fra'), 'fre');
  assert.equal(normaliseLanguage('ja'), 'jpn');
  assert.equal(normaliseLanguage('qaa'), 'qaa', 'an unknown three-letter code is kept');
  for (const blank of ['', '  ', 'und', 'xx', '\0\0', 'q', undefined, null]) assert.equal(normaliseLanguage(blank), '', String(blank));
  assert.equal(languageName('eng'), 'English');
  assert.equal(languageName('en-US'), 'English');
  assert.equal(languageName('zzz'), undefined);
});

test('title keys and file names in the forms MakeMKV and TheDiscDB use', () => {
  assert.equal(padTitleNumber(6), '06');
  assert.equal(padTitleNumber(12), '12');
  assert.equal(padTitleNumber(112), '112');
  assert.equal(titleFileName(3), 'title_t03.mkv');
  assert.equal(playlistFile(800), '00800.mpls');
  assert.equal(playlistNumber('00800.mpls'), 800);
  assert.equal(playlistNumber('BDMV/PLAYLIST/00001.MPLS'), 1);
  assert.equal(playlistNumber('800.mpls'), null);
  assert.equal(dvdTitleNumber('06'), 6);
  assert.equal(dvdTitleNumber('0'), null);
  assert.equal(dvdTitleNumber('x'), null);
});

test('codec names rank the way the audio picker expects', () => {
  assert.equal(codecRank(CODEC.truehd).lossless, true);
  assert.equal(codecRank(CODEC.dtsHdMa).lossless, true);
  assert.equal(codecRank(CODEC.lpcm).lossless, true);
  assert.equal(codecRank(CODEC.dtsHdHra).lossless, false);
  assert.ok(codecRank(CODEC.dtsHdMa).rank > codecRank(CODEC.dts).rank);
  assert.ok(codecRank(CODEC.eac3).rank > codecRank(CODEC.ac3).rank);
  assert.ok(codecRank(CODEC.ac3).rank > codecRank(CODEC.mp2).rank);
});

test('an audio track reads like one of MakeMKV\'s', () => {
  const t = audioTrack(1, { codec: CODEC.dts, language: 'ja', channels: 6, bitrateKbps: 768 });
  assert.deepEqual(t, { index: 1, codec: 'DTS', language: 'jpn', languageName: 'Japanese', channels: 6, bitrateKbps: 768, name: undefined, lossless: false, label: 'Japanese · DTS 5.1 768 kbps' });
  assert.equal(audioTrack(0, { codec: CODEC.ac3, language: '' }).label, 'Unknown · AC3');
  assert.equal(subtitleSummary(CODEC.pgs, 'en'), 'PGS eng');
  assert.equal(subtitleSummary(CODEC.vobsub, ''), 'VOBSUB');
});

test('a native title has every field downstream code reads, in the shapes it reads them', () => {
  const t = nativeTitle({
    id: 2,
    name: 'Playlist 00800',
    durationSeconds: 5821.97,
    sizeBytes: 31_234_567_890.4,
    chapters: 24,
    sourceFile: '00800.mpls',
    video: { codec: CODEC.h264, resolution: '1920x1080', frameRate: '23.976' },
    audio: [
      { codec: CODEC.truehd, language: 'eng', channels: 8 },
      { codec: CODEC.ac3, language: 'fre', channels: 6, bitrateKbps: 640 },
    ],
    subtitles: [{ codec: CODEC.pgs, language: 'eng' }],
  });
  assert.equal(t.durationSeconds, 5821, 'truncated, as H:MM:SS is');
  assert.equal(t.sizeBytes, 31_234_567_890);
  assert.equal(t.fileName, 'title_t02.mkv');
  assert.equal(t.sourceFile, '00800.mpls');
  assert.equal('sourceTitleId' in t, false);
  assert.deepEqual(t.audio, ['TrueHD 8ch eng', 'AC3 6ch fre']);
  assert.deepEqual(t.audioTracks!.map((a) => a.index), [0, 1]);
  assert.deepEqual(t.subtitles, ['PGS eng']);
  assert.equal(t.resolution, '1920x1080');

  const dvd = nativeTitle({ id: 0, name: 'Title 6', durationSeconds: 1435, sizeBytes: 1e9, chapters: 5, sourceTitleId: 6, video: { codec: CODEC.mpeg2, resolution: '720x576', frameRate: '25' }, audio: [], subtitles: [] });
  assert.equal(dvd.sourceTitleId, '06');
  assert.equal('sourceFile' in dvd, false, 'RexDB keys DVD titles by index, so a DVD has no sourceFile');
  assert.equal(nativeTitle({ ...dvd, sourceTitleId: 'abc', audio: [], subtitles: [] }).sourceTitleId, undefined);
  assert.equal(nativeTitle({ ...dvd, video: { codec: CODEC.mpeg2, resolution: '720 by 576' }, audio: [], subtitles: [] }).resolution, undefined, 'only WxH, which resolutionTag can split');
});
