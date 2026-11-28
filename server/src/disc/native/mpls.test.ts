import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BdParseError, bdCodec, bdStreamKind, chapterStarts, parseClpi, parseMpls } from './mpls.js';
import type { BdMark, BdPlayItem } from './types.js';

// The synthetic bd-movie disc's playlists and clip information (see fixtures/README.md).
const FIXTURES = fileURLToPath(new URL('./fixtures/bd-movie/', import.meta.url));
const fixture = (name: string) => fs.readFileSync(FIXTURES + name);
// The generated test media, when it is there (it is not in the repository).
const TEST_DISC = fileURLToPath(new URL('../../../../test-media/discs/', import.meta.url));

const T = 45_000;
const sec = (s: number) => Math.round(s * T);

// ---- a small MPLS writer, so each case states only what it is about --------------------------------------

const u8 = (n: number) => Buffer.from([n & 0xff]);
const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const ascii = (s: string) => Buffer.from(s, 'latin1');
const cat = (...parts: Buffer[]) => Buffer.concat(parts);
/** A length-prefixed field: u8 or u16 or u32 length, then the bytes. */
const withLen = (bytes: number, body: Buffer) => cat(bytes === 1 ? u8(body.length) : bytes === 2 ? u16(body.length) : u32(body.length), body);

interface StreamSpec {
  /** stream_entry type: 1 main clip, 2 / 4 a sub path's clip, 3 in-mux sub path. */
  type?: number;
  pid: number;
  coding: number;
  /** The attribute bytes after the coding type. */
  attr: Buffer;
  /** Padding after the entry and the attributes, as discs have. */
  pad?: number;
}

function streamBytes(s: StreamSpec): Buffer {
  const type = s.type ?? 1;
  const ids = type === 2 ? Buffer.from([0, 0]) : type === 3 || type === 4 ? Buffer.from([0]) : Buffer.alloc(0);
  const entry = cat(u8(type), ids, u16(s.pid), Buffer.alloc(s.pad ?? 0));
  const attrs = cat(u8(s.coding), s.attr, Buffer.alloc(s.pad ?? 0));
  return cat(withLen(1, entry), withLen(1, attrs));
}

const video = (pid: number, coding = 0x1b, format = 6, rate = 1, extra = Buffer.alloc(0)): StreamSpec => ({ pid, coding, attr: cat(u8((format << 4) | rate), extra) });
const audio = (pid: number, coding: number, lang: string, pres = 6, rate = 1): StreamSpec => ({ pid, coding, attr: cat(u8((pres << 4) | rate), ascii(lang)) });
const pg = (pid: number, lang: string): StreamSpec => ({ pid, coding: 0x90, attr: ascii(lang) });

interface StnSpec {
  video?: StreamSpec[];
  audio?: StreamSpec[];
  pg?: StreamSpec[];
  pipPg?: StreamSpec[];
  ig?: StreamSpec[];
  /** With the ids of the primary audio streams each can be mixed with. */
  secondaryAudio?: { s: StreamSpec; refs: number[] }[];
  secondaryVideo?: { s: StreamSpec; audioRefs: number[]; pgRefs: number[] }[];
  dv?: StreamSpec[];
}

const refs = (ids: number[]) => cat(u8(ids.length), u8(0), Buffer.from(ids), ids.length % 2 ? u8(0) : Buffer.alloc(0));

function stnBytes(stn: StnSpec): Buffer {
  const counts = [stn.video, stn.audio, stn.pg, stn.ig, stn.secondaryAudio, stn.secondaryVideo, stn.pipPg, stn.dv].map((l) => (l ?? []).length);
  const body = cat(
    u16(0),
    Buffer.from(counts),
    Buffer.alloc(4),
    ...(stn.video ?? []).map(streamBytes),
    ...(stn.audio ?? []).map(streamBytes),
    ...(stn.pg ?? []).map(streamBytes),
    ...(stn.pipPg ?? []).map(streamBytes),
    ...(stn.ig ?? []).map(streamBytes),
    ...(stn.secondaryAudio ?? []).map((a) => cat(streamBytes(a.s), refs(a.refs))),
    ...(stn.secondaryVideo ?? []).map((v) => cat(streamBytes(v.s), refs(v.audioRefs), refs(v.pgRefs))),
    ...(stn.dv ?? []).map(streamBytes),
  );
  return withLen(2, body);
}

