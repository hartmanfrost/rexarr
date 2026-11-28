import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NativeToolsInfo } from '../../../../shared/types.js';
import { dropSameProgramChain, dvdTitles, isStillGallery, parseFfprobeDvd, parseLsdvd, parseVmgTitleTable, readDvdTitle, repairLsdvdJson, scanDvd, shareTitleSetBytes } from './dvd.js';
import type { DvdTitleInfo, NativeSource } from './types.js';

// ---- captured output of the synthetic discs (scripts/make-test-discs.sh) ----------------------------

/** `lsdvd -a -c -d -n -s -v -Oj dvd-movie.iso`, titles 1 and 4 of 4, exactly as lsdvd 0.20 prints them. */
const LSDVD_MOVIE = `{
  "device" : "/discs/dvd-movie.iso",
  "title" : "DVD_MOVIE",
  "vmg_id" : "DVDVIDEO-VMG",
  "provider_id" : "DVDAuthor 0.7.2",
  "track" : [
    {
      "ix" : 1,
      "length" : 94.934,
      "vts_id" : "DVDVIDEO-VTS",
      "vts" : 1,
      "ttn" : 1,
      "fps" : 29.97,
      "format" : "NTSC",
      "aspect" : "16/9",
      "width" : 720,
      "height" : 480,
      "df" : "Letterbox",
      "angles" : 1,
      "audio" : [
        {
          "ix" : 1,
          "langcode" : "en",
          "language" : "English",
          "format" : "ac3",
          "frequency" : 48000,
          "quantization" : "drc",
          "channels" : 6,
          "ap_mode" : 0,
          "content" : "Undefined",
          "streamid" : "0x80"        },
        {
          "ix" : 2,
          "langcode" : "ru",
          "language" : "Russian",
          "format" : "ac3",
          "frequency" : 48000,
          "quantization" : "drc",
          "channels" : 2,
          "ap_mode" : 0,
          "content" : "Undefined",
          "streamid" : "0x81"        }      ],
      "chapter" : [
        {
          "ix" : 1,
          "length" : 19.000,
          "startcell" : 1        },
        {
          "ix" : 2,
          "length" : 18.600,
          "startcell" : 2        },
        {
          "ix" : 3,
          "length" : 19.367,
          "startcell" : 3        },
        {
          "ix" : 4,
          "length" : 18.600,
          "startcell" : 4        },
        {
          "ix" : 5,
          "length" : 19.367,
          "startcell" : 5        }      ],
      "cell" : [
        {
          "ix" : 1,
          "length" : 19.000,
          "first_sector" : 0,
          "last_sector" : 1800        },
        {
          "ix" : 2,
          "length" : 18.600,
          "first_sector" : 1801,
          "last_sector" : 3508        },
        {
          "ix" : 3,
          "length" : 19.367,
          "first_sector" : 3509,
          "last_sector" : 5304        },
        {
          "ix" : 4,
          "length" : 18.600,
          "first_sector" : 5305,
          "last_sector" : 7010        },
        {
          "ix" : 5,
          "length" : 19.367,
          "first_sector" : 7011,
          "last_sector" : 8824        }      ],
      "subp" : [
        {
          "ix" : 1,
          "langcode" : "en",
          "language" : "English",
          "content" : "Undefined",
          "streamid" : "0x20"        },
        {
          "ix" : 2,
          "langcode" : "ru",
          "language" : "Russian",
          "content" : "Undefined",
          "streamid" : "0x21"        }      ]
    },
    {
      "ix" : 4,
      "length" : 60.967,
      "vts_id" : "DVDVIDEO-VTS",
      "vts" : 3,
      "ttn" : 1,
      "fps" : 29.97,
      "format" : "NTSC",
      "aspect" : "16/9",
      "width" : 720,
      "height" : 480,
      "df" : "Letterbox",
      "angles" : 1,
      "audio" : [
        {
          "ix" : 1,
          "langcode" : "fr",
          "language" : "Francais",
          "format" : "mpeg1",
          "frequency" : 48000,
          "quantization" : "20bit",
          "channels" : 2,
          "ap_mode" : 0,
          "content" : "Undefined",
          "streamid" : "0xc0"        }      ],
      "chapter" : [
        {
          "ix" : 1,
          "length" : 30.000,
          "startcell" : 1        },
        {
          "ix" : 2,
          "length" : 30.967,
          "startcell" : 2        }      ],
      "cell" : [
        {
          "ix" : 1,
          "length" : 30.000,
          "first_sector" : 0,
          "last_sector" : 2043        },
        {
          "ix" : 2,
          "length" : 30.967,
          "first_sector" : 2044,
          "last_sector" : 4098        }      ],
      "subp" : [
        {
          "ix" : 1,
          "langcode" : "de",
          "language" : "Deutsch",
          "content" : "Undefined",
          "streamid" : "0x20"        }      ]
    }
  ],
  "dvddiscid" : "fe361ea5ba0ae696b4b1abad675bcb5f",
  "longest_track" : 1
}
`;