interface ItemSpec {
  clip: string;
  inTime: number;
  outTime: number;
  cc?: number;
  stcId?: number;
  /** The other angles' clips of a multi-angle item. */
  angles?: string[];
  stn?: StnSpec;
}

function itemBytes(it: ItemSpec): Buffer {
  const multi = it.angles ? 1 : 0;
  const angleBlock = it.angles ? cat(u8(it.angles.length + 1), u8(0), ...it.angles.map((c) => cat(ascii(c), ascii('M2TS'), u8(0)))) : Buffer.alloc(0);
  const body = cat(
    ascii(it.clip),
    ascii('M2TS'),
    u16((multi << 4) | (it.cc ?? 1)),
    u8(it.stcId ?? 0),
    u32(it.inTime),
    u32(it.outTime),
    Buffer.alloc(8), // UO mask
    u8(0), // random access flag
    u8(0), // still mode
    u16(0), // still time
    angleBlock,
    stnBytes(it.stn ?? { video: [video(0x1011)] }),
  );
  return withLen(2, body);
}

interface MarkSpec {
  type?: number;
  item: number;
  time: number;
}

/** A whole .mpls: header, AppInfoPlayList, PlayList, PlayListMark. */
function mpls(opts: { version?: string; items: ItemSpec[]; marks?: MarkSpec[]; subPaths?: Buffer }): Buffer {
  const appInfo = withLen(4, cat(u8(0), u8(1), u16(0), Buffer.alloc(8), u16(0)));
  const list = withLen(4, cat(u16(0), u16(opts.items.length), u16(opts.subPaths ? 1 : 0), ...opts.items.map(itemBytes), opts.subPaths ?? Buffer.alloc(0)));
  const marks = opts.marks ?? [{ item: 0, time: opts.items[0]?.inTime ?? 0 }];
  const markBlock = withLen(4, cat(u16(marks.length), ...marks.map((m) => cat(u8(0), u8(m.type ?? 1), u16(m.item), u32(m.time), u16(0xffff), u32(0)))));
  const listStart = 40 + appInfo.length;
  const markStart = listStart + list.length;
  return cat(ascii('MPLS'), ascii(opts.version ?? '0200'), u32(listStart), u32(markStart), u32(0), Buffer.alloc(20), appInfo, list, markBlock);
}

/** Either a result or a BdParseError: nothing else may come out of the parser. */
function parsesOrRefuses(fn: () => unknown, label: string): 'ok' | 'refused' {
  try {
    fn();
    return 'ok';
  } catch (e) {
    assert.ok(e instanceof BdParseError, `${label}: threw ${(e as Error)?.name}: ${(e as Error)?.message}`);
    return 'refused';
  }
}

// ---- the synthetic disc ---------------------------------------------------------------------------------

test('the main feature playlist: one clip, the STN in table order, a chapter every 20 s', () => {
  const pl = parseMpls(fixture('00800.mpls'), '00800.mpls');
  assert.equal(pl.file, '00800.mpls');
  assert.equal(pl.number, 800);
  assert.deepEqual(pl.playItems, [{ clip: '00000', codecId: 'M2TS', inTime: 27_000_000, outTime: 35_551_042, connectionCondition: 1, stcId: 0 }]);
  assert.equal(pl.durationSeconds, 8_551_042 / T, '190.023156 s, the duration mkvmerge reports');
  assert.deepEqual(pl.chapters, [0, 20, 40, 60, 80, 100, 120, 140, 160, 180]);
  assert.equal(pl.marks.length, 10);
  assert.deepEqual(pl.marks[1], { type: 1, playItem: 0, time: 27_000_000 + 20 * T });
  assert.deepEqual(pl.streams, [
    { kind: 'video', pid: 0x1011, codingType: 0x1b, codec: 'Mpeg4', language: '', resolution: '1920x1080', frameRate: '23.976', videoFormat: 6, frameRateCode: 1 },
    { kind: 'audio', pid: 0x1100, codingType: 0x81, codec: 'AC3', language: 'eng', channels: 6, sampleRate: 48_000, audioPresentation: 6, sampleRateCode: 1 },
    { kind: 'audio', pid: 0x1101, codingType: 0x82, codec: 'DTS', language: 'rus', channels: 6, sampleRate: 48_000, audioPresentation: 6, sampleRateCode: 1 },
    { kind: 'audio', pid: 0x1102, codingType: 0x80, codec: 'LPCM', language: 'jpn', channels: 2, sampleRate: 48_000, audioPresentation: 3, sampleRateCode: 1 },
    { kind: 'subtitle', pid: 0x1200, codingType: 0x90, codec: 'PGS', language: 'eng' },
    { kind: 'subtitle', pid: 0x1201, codingType: 0x90, codec: 'PGS', language: 'rus' },
  ]);
});