/** `ffprobe -f dvdvideo -title 4 -show_format -show_streams -show_chapters -of json dvd-movie` (dispositions trimmed). */
const FFPROBE_MOVIE_T4 = `{
    "streams": [
        {
            "index": 0,
            "codec_name": "mpeg2video",
            "codec_type": "video",
            "width": 720,
            "height": 480,
            "sample_aspect_ratio": "32:27",
            "display_aspect_ratio": "16:9",
            "id": "0x1e0",
            "r_frame_rate": "30000/1001",
            "avg_frame_rate": "30000/1001",
            "time_base": "1/90000",
            "disposition": { "default": 0, "comment": 0, "forced": 0 }
        },
        {
            "index": 1,
            "codec_name": "mp1",
            "codec_type": "audio",
            "sample_fmt": "s16p",
            "sample_rate": "48000",
            "channels": 2,
            "channel_layout": "stereo",
            "id": "0x1c0",
            "bit_rate": "224000",
            "disposition": { "default": 0, "comment": 0, "forced": 0 },
            "tags": { "language": "fre" }
        },
        {
            "index": 2,
            "codec_name": "dvd_subtitle",
            "codec_type": "subtitle",
            "id": "0x20",
            "duration": "60.966667",
            "extradata_size": 136,
            "disposition": { "default": 0, "comment": 0, "forced": 0 },
            "tags": { "language": "ger", "VIEWPORT": "Widescreen" }
        }
    ],
    "chapters": [
        { "id": 0, "time_base": "1/90000", "start": 0, "start_time": "0.000000", "end": 2700000, "end_time": "30.000000" },
        { "id": 1, "time_base": "1/90000", "start": 2700000, "start_time": "30.000000", "end": 5487000, "end_time": "60.966667" }
    ],
    "format": {
        "filename": "/discs/dvd-movie",
        "nb_streams": 3,
        "format_name": "dvdvideo",
        "start_time": "0.000000",
        "duration": "60.966667",
        "probe_score": 25
    }
}
`;

/** The title table (TT_SRPT) of dvd-movie's VIDEO_TS.IFO, sector 1: four titles in three title sets. */
const MOVIE_TT_SRPT = '0004 0000 0000 0037 3c01 0005 0000 0101 0000 0020 3c01 0001 0000 0102 0000 0020 3c01 0002 0000 0201 0000 2734 3c01 0002 0000 0301 0000 3e8d';

function vmgIfo(ttSrptHex: string): Buffer {
  const buf = Buffer.alloc(2 * 2048);
  buf.write('DVDVIDEO-VMG', 0, 'latin1');
  buf.writeUInt32BE(1, 0xc4);
  Buffer.from(ttSrptHex.replace(/\s+/g, ''), 'hex').copy(buf, 2048);
  return buf;
}