test('a byte copy and a same-item playlist read the same play items, the marks tell them apart', () => {
  const main = parseMpls(fixture('00800.mpls'), '00800.mpls');
  const copy = parseMpls(fixture('00802.mpls'), '00802.mpls');
  const oneMark = parseMpls(fixture('00803.mpls'), '00803.mpls');
  assert.deepEqual(copy.playItems, main.playItems);
  assert.deepEqual(oneMark.playItems, main.playItems);
  assert.deepEqual(oneMark.streams, main.streams);
  assert.deepEqual(oneMark.chapters, [0]);
  assert.equal(copy.number, 802);
});

test('the extra: a stereo AC-3 track, one chapter', () => {
  const pl = parseMpls(fixture('00801.mpls'), '00801.mpls');
  assert.equal(pl.durationSeconds, 30.03);
  assert.deepEqual(pl.chapters, [0]);
  assert.deepEqual(
    pl.streams.map((s) => [s.kind, s.pid, s.codec, s.language, s.channels]),
    [
      ['video', 0x1011, 'Mpeg4', '', undefined],
      ['audio', 0x1100, 'AC3', 'eng', 2],
    ],
  );
});

test('a source split into three clips (connection condition 6) adds up to one continuous playlist', () => {
  const pl = parseMpls(fixture('00810.mpls'), '00810.mpls');
  assert.deepEqual(
    pl.playItems.map((p) => [p.clip, p.connectionCondition, p.inTime, p.outTime]),
    [
      ['00010', 1, sec(600), sec(610.01)],
      ['00011', 6, sec(610.01), sec(620.02)],
      ['00012', 6, sec(620.02), sec(630.03)],
    ],
  );
  assert.equal(pl.durationSeconds, 30.03);
  assert.deepEqual(
    pl.streams.map((s) => [s.pid, s.codec, s.language]),
    [
      [0x1011, 'Mpeg4', ''],
      [0x1100, 'AC3', 'eng'],
      [0x1101, 'AC3', 'jpn'],
      [0x1200, 'PGS', 'eng'],
    ],
  );
});

test('seamless branching (connection condition 5): chapters are counted across items, not on the clips\' clocks', () => {
  const pl = parseMpls(fixture('00811.mpls'), '00811.mpls');
  assert.deepEqual(
    pl.playItems.map((p) => [p.clip, p.connectionCondition, p.inTime, p.outTime]),
    [
      ['00010', 1, sec(600), sec(610.01)],
      // an independently authored clip: its clock starts at 600 s again
      ['00013', 5, sec(600), sec(607.007)],
      ['00012', 5, sec(620.02), sec(630.03)],
    ],
  );
  assert.equal(pl.durationSeconds, 27.027);
  assert.deepEqual(pl.chapters, [0, 10.01, 17.017]);
});

test('the obfuscation loop: one short clip forty times, longer than the main feature', () => {
  const pl = parseMpls(fixture('00820.mpls'), '00820.mpls');
  assert.equal(pl.playItems.length, 40);
  assert.ok(pl.playItems.every((p) => p.clip === '00020' && p.inTime === sec(600) && p.outTime === sec(605.005)));
  assert.equal(pl.durationSeconds, 200.2);
  assert.equal(pl.chapters.length, 40);
  assert.equal(pl.chapters[39], 195.195);
});

test('clip information: recording rate, the STC sequence, the streams by PID', () => {
  const main = parseClpi(fixture('00000.clpi'), '00000');
  assert.equal(main.clip, '00000');
  assert.equal(main.recordingRate, 6_000_000, '48 Mbit/s, in bytes per second');
  assert.deepEqual(main.sequences, [{ stcId: 0, start: sec(600), end: 35_551_042 }]);
  assert.deepEqual(
    main.streams.map((s) => [s.kind, s.pid, s.codec, s.language, s.channels, s.sampleRate, s.resolution, s.frameRate]),
    [
      ['video', 0x1011, 'Mpeg4', '', undefined, undefined, '1920x1080', '23.976'],
      ['audio', 0x1100, 'AC3', 'eng', 6, 48_000, undefined, undefined],
      ['audio', 0x1101, 'DTS', 'rus', 6, 48_000, undefined, undefined],
      ['audio', 0x1102, 'LPCM', 'jpn', 2, 48_000, undefined, undefined],
      ['subtitle', 0x1200, 'PGS', 'eng', undefined, undefined, undefined, undefined],
      ['subtitle', 0x1201, 'PGS', 'rus', undefined, undefined, undefined, undefined],
    ],
  );
  const extra = parseClpi(fixture('00001.clpi'), '00001.clpi');
  assert.equal(extra.clip, '00001', 'the name may carry its extension');
  assert.deepEqual(extra.sequences, [{ stcId: 0, start: sec(600), end: sec(630.03) }]);
  assert.equal(parseClpi(fixture('00013.clpi'), 'BDMV/CLIPINF/00013.clpi').sequences[0].end, sec(607.007));
});

test('a .clpi is not a playlist, and the other way round', () => {
  assert.throws(() => parseMpls(fixture('00000.clpi'), '00000.mpls'), BdParseError);
  assert.throws(() => parseClpi(fixture('00800.mpls'), '00800'), BdParseError);
});

// ---- hand-built playlists ---------------------------------------------------------------------------------

test('the builder writes what the disc tools write', () => {
  // the same fields as 00801 give the same parse
  const built = mpls({ items: [{ clip: '00001', inTime: sec(600), outTime: sec(630.03), stn: { video: [video(0x1011)], audio: [audio(0x1100, 0x81, 'eng', 3)] } }] });
  const disc = parseMpls(fixture('00801.mpls'), '00801.mpls');
  assert.deepEqual(parseMpls(built, '00801.mpls'), disc);
});

test('every stream kind of the STN, in table order, with the secondary ones flagged', () => {
  const buf = mpls({
    items: [
      {
        clip: '00005',
        inTime: 0,
        outTime: sec(100),
        stn: {
          video: [video(0x1011, 0x24, 8, 6, Buffer.from([0x12, 0x80]))], // HEVC 2160p50 with the UHD HDR byte(s) after
          audio: [audio(0x1100, 0x83, 'eng', 6, 4), audio(0x1101, 0x86, 'FRE', 12, 12), audio(0x1102, 0x84, 'ger', 3, 1)],
          pg: [pg(0x1200, 'eng'), { pid: 0x1800, coding: 0x92, attr: cat(u8(1), ascii('jpn')) }],
          pipPg: [pg(0x1a00, 'spa')],
          ig: [{ pid: 0x1400, coding: 0x91, attr: ascii('eng') }],
          secondaryAudio: [{ s: audio(0x1a00, 0xa1, 'eng', 3), refs: [0] }, { s: audio(0x1a01, 0xa2, 'eng', 3), refs: [0, 1] }],
          secondaryVideo: [{ s: video(0x1b00, 0x1b, 5, 7), audioRefs: [0, 1, 2], pgRefs: [0] }],
          dv: [video(0x1015, 0x24, 8, 6, Buffer.from([0x00, 0x00]))],
        },
      },
    ],
  });
  const pl = parseMpls(buf, '00005.mpls');
  assert.deepEqual(
    pl.streams.map((s) => [s.kind, s.pid, s.codec, s.language, s.secondary ?? false]),
    [
      ['video', 0x1011, 'HEVC', '', false],
      ['audio', 0x1100, 'TrueHD', 'eng', false],
      ['audio', 0x1101, 'DTS-HD MA', 'fre', false],
      ['audio', 0x1102, 'E-AC3', 'ger', false],
      ['subtitle', 0x1200, 'PGS', 'eng', false],
      ['text', 0x1800, 'TextST', 'jpn', false],
      ['subtitle', 0x1a00, 'PGS', 'spa', true],
      ['interactive', 0x1400, 'IG', 'eng', false],
      ['audio', 0x1a00, 'E-AC3', 'eng', true],
      ['audio', 0x1a01, 'DTS Express', 'eng', true],
      ['video', 0x1b00, 'Mpeg4', '', true],
      ['video', 0x1015, 'HEVC', '', true],
    ],
  );
  const [hevc, truehd, dtsMa] = pl.streams;
  assert.deepEqual([hevc.resolution, hevc.frameRate, hevc.videoFormat, hevc.frameRateCode], ['3840x2160', '50', 8, 6]);
  assert.deepEqual([truehd.channels, truehd.sampleRate], [6, 96_000]);
  assert.deepEqual([dtsMa.channels, dtsMa.sampleRate, dtsMa.audioPresentation, dtsMa.sampleRateCode], [6, 192_000, 12, 12]);
  assert.deepEqual([pl.streams[10].resolution, pl.streams[10].frameRate], ['1280x720', '59.94']);
});