/** An lsdvd track with the given cells, the rest from a typical PAL episode. */
function lsdvdTrack(ix: number, ttn: number, length: number, cells: [number, number][]): string {
  return JSON.stringify({
    ix,
    length,
    vts: 1,
    ttn,
    fps: 25,
    aspect: '16/9',
    width: 720,
    height: 576,
    angles: 1,
    audio: [{ ix: 1, langcode: 'ja', format: 'ac3', frequency: 48000, channels: 2, content: 'Undefined', streamid: '0x80' }],
    chapter: [{ ix: 1, length }],
    cell: cells.map(([first_sector, last_sector], i) => ({ ix: i + 1, length: length / cells.length, first_sector, last_sector })),
    subp: [],
  });
}

// ---- parsers ----------------------------------------------------------------------------------------

test('lsdvd: the title table with title sets, chapters, cells and streams', () => {
  const { discTitle, titles } = parseLsdvd(LSDVD_MOVIE);
  assert.equal(discTitle, 'DVD_MOVIE');
  assert.deepEqual(
    titles.map((t) => [t.number, t.vts, t.durationSeconds, t.chapters, t.angles]),
    [
      [1, 1, 94.934, 5, 1],
      [4, 3, 60.967, 2, 1],
    ],
  );
  const [t1, t4] = titles;
  assert.deepEqual(t1.chapterStarts, [0, 19, 37.6, 56.967, 75.567], 'the IFO chapter starts, summed from the chapter lengths');
  assert.equal(t1.sizeBytes, 8825 * 2048, 'cells 0..8824');
  assert.equal(t4.sizeBytes, 4099 * 2048);
  assert.deepEqual([t1.width, t1.height, t1.frameRate, t1.aspect, t1.videoCodec, t1.reader], [720, 480, '29.97', '16:9', 'Mpeg2', 'lsdvd']);
  assert.deepEqual(t1.audio, [
    { index: 0, streamId: 0x80, codec: 'AC3', language: 'eng', channels: 6, sampleRate: 48000 },
    { index: 1, streamId: 0x81, codec: 'AC3', language: 'rus', channels: 2, sampleRate: 48000 },
  ]);
  assert.deepEqual(t1.subtitles, [
    { index: 0, streamId: 0x20, language: 'eng' },
    { index: 1, streamId: 0x21, language: 'rus' },
  ]);
  assert.deepEqual(t4.audio, [{ index: 0, streamId: 0xc0, codec: 'MP2', language: 'fre', channels: 2, sampleRate: 48000 }], 'MPEG-1 layer II, by its stream id');
  assert.deepEqual(t4.subtitles, [{ index: 0, streamId: 0x20, language: 'ger' }], 'the language code, not lsdvd\'s localised name ("Deutsch")');
});

test('lsdvd: a folder has no disc title, and track names come from the code extension', () => {
  const out = LSDVD_MOVIE.replace('"title" : "DVD_MOVIE"', '"title" : "unknown"').replace('"content" : "Undefined",\n          "streamid" : "0x81"', '"content" : "Comments1",\n          "streamid" : "0x81"');
  const { discTitle, titles } = parseLsdvd(out);
  assert.equal(discTitle, undefined, '"unknown" is lsdvd for no label');
  assert.equal(titles[0].audio[1].name, 'Commentary');
  assert.equal(titles[0].audio[0].name, undefined, '"Undefined" is no name');
});

test('lsdvd: unescaped quotes, backslashes, control characters and broken UTF-8 in free text', () => {
  const broken = LSDVD_MOVIE.replace('"title" : "DVD_MOVIE"', '"title" : "MY "BEST" \\ DVD\u0001�"')
    .replace('"provider_id" : "DVDAuthor 0.7.2"', '"provider_id" : "Studio "X", Inc."')
    .replace('"length" : 60.967', '"length" : -nan')
    .replace('"streamid" : "0x20"        }      ]\n    }\n  ],', '"streamid" : "0x20"        },      ]\n    },\n  ],');
  assert.throws(() => JSON.parse(broken), 'the fixture really is broken');
  assert.doesNotThrow(() => JSON.parse(repairLsdvdJson(broken)));
  const { discTitle, titles } = parseLsdvd(broken);
  assert.equal(discTitle, 'MY "BEST" \\ DVD');
  assert.equal(titles.length, 2);
  assert.equal(titles[1].durationSeconds, 0, 'nan is no running time');
  assert.equal(titles[1].subtitles[0].language, 'ger');
});