test('a stream in a sub path\'s clip is listed but flagged, since the main clip does not carry it', () => {
  const pl = parseMpls(
    mpls({
      items: [
        {
          clip: '00001',
          inTime: 0,
          outTime: sec(10),
          stn: {
            video: [video(0x1011)],
            audio: [audio(0x1100, 0x81, 'eng'), { ...audio(0x1101, 0x81, 'ita'), type: 2 }, { ...audio(0x1102, 0x81, 'spa'), type: 3 }],
            pg: [{ ...pg(0x1200, 'ita'), type: 4 }],
          },
        },
      ],
    }),
    '00001.mpls',
  );
  assert.deepEqual(
    pl.streams.map((s) => [s.pid, s.language, s.secondary ?? false]),
    [
      [0x1011, '', false],
      [0x1100, 'eng', false],
      [0x1101, 'ita', true],
      // type 3: a sub path's stream multiplexed into the main clip, so FFmpeg sees it
      [0x1102, 'spa', false],
      [0x1200, 'ita', true],
    ],
  );
});

test('padding after an entry or its attributes is skipped, not misread', () => {
  const padded = { ...audio(0x1100, 0x81, 'eng'), pad: 5 };
  const pl = parseMpls(mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10), stn: { video: [{ ...video(0x1011), pad: 3 }], audio: [padded, audio(0x1101, 0x82, 'rus')] } }] }), '00001.mpls');
  assert.deepEqual(
    pl.streams.map((s) => [s.pid, s.codec, s.language]),
    [
      [0x1011, 'Mpeg4', ''],
      [0x1100, 'AC3', 'eng'],
      [0x1101, 'DTS', 'rus'],
    ],
  );
});

test('an unknown coding type keeps its section\'s kind, is named by number and is never ripped', () => {
  const pl = parseMpls(mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10), stn: { video: [video(0x1011)], audio: [{ pid: 0x1100, coding: 0x87, attr: Buffer.from([0x61, 0x65, 0x6e, 0x67]) }] } }] }), '00001.mpls');
  assert.deepEqual(pl.streams[1], { kind: 'audio', pid: 0x1100, codingType: 0x87, codec: '0x87', language: '', secondary: true });
});

test('a blank or padded language is no language', () => {
  const pl = parseMpls(
    mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10), stn: { video: [video(0x1011)], audio: [audio(0x1100, 0x81, '\0\0\0'), audio(0x1101, 0x81, '   '), audio(0x1102, 0x81, 'und')] } }] }),
    '00001.mpls',
  );
  assert.deepEqual(
    pl.streams.slice(1).map((s) => s.language),
    ['', '', 'und'],
    'kept as stored; normaliseLanguage (model.ts) turns und into no language',
  );
});

test('a multi-angle item lists its other angles\' clips and the STN after them is still read', () => {
  const pl = parseMpls(
    mpls({
      items: [
        { clip: '00100', inTime: 0, outTime: sec(60), stn: { video: [video(0x1011)], audio: [audio(0x1100, 0x81, 'eng')] } },
        { clip: '00101', inTime: 0, outTime: sec(30), cc: 5, stcId: 1, angles: ['00102', '00103'], stn: { video: [video(0x1011)], audio: [audio(0x1100, 0x81, 'eng')] } },
      ],
      marks: [
        { item: 0, time: 0 },
        { item: 1, time: 0 },
      ],
    }),
    '00100.mpls',
  );
  assert.deepEqual(pl.playItems[1], { clip: '00101', codecId: 'M2TS', inTime: 0, outTime: sec(30), connectionCondition: 5, stcId: 1, angleClips: ['00102', '00103'] });
  assert.equal(pl.playItems[0].angleClips, undefined);
  assert.equal(pl.durationSeconds, 90);
  assert.deepEqual(pl.chapters, [0, 60]);
});

test('versions 0100 to 0300 are read, anything else is refused', () => {
  const items = [{ clip: '00001', inTime: 0, outTime: sec(10) }];
  for (const version of ['0100', '0200', '0240', '0300']) assert.equal(parseMpls(mpls({ version, items }), '00001.mpls').durationSeconds, 10, version);
  assert.throws(() => parseMpls(mpls({ version: '0400', items }), '00001.mpls'), (e: unknown) => e instanceof BdParseError && /unsupported version "0400"/.test(e.message));
  assert.throws(() => parseMpls(Buffer.from('HDMV0200'), '00001.mpls'), (e: unknown) => e instanceof BdParseError && /not a playlist/.test(e.message));
  assert.throws(() => parseMpls(Buffer.alloc(0), '00001.mpls'), BdParseError);
});