test('lsdvd: output that is not a title table is an error, not an empty disc', () => {
  assert.throws(() => parseLsdvd(''), /no title table/);
  assert.throws(() => parseLsdvd('Can\'t find device /x\n'), /no title table/);
  assert.throws(() => parseLsdvd(LSDVD_MOVIE.slice(0, 900)), /not JSON/);
  assert.deepEqual(parseLsdvd('{ "title" : "X", "track" : [ ] }').titles, []);
});

test('ffprobe: one title in FFmpeg\'s stream order, MPEG audio by its stream id', () => {
  const t = parseFfprobeDvd(FFPROBE_MOVIE_T4, 4);
  assert.deepEqual(t, {
    number: 4,
    vts: 0,
    durationSeconds: 60.966667,
    chapters: 2,
    chapterStarts: [0, 30],
    angles: 1,
    width: 720,
    height: 480,
    frameRate: '29.97',
    aspect: '16:9',
    videoCodec: 'Mpeg2',
    audio: [{ index: 0, streamId: 0xc0, codec: 'MP2', language: 'fre', channels: 2, sampleRate: 48000 }],
    subtitles: [{ index: 0, streamId: 0x20, language: 'ger' }],
    sizeBytes: 0,
    reader: 'ffprobe',
  });
});

test('ffprobe: a single chapter, 16:9 subpicture variants, dispositions, LPCM', () => {
  const doc = {
    streams: [
      { codec_type: 'video', codec_name: 'mpeg2video', width: 720, height: 576, r_frame_rate: '25/1', display_aspect_ratio: '16:9' },
      { codec_type: 'audio', codec_name: 'pcm_dvd', id: '0xa0', channels: 2, sample_rate: '48000', tags: { language: 'eng' } },
      { codec_type: 'audio', codec_name: 'ac3', id: '0x81', channels: 2, sample_rate: '48000', disposition: { comment: 1 }, tags: { language: 'eng' } },
      { codec_type: 'subtitle', codec_name: 'dvd_subtitle', id: '0x20', tags: { language: 'eng', VIEWPORT: 'Widescreen' } },
      { codec_type: 'subtitle', codec_name: 'dvd_subtitle', id: '0x21', tags: { language: 'eng', VIEWPORT: 'Letterbox' } },
      { codec_type: 'subtitle', codec_name: 'dvd_subtitle', id: '0x22', disposition: { forced: 1 }, tags: { language: 'fr', VIEWPORT: 'Pan and Scan' } },
    ],
    chapters: [],
    format: { duration: '12.000000' },
  };
  const t = parseFfprobeDvd(JSON.stringify(doc), 2);
  assert.equal(t.chapters, 1, 'FFmpeg leaves out a lone chapter; the title still has one');
  assert.deepEqual(t.chapterStarts, [0]);
  assert.equal(t.frameRate, '25');
  assert.deepEqual(
    t.audio.map((a) => [a.codec, a.name]),
    [
      ['LPCM', undefined],
      ['AC3', 'Commentary'],
    ],
  );
  assert.deepEqual(
    t.subtitles.map((s) => [s.index, s.streamId, s.language, s.name]),
    [
      [0, 0x20, 'eng', undefined],
      [1, 0x21, 'eng', 'Letterbox'],
      [2, 0x22, 'fre', 'Pan and Scan, Forced'],
    ],
  );
});

test('ffprobe: no title, no video, no JSON', () => {
  assert.throws(() => parseFfprobeDvd('{\n\n}', 9), /no title 9/);
  assert.throws(() => parseFfprobeDvd(JSON.stringify({ streams: [{ codec_type: 'audio', codec_name: 'ac3' }], format: {} }), 3), /no video/);
  assert.throws(() => parseFfprobeDvd('Title 9 not found', 9), /title 9/);
});

test('VIDEO_TS.IFO: the title table names every title\'s title set', () => {
  assert.deepEqual(parseVmgTitleTable(vmgIfo(MOVIE_TT_SRPT)), [
    { number: 1, vts: 1, ttn: 1, chapters: 5, angles: 1 },
    { number: 2, vts: 1, ttn: 2, chapters: 1, angles: 1 },
    { number: 3, vts: 2, ttn: 1, chapters: 2, angles: 1 },
    { number: 4, vts: 3, ttn: 1, chapters: 2, angles: 1 },
  ]);
  assert.throws(() => parseVmgTitleTable(Buffer.alloc(4096)), /not a DVD-Video manager IFO/);
  const noTable = vmgIfo(MOVIE_TT_SRPT);
  noTable.writeUInt32BE(9, 0xc4);
  assert.throws(() => parseVmgTitleTable(noTable), /no title table/);
});

test('sizes from the title set\'s VOBs are shared out by duration, never above the DVD maximum rate', () => {
  const base = parseFfprobeDvd(FFPROBE_MOVIE_T4, 1);
  const titles: DvdTitleInfo[] = [
    { ...base, number: 1, vts: 1, durationSeconds: 60 },
    { ...base, number: 2, vts: 1, durationSeconds: 30 },
    { ...base, number: 3, vts: 2, durationSeconds: 10 },
    { ...base, number: 4, vts: 0, durationSeconds: 10 },
  ];
  const sized = shareTitleSetBytes(titles, new Map([[1, 90_000_000], [2, 1e12]]));
  assert.deepEqual(
    sized.map((t) => t.sizeBytes),
    [60_000_000, 30_000_000, 12_600_000, 0],
  );
});

test('a title that plays a lower title\'s program chain is listed once; equal length alone is not enough', () => {
  const doc = `{ "title" : "SHOW", "track" : [ ${[
    lsdvdTrack(1, 1, 60, [[0, 999]]),
    lsdvdTrack(2, 2, 60, [[1000, 1999]]),
    lsdvdTrack(3, 3, 60, [[0, 999]]),
    lsdvdTrack(4, 1, 60, [[0, 999]]),
  ].join(', ')} ] }`;
  const { titles } = parseLsdvd(doc);
  const { kept, dropped } = dropSameProgramChain(titles);
  assert.deepEqual(
    kept.map((t) => t.number),
    [1, 2],
  );
  assert.deepEqual(dropped, [
    { number: 3, sameAs: 1 },
    { number: 4, sameAs: 1 },
  ]);
  // titles from a reader that knows no program chain are never merged
  const probed = [parseFfprobeDvd(FFPROBE_MOVIE_T4, 1), parseFfprobeDvd(FFPROBE_MOVIE_T4, 2)];
  assert.equal(dropSameProgramChain(probed).kept.length, 2);
});

test('a silent title with almost no data is a still-picture gallery; a silent film or an unknown size is not', () => {
  const base = { number: 1, vts: 1, chapters: 33, angles: 1, width: 720, height: 480, frameRate: '29.97', videoCodec: 'Mpeg2', subtitles: [], reader: 'lsdvd' as const };
  const sound = [{ codec: 'AC3', language: '', channels: 2, streamId: 0x80 }] as never;
  assert.equal(isStillGallery({ ...base, durationSeconds: 330, sizeBytes: 4_057_088, audio: [] }), true);
  assert.equal(isStillGallery({ ...base, durationSeconds: 300, sizeBytes: 23_502_848, audio: [] }), true);
  assert.equal(isStillGallery({ ...base, durationSeconds: 325, sizeBytes: 38_492_160, audio: sound }), false);
  assert.equal(isStillGallery({ ...base, durationSeconds: 300, sizeBytes: 300 * 500_000, audio: [] }), false);
  assert.equal(isStillGallery({ ...base, durationSeconds: 300, sizeBytes: 0, audio: [] }), false);
});