test('sub paths after the play items are not read and do not get in the way', () => {
  const subPath = withLen(4, cat(u8(0), u8(3), u16(0), u8(0), u8(0)));
  const pl = parseMpls(mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10) }], subPaths: subPath }), '00001.mpls');
  assert.equal(pl.playItems.length, 1);
});

test('a playlist without play items is read as empty, not refused', () => {
  const pl = parseMpls(mpls({ items: [], marks: [] }), '00009.mpls');
  assert.deepEqual([pl.playItems, pl.streams, pl.durationSeconds, pl.chapters], [[], [], 0, [0]]);
});

test('names that cannot be paths or playlists are refused', () => {
  const ok = mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10) }] });
  assert.equal(parseMpls(ok, 'BDMV/PLAYLIST/00001.MPLS').file, '00001.MPLS', 'the directory is dropped, the case kept');
  assert.throws(() => parseMpls(ok, 'playlist.mpls'), BdParseError);
  // a clip name is turned into a path by the scan and the rip
  for (const clip of ['../..', '0001a', '00\0 1']) {
    assert.throws(() => parseMpls(mpls({ items: [{ clip, inTime: 0, outTime: sec(10) }] }), '00001.mpls'), (e: unknown) => e instanceof BdParseError && /not five digits/.test(e.message), JSON.stringify(clip));
  }
  assert.throws(() => parseMpls(mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10), angles: ['../..'] }] }), '00001.mpls'), BdParseError);
  assert.throws(() => parseClpi(fixture('00001.clpi'), 'clip'), BdParseError);
});

test('an item that ends before it starts is refused', () => {
  assert.throws(() => parseMpls(mpls({ items: [{ clip: '00001', inTime: sec(10), outTime: sec(5) }] }), '00001.mpls'), (e: unknown) => e instanceof BdParseError && /ends before it starts/.test(e.message));
});

// ---- robustness -------------------------------------------------------------------------------------------

test('a file cut short anywhere is refused with a BdParseError, never a RangeError', () => {
  for (const name of ['00800.mpls', '00811.mpls', '00820.mpls']) {
    const whole = fixture(name);
    for (let len = 0; len < whole.length; len++) {
      assert.throws(() => parseMpls(whole.subarray(0, len), name), BdParseError, `${name} cut to ${len} bytes`);
    }
  }
  for (const name of ['00000.clpi', '00001.clpi']) {
    const whole = fixture(name);
    // CPI and ClipMark follow ProgramInfo and are not read: only a cut before the end of ProgramInfo must refuse
    const programEnd = whole.readUInt32BE(12) + 4 + whole.readUInt32BE(whole.readUInt32BE(12));
    for (let len = 0; len < programEnd; len++) {
      assert.throws(() => parseClpi(whole.subarray(0, len), name), BdParseError, `${name} cut to ${len} bytes`);
    }
    assert.doesNotThrow(() => parseClpi(whole.subarray(0, programEnd), name));
  }
});

test('corrupted bytes give a playlist or a BdParseError, and quickly', () => {
  // a fixed seed, so a failure can be reproduced
  let seed = 0x5eed;
  const rand = () => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return seed;
  };
  const started = Date.now();
  let refused = 0;
  for (const name of ['00800.mpls', '00811.mpls', '00000.clpi']) {
    const whole = fixture(name);
    for (let round = 0; round < 400; round++) {
      const buf = Buffer.from(whole);
      const hits = 1 + (rand() % 3);
      for (let h = 0; h < hits; h++) buf[rand() % buf.length] = rand() & 0xff;
      const parse = name.endsWith('.mpls') ? () => parseMpls(buf, name) : () => parseClpi(buf, name);
      if (parsesOrRefuses(parse, `${name} round ${round}`) === 'refused') refused++;
    }
  }
  // random garbage behind a valid magic
  for (let round = 0; round < 200; round++) {
    const buf = Buffer.alloc(8 + (rand() % 600));
    for (let i = 0; i < buf.length; i++) buf[i] = rand() & 0xff;
    buf.write('MPLS0200', 0, 'latin1');
    if (parsesOrRefuses(() => parseMpls(buf, '00001.mpls'), `garbage ${round}`) === 'refused') refused++;
  }
  assert.ok(refused > 0, 'some corruptions must be caught');
  assert.ok(Date.now() - started < 5000, 'no runaway loops on garbage counts');
});