test('DiscTitles: numbered after the minimum, keyed by the disc\'s own title number, never by a source file', () => {
  const { titles } = parseLsdvd(LSDVD_MOVIE);
  const extra: DvdTitleInfo = { ...titles[1], number: 2, durationSeconds: 12, sizeBytes: 0, chapters: 1, chapterStarts: [0] };
  const all = dvdTitles([titles[1], extra, titles[0]], 0);
  assert.deepEqual(
    all.map((t) => [t.id, t.sourceTitleId, t.name, t.fileName]),
    [
      [0, '01', 'Title 1', 'title_t00.mkv'],
      [1, '02', 'Title 2', 'title_t01.mkv'],
      [2, '04', 'Title 4', 'title_t02.mkv'],
    ],
  );
  assert.ok(all[1].sizeBytes > 0, 'a title without a size from the disc gets one from its running time');
  const long = dvdTitles([titles[1], extra, titles[0]], 30);
  assert.deepEqual(
    long.map((t) => [t.id, t.sourceTitleId]),
    [
      [0, '01'],
      [1, '04'],
    ],
  );
  const t = long[0];
  assert.equal(t.sourceFile, undefined, 'RexDB keys DVD titles by their index');
  assert.deepEqual(
    { duration: t.durationSeconds, size: t.sizeBytes, chapters: t.chapters, video: [t.videoCodec, t.resolution, t.frameRate], audio: t.audio, subtitles: t.subtitles },
    { duration: 94, size: 8825 * 2048, chapters: 5, video: ['Mpeg2', '720x480', '29.97'], audio: ['AC3 6ch eng', 'AC3 2ch rus'], subtitles: ['VOBSUB eng', 'VOBSUB rus'] },
  );
  assert.equal(t.audioTracks?.[0].label, 'English · AC3 5.1');
  assert.deepEqual(dvdTitles([{ ...extra, durationSeconds: 0 }], 0), [], 'a title without a running time is no title');
});

// ---- the synthetic discs ----------------------------------------------------------------------------

const DISCS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../test-media/discs');
const has = (cmd: string, arg: string) => !spawnSync(cmd, [arg], { stdio: 'ignore' }).error;
const haveLsdvd = has('lsdvd', '-V');
const haveFfprobe = has('ffprobe', '-version');
const haveDiscs = fs.existsSync(path.join(DISCS, 'dvd-movie', 'VIDEO_TS')) && fs.existsSync(path.join(DISCS, 'dvd-series.iso'));
const skip = !haveDiscs ? 'no synthetic discs (scripts/make-test-discs.sh)' : !haveLsdvd || !haveFfprobe ? 'lsdvd and ffprobe are not both on the PATH' : false;

const tools = (over: { lsdvd?: boolean; ffprobe?: boolean } = {}): NativeToolsInfo => ({
  available: true,
  ffmpeg: { available: true, path: 'ffmpeg', major: 7, bluray: true, dvdvideo: true, flac: true },
  ffprobe: { available: over.ffprobe ?? true, path: 'ffprobe' },
  lsdvd: { available: over.lsdvd ?? true, path: 'lsdvd' },
  iso: { available: false, path: '7z' },
  canReadBlurayFolder: true,
  canReadBlurayIso: false,
  canReadDvdFolder: true,
  canReadDvdIso: true,
  missing: [],
  checkedAt: '2026-01-01T00:00:00.000Z',
});

const disc = (name: string): NativeSource => {
  const p = path.join(DISCS, name);
  const iso = name.endsWith('.iso');
  return { kind: 'dvd', container: iso ? 'iso' : 'folder', path: p, source: `${iso ? 'iso' : 'file'}:${p}` };
};

/** What a title list is compared by: everything but sizes. */
const shape = (titles: Awaited<ReturnType<typeof scanDvd>>['titles']) =>
  titles.map((t) => ({ id: t.id, key: t.sourceTitleId, name: t.name, file: t.sourceFile, s: t.durationSeconds, ch: t.chapters, v: [t.videoCodec, t.resolution, t.frameRate], a: t.audio, sub: t.subtitles }));

const MOVIE = [
  { id: 0, key: '01', name: 'Title 1', file: undefined, s: 94, ch: 5, v: ['Mpeg2', '720x480', '29.97'], a: ['AC3 6ch eng', 'AC3 2ch rus'], sub: ['VOBSUB eng', 'VOBSUB rus'] },
  { id: 1, key: '02', name: 'Title 2', file: undefined, s: 12, ch: 1, v: ['Mpeg2', '720x480', '29.97'], a: ['AC3 6ch eng', 'AC3 2ch rus'], sub: [] },
  { id: 2, key: '03', name: 'Title 3', file: undefined, s: 39, ch: 2, v: ['Mpeg2', '720x480', '29.97'], a: ['LPCM 2ch eng'], sub: [] },
  { id: 3, key: '04', name: 'Title 4', file: undefined, s: 60, ch: 2, v: ['Mpeg2', '720x480', '29.97'], a: ['MP2 2ch fre'], sub: ['VOBSUB ger'] },
];

const episode = (id: number, n: number, s: number) => ({ id, key: `0${n}`, name: `Title ${n}`, file: undefined, s, ch: 3, v: ['Mpeg2', '720x576', '25'], a: ['AC3 2ch jpn', 'AC3 2ch eng'], sub: ['VOBSUB eng'] });
const SERIES_EPISODES = [episode(0, 2, 60), episode(1, 3, 61), episode(2, 4, 60), episode(3, 5, 62)];

test('dvd-movie, folder and image: four titles in three title sets, every stream with its language', { skip }, async () => {
  const folder = await scanDvd(disc('dvd-movie'), { minLengthSeconds: 0, tools: tools() });
  assert.equal(folder.type, 'dvd');
  assert.equal(folder.volumeName, '', 'a copied folder has no volume label');
  assert.equal(folder.name, 'dvd-movie');
  assert.deepEqual(shape(folder.titles), MOVIE);
  assert.deepEqual(
    folder.titles.map((t) => t.sizeBytes),
    [8825, 1167, 5965, 4099].map((sectors) => sectors * 2048),
    'the cells of each title',
  );
  assert.equal(folder.titles[2].audioTracks?.[0].lossless, true, 'LPCM');

  const image = await scanDvd(disc('dvd-movie.iso'), { minLengthSeconds: 0, tools: tools() });
  assert.equal(image.volumeName, 'DVD_MOVIE');
  assert.equal(image.name, 'DVD_MOVIE');
  assert.deepEqual(image.titles, folder.titles, 'the image reads exactly like the folder');
});

test('dvd-series: the extra is title 1, so the episodes keep their own numbers 02-05 after the minimum', { skip }, async () => {
  const info = await scanDvd(disc('dvd-series'), { minLengthSeconds: 30, tools: tools() });
  assert.deepEqual(shape(info.titles), SERIES_EPISODES);
  assert.ok(info.messages.some((m) => /1 title\(s\) shorter than 30s left out \(title 1\)/.test(m)), info.messages.join('\n'));

  const all = await scanDvd(disc('dvd-series.iso'), { minLengthSeconds: 0, tools: tools() });
  assert.equal(all.volumeName, 'DVD_SERIES');
  assert.deepEqual(
    all.titles.map((t) => [t.sourceTitleId, t.durationSeconds]),
    [
      ['01', 8],
      ['02', 60],
      ['03', 61],
      ['04', 60],
      ['05', 62],
    ],
    'episodes 1 and 3 have the same length and chapters, and are still two titles',
  );
  assert.ok(!all.messages.some((m) => /same program chain/.test(m)));
});