test('a huge count in a tiny file is refused at the first missing byte', () => {
  const buf = mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10) }] });
  const listStart = buf.readUInt32BE(8);
  buf.writeUInt16BE(0xffff, listStart + 6); // number_of_PlayItems
  assert.throws(() => parseMpls(buf, '00001.mpls'), BdParseError);
  const marks = mpls({ items: [{ clip: '00001', inTime: 0, outTime: sec(10) }] });
  marks.writeUInt16BE(0xffff, marks.readUInt32BE(12) + 4); // number_of_PlayList_marks
  assert.throws(() => parseMpls(marks, '00001.mpls'), BdParseError);
});

// ---- chapters ---------------------------------------------------------------------------------------------

const item = (clip: string, inS: number, outS: number): BdPlayItem => ({ clip, codecId: 'M2TS', inTime: sec(inS), outTime: sec(outS), connectionCondition: 1, stcId: 0 });
const mark = (playItem: number, s: number, type = 1): BdMark => ({ type, playItem, time: sec(s) });

test('chapters: entry marks on each item\'s clock, moved onto the playlist\'s', () => {
  const items = [item('00001', 600, 700), item('00002', 50, 80), item('00003', 600, 650)];
  assert.deepEqual(chapterStarts(items, [mark(0, 600), mark(0, 650), mark(1, 50), mark(1, 60), mark(2, 610)]), [0, 50, 100, 110, 140]);
});

test('chapters: sorted, link points ignored, marks outside their item or on a missing item dropped', () => {
  const items = [item('00001', 600, 700), item('00002', 0, 100)];
  const marks = [
    mark(1, 10), // 110
    mark(0, 620), // 20
    mark(0, 640, 2), // a link point
    mark(0, 590), // before the item's IN
    mark(0, 701), // after its OUT
    mark(5, 10), // no such item
    mark(1, 30), // 130
  ];
  assert.deepEqual(chapterStarts(items, marks), [0, 20, 110, 130]);
});

test('chapters: 0 comes first, marks within half a second are one, and nothing starts at the very end', () => {
  const items = [item('00001', 0, 100)];
  assert.deepEqual(chapterStarts(items, []), [0], 'no marks at all');
  assert.deepEqual(chapterStarts(items, [mark(0, 10)]), [0, 10], 'no mark at 0');
  assert.deepEqual(chapterStarts(items, [mark(0, 0.3), mark(0, 10), mark(0, 10.2), mark(0, 10.6)]), [0, 10, 10.6]);
  assert.deepEqual(chapterStarts(items, [mark(0, 0), mark(0, 50), mark(0, 99.8), mark(0, 100)]), [0, 50], 'a mark in the last half second, or at the end, is not a chapter');
});

test('chapters: a mark on an item\'s OUT time is the next item\'s start', () => {
  const items = [item('00001', 0, 30), item('00002', 0, 30)];
  assert.deepEqual(chapterStarts(items, [mark(0, 30), mark(1, 0)]), [0, 30]);
});

test('chapters: in ticks, so seamless-branching times come out exact', () => {
  const items = [item('00010', 600, 610.01), item('00013', 600, 607.007), item('00012', 620.02, 630.03)];
  assert.deepEqual(chapterStarts(items, [mark(0, 600), mark(1, 600), mark(2, 620.02)]), [0, 10.01, 17.017]);
});

// ---- coding types -----------------------------------------------------------------------------------------