test('without lsdvd: ffprobe reads every title, the folder\'s title table and sizes from VIDEO_TS', { skip }, async () => {
  const movie = await scanDvd(disc('dvd-movie'), { minLengthSeconds: 0, tools: tools({ lsdvd: false }) });
  assert.deepEqual(shape(movie.titles), MOVIE);
  const vobs = [20463616, 20463616, 12216320, 8394752];
  movie.titles.forEach((t, i) => assert.ok(t.sizeBytes > 0 && t.sizeBytes <= vobs[i], `title ${t.sourceTitleId}: ${t.sizeBytes}`));

  const series = await scanDvd(disc('dvd-series'), { minLengthSeconds: 30, tools: tools({ lsdvd: false }) });
  assert.deepEqual(shape(series.titles), SERIES_EPISODES);
  const total = series.titles.reduce((sum, t) => sum + t.sizeBytes, 0);
  assert.ok(total < 39845888 && total > 39845888 * 0.9, `the episodes share the title set's VOB: ${total}`);

  const image = await scanDvd(disc('dvd-series.iso'), { minLengthSeconds: 0, tools: tools({ lsdvd: false }) });
  assert.deepEqual(
    image.titles.map((t) => t.sourceTitleId),
    ['01', '02', '03', '04', '05'],
    'an image is probed title by title until there is no next one',
  );
  assert.ok(image.titles.every((t) => t.sizeBytes > 0));
});

test('without ffprobe: lsdvd\'s streams, with a warning about their order', { skip }, async () => {
  const info = await scanDvd(disc('dvd-movie'), { minLengthSeconds: 0, tools: tools({ ffprobe: false }) });
  assert.deepEqual(shape(info.titles), MOVIE);
  assert.ok(info.messages.some((m) => /ffprobe is not available/.test(m)));
});

test('one title read again for the rip, in FFmpeg\'s order; a missing title is refused', { skip }, async () => {
  const t4 = await readDvdTitle(disc('dvd-movie'), 4, { tools: tools() });
  assert.equal(t4.reader, 'ffprobe');
  assert.deepEqual([t4.vts, t4.chapters, t4.sizeBytes], [3, 2, 4099 * 2048], 'lsdvd adds the title set and the cells');
  assert.deepEqual(t4.audio, [{ index: 0, streamId: 0xc0, codec: 'MP2', language: 'fre', channels: 2, sampleRate: 48000 }]);
  assert.deepEqual(t4.subtitles, [{ index: 0, streamId: 0x20, language: 'ger' }]);
  const t3 = await readDvdTitle(disc('dvd-movie.iso'), 3, { tools: tools({ lsdvd: false }) });
  assert.deepEqual(
    t3.audio.map((a) => [a.codec, a.streamId, a.language]),
    [['LPCM', 0xa0, 'eng']],
  );
  const viaLsdvd = await readDvdTitle(disc('dvd-movie'), 4, { tools: tools({ ffprobe: false }) });
  assert.deepEqual(viaLsdvd.audio, t4.audio);
  await assert.rejects(readDvdTitle(disc('dvd-movie'), 9, { tools: tools() }), /no title 9/);
  await assert.rejects(readDvdTitle(disc('dvd-movie'), 9, { tools: tools({ ffprobe: false }) }), /no title 9/);
  await assert.rejects(readDvdTitle(disc('dvd-movie'), 0, { tools: tools() }), /not a DVD title number/);
});

test('a cancelled scan stops, and no error text looks like MakeMKV failing to open a drive', { skip }, async () => {
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(scanDvd(disc('dvd-movie'), { minLengthSeconds: 0, tools: tools(), signal: abort.signal }), /cancelled/);
  const missing: NativeSource = { ...disc('dvd-movie'), path: path.join(DISCS, 'no-such-disc') };
  const err = await scanDvd(missing, { minLengthSeconds: 0, tools: tools() }).then(
    () => null,
    (e: Error) => e,
  );
  assert.ok(err, 'a folder that is not there cannot be read');
  assert.doesNotMatch(err.message, /could not open the disc|failed to open disc/i);
});