test('coding types read like MakeMKV\'s codec names', () => {
  const table: [number, string, string][] = [
    [0x01, 'Mpeg1', 'video'],
    [0x02, 'Mpeg2', 'video'],
    [0x1b, 'Mpeg4', 'video'],
    [0x20, 'MVC', 'video'],
    [0x24, 'HEVC', 'video'],
    [0xea, 'VC-1', 'video'],
    [0x03, 'MP2', 'audio'],
    [0x04, 'MP2', 'audio'],
    [0x80, 'LPCM', 'audio'],
    [0x81, 'AC3', 'audio'],
    [0x82, 'DTS', 'audio'],
    [0x83, 'TrueHD', 'audio'],
    [0x84, 'E-AC3', 'audio'],
    [0x85, 'DTS-HD HRA', 'audio'],
    [0x86, 'DTS-HD MA', 'audio'],
    [0xa1, 'E-AC3', 'audio'],
    [0xa2, 'DTS Express', 'audio'],
    [0x90, 'PGS', 'subtitle'],
    [0x91, 'IG', 'interactive'],
    [0x92, 'TextST', 'text'],
  ];
  for (const [type, codec, kind] of table) {
    assert.equal(bdCodec(type), codec, `0x${type.toString(16)}`);
    assert.equal(bdStreamKind(type), kind, `0x${type.toString(16)}`);
  }
  assert.equal(bdCodec(0x87), '0x87');
  assert.equal(bdCodec(0x05), '0x05');
  assert.equal(bdStreamKind(0x87), 'interactive', 'an unknown type is never one that gets ripped');
});

// ---- the generated test disc, when it is there -------------------------------------------------------------

const hasTestDisc = fs.existsSync(`${TEST_DISC}bd-movie/BDMV/PLAYLIST`);

test('every playlist and clip of the generated test disc, and its BACKUP copies, read the same', { skip: !hasTestDisc && 'test-media/discs is not generated' }, () => {
  const bdmv = `${TEST_DISC}bd-movie/BDMV/`;
  const probes = `${TEST_DISC}_probe/`;
  // bd_list_titles -a of the folder, recorded by the test disc script: "chapters: 10 ... clips: 1 (playlist: 00800.mpls) V:1 A:3 PG:2"
  const libbluray = new Map<string, number[]>();
  if (fs.existsSync(`${probes}bd-movie.bd_list_titles-all.txt`)) {
    for (const m of fs.readFileSync(`${probes}bd-movie.bd_list_titles-all.txt`, 'utf8').matchAll(/chapters:\s*(\d+).*?clips:\s*(\d+) \(playlist: (\d{5}\.mpls)\) V:(\d+) A:(\d+)\s+PG:(\d+)/g)) {
      libbluray.set(m[3], m.slice(1, 3).concat(m.slice(4, 7)).map(Number));
    }
  }
  let compared = 0;
  for (const f of fs.readdirSync(`${bdmv}PLAYLIST`).filter((n) => /\.mpls$/i.test(n))) {
    const pl = parseMpls(fs.readFileSync(`${bdmv}PLAYLIST/${f}`), f);
    if (fs.existsSync(`${bdmv}BACKUP/PLAYLIST/${f}`)) assert.deepEqual(parseMpls(fs.readFileSync(`${bdmv}BACKUP/PLAYLIST/${f}`), f), pl, f);
    const lb = libbluray.get(f);
    if (lb) {
      const count = (kind: string) => pl.streams.filter((s) => s.kind === kind).length;
      assert.deepEqual([pl.chapters.length, pl.playItems.length, count('video'), count('audio'), count('subtitle')], lb, `${f} against libbluray`);
      compared++;
    }
    // mkvmerge -J of the same playlist
    const probe = `${probes}bd-movie.${f.slice(0, 5)}.mkvmerge.json`;
    if (!fs.existsSync(probe)) continue;
    const mkv = JSON.parse(fs.readFileSync(probe, 'utf8'));
    assert.ok(Math.abs(mkv.container.properties.playlist_duration / 1e9 - pl.durationSeconds) < 1e-6, `${f} duration`);
    assert.equal(mkv.container.properties.playlist_chapters, pl.marks.filter((m) => m.type === 1).length, `${f} marks`);
    assert.deepEqual(
      mkv.tracks.map((t: { properties: { stream_id: number; language?: string } }) => [t.properties.stream_id, t.properties.language ?? '']),
      pl.streams.map((s) => [s.pid, s.language]),
      `${f} streams`,
    );
    compared++;
  }
  if (fs.existsSync(probes)) assert.ok(compared > 0, 'the recorded probes were found but none was compared');
  for (const f of fs.readdirSync(`${bdmv}CLIPINF`).filter((n) => /\.clpi$/i.test(n))) {
    const ci = parseClpi(fs.readFileSync(`${bdmv}CLIPINF/${f}`), f);
    if (fs.existsSync(`${bdmv}BACKUP/CLIPINF/${f}`)) assert.deepEqual(parseClpi(fs.readFileSync(`${bdmv}BACKUP/CLIPINF/${f}`), f), ci, f);
    assert.ok(ci.sequences.length > 0 && ci.streams.length > 0, f);
  }
});
