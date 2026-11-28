import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  alignByDuration,
  chooseDisc,
  compilationTitles,
  discDbKey,
  discMatches,
  discNumberOf,
  durationsDiscriminate,
  pairByKey,
  parseDuration,
  parseSummary,
  seriesFolder,
  slugify,
  summaryToTitles,
  type DiscCandidate,
} from './thediscdb.js';
import { parseDiscInfo } from './makemkv.js';
import { applyEntry, titleKey } from './rexdb.js';
import type { DiscTitle } from '../../../shared/types.js';

// a real disc summary from TheDiscDb, trimmed: data/series/1883 (2021)/2022-4k/disc01-summary.txt
const SUMMARY = `Name: 1883
Source file name: 00800.mpls
Duration: 1:06:55
Chapters count: 7
Size: 12.1 GB
Segment count: 1
Segment map: 1065
Type: Episode
Season: 1
Episode: 1
File name: 1883.S01.E01.1883.mkv

Name: Behind Us, A Cliff
Source file name: 00801.mpls
Duration: 0:59:12
Segment map: 1066
Type: Episode
Season: 1
Episode: 2

Name: Making 1883
Source file name: 01085.m2ts
Duration: 0:12:30
Type: Featurette
`;

const title = (id: number, sourceFile: string, durationSeconds: number): DiscTitle =>
  ({ id, name: `Title ${id}`, durationSeconds, sourceFile, sizeBytes: 0, chapters: 0, fileName: '', audio: [], subtitles: [] }) as DiscTitle;

test('a disc summary is read as what each title is', () => {
  const s = parseSummary(SUMMARY);
  assert.equal(s.length, 3);
  assert.deepEqual(s[0], { name: '1883', sourceFile: '00800.mpls', segmentMap: '1065', durationSeconds: 4015, type: 'Episode', season: 1, episode: 1 });
  assert.equal(s[2].type, 'Featurette');
  assert.equal(s[2].season, undefined, 'an extra has no episode number to take');

  // hours are not padded, and a block without a source file has nothing to match on
  assert.equal(parseDuration('1:06:55'), 4015);
  assert.equal(parseDuration('0:12:30'), 750);
  assert.equal(parseSummary('Name: Nothing\nDuration: 0:01:00\n').length, 0);
});

test('the summary becomes the mapping Rexarr already applies', () => {
  assert.deepEqual(summaryToTitles(parseSummary(SUMMARY)), {
    '00800.mpls': 'S01E01',
    '00801.mpls': 'S01E02',
    '01085.m2ts': 'extra:featurette',
  });
});

test('a disc is matched on its shape, not its label', () => {
  const theirs = parseSummary(SUMMARY);
  const ours = [title(0, '00800.mpls', 4015), title(1, '00801.mpls', 3552), title(2, '01085.m2ts', 750)];
  assert.equal(discMatches(ours, theirs), true);

  // MakeMKV rounds, and a re-authoring moves a second or two
  assert.equal(discMatches(ours.map((t) => ({ ...t, durationSeconds: t.durationSeconds + 3 })), theirs), true);
});

test('two discs of one season are not the same disc', () => {
  // This is the case that makes duration necessary rather than nice: 1883 disc 1 and disc 2 are pressed from
  // the same template and hold the very same playlist numbers. On playlists alone, disc 2 would be numbered as
  // disc 1 and nobody would be told.
  const theirs = parseSummary(SUMMARY);
  const sameNamesDifferentShow = [title(0, '00800.mpls', 2800), title(1, '00801.mpls', 2750), title(2, '01085.m2ts', 600)];
  assert.equal(discMatches(sameNamesDifferentShow, theirs), false);

  // and a disc that shares nothing is plainly not it
  assert.equal(discMatches([title(0, '00100.mpls', 4015), title(1, '00101.mpls', 3552)], theirs), false);
});

test('too little to compare is not a match', () => {
  const theirs = parseSummary(SUMMARY);
  assert.equal(discMatches([title(0, '00800.mpls', 4015)], theirs), false, 'one title in common is a coincidence');
  assert.equal(discMatches([], theirs), false);
  assert.equal(discMatches([title(0, '00800.mpls', 4015), title(1, '00801.mpls', 3552)], []), false);
});

test('the BD mapping still comes back keyed by playlist, as applyEntry reads it', () => {
  const theirs = parseSummary(SUMMARY);
  const ours = [title(0, '00800.mpls', 4015), title(1, '00801.mpls', 3552), title(2, '01085.m2ts', 750)];
  const choice = chooseDisc(ours, [{ folder: '1883 (2021)', release: '2022-4k', disc: 'disc01', titles: theirs }]);
  assert.equal(choice?.matchedBy, 'key');
  // on a Blu-ray TheDiscDB's key and Rexarr's are the same string, so this is exactly what it always was
  assert.deepEqual(choice?.titles, summaryToTitles(theirs));
  assert.deepEqual(applyEntry({ titles: choice!.titles } as never, ours).episodeMap, { 0: 1, 1: 2 });

  // a featurette the minimum title length cut from the scan is not a reason to say it is another disc
  assert.equal(discMatches(ours.slice(0, 2), theirs), true);
  assert.equal(discMatches(ours.slice(0, 2), theirs, 5, 1800), true);
  assert.equal(discMatches(ours.slice(0, 2), theirs, 5, 600), false, 'but one we should have seen is');
});

test('a title is known to TheDiscDB by playlist, then by DVD title number', () => {
  assert.equal(discDbKey({ id: 4, sourceFile: '00800.MPLS' }), '00800.mpls');
  assert.equal(discDbKey({ id: 4, sourceFile: '00800.mpls', sourceTitleId: '06' }), '00800.mpls');
  assert.equal(discDbKey({ id: 4, sourceTitleId: '06' }), '06');
  assert.equal(discDbKey({ id: 4, sourceTitleId: '6' }), '06', 'a title number is two digits on both sides');
  assert.equal(discDbKey({ id: 4 }), '04');
  // RexDB's key is not this one: it keys a DVD by index, and has to keep doing so
  const dvd = { id: 4, sourceTitleId: '06' } as DiscTitle;
  assert.equal(titleKey(dvd), '4');
});

// ---- real DVDs -----------------------------------------------------------------------------------
// TheDiscDB's MakeMKV logs are read with no minimum title length. Rexarr scans with one (ten minutes by default),
// and MakeMKV then drops the shorter titles and numbers the rest from 0 - which is what this does.
const scanned = (log: string, minSeconds = 600): DiscTitle[] =>
  parseDiscInfo(log)
    .titles.filter((t) => t.durationSeconds >= minSeconds)
    .map((t, i) => ({ ...t, id: i }));
/** The same scan as Rexarr read it before titles carried the DVD's own number. */
const withoutTitleNumbers = (titles: DiscTitle[]): DiscTitle[] => titles.map(({ sourceTitleId: _, ...t }) => t);
const candidate = (disc: string, summary: string): DiscCandidate => ({ folder: 'X', release: 'season-1', disc, titles: parseSummary(summary) });

// data/series/24 (2001)/season-1/disc01.txt (CINFO / TINFO lines of the MakeMKV log)
const LOG_24_D1 = `CINFO:1,6206,"DVD disc"
CINFO:32,0,"24_DISC1"
TINFO:0,9,0,"0:42:36"
TINFO:0,24,0,"01"
TINFO:1,9,0,"0:41:03"
TINFO:1,24,0,"02"
TINFO:2,9,0,"0:42:24"
TINFO:2,24,0,"03"
TINFO:3,9,0,"0:41:51"
TINFO:3,24,0,"04"
TINFO:4,9,0,"0:00:07"
TINFO:4,24,0,"05"
TINFO:5,9,0,"0:00:16"
TINFO:5,24,0,"08"`;

// data/series/24 (2001)/season-1/disc01-summary.txt, trimmed
const SUMMARY_24_D1 = `Name: 12:00 A.M.-1:00 A.M.
Source file name: 01
Duration: 0:42:36
Season: 1
Episode: 1
Type: Episode

Name: 1:00 A.M.-2:00 A.M.
Source file name: 02
Duration: 0:41:03
Season: 1
Episode: 2
Type: Episode

Name: 2:00 A.M.-3:00 A.M.
Source file name: 03
Duration: 0:42:24
Season: 1
Episode: 3
Type: Episode

Name: 3:00 A.M.-4:00 A.M.
Source file name: 04
Duration: 0:41:51
Season: 1
Episode: 4
Type: Episode
`;

// data/series/24 (2001)/season-1/disc02-summary.txt, trimmed: the same title numbers, other episodes
const SUMMARY_24_D2 = `Source file name: 01
Duration: 0:41:48
Season: 1
Episode: 5
Type: Episode

Source file name: 02
Duration: 0:42:44
Season: 1
Episode: 6
Type: Episode

Source file name: 03
Duration: 0:42:38
Season: 1
Episode: 7
Type: Episode

Source file name: 04
Duration: 0:42:44
Season: 1
Episode: 8
Type: Episode
`;

test('a DVD in TheDiscDB is matched on its title numbers, which it never was before', () => {
  const ours = scanned(LOG_24_D1);
  const theirs = parseSummary(SUMMARY_24_D1);
  assert.deepEqual(
    ours.map((t) => [t.id, t.sourceTitleId]),
    [
      [0, '01'],
      [1, '02'],
      [2, '03'],
      [3, '04'],
    ],
  );
  // before: the only key a DVD title had was its index, "0".."3", and TheDiscDB says "01".."04" - never equal
  assert.equal(
    theirs.some((s) => ours.some((t) => titleKey(t) === s.sourceFile.toLowerCase())),
    false,
  );
  assert.equal(discMatches(withoutTitleNumbers(ours), theirs), false);
  // now
  assert.equal(discMatches(ours, theirs), true);
  // and disc 2's summary, with the same title numbers, is still not this disc
  assert.equal(discMatches(ours, parseSummary(SUMMARY_24_D2)), false);

  // the mapping is keyed by our index, the key applyEntry looks titles up by
  const choice = chooseDisc(ours, [candidate('disc02', SUMMARY_24_D2), candidate('disc01', SUMMARY_24_D1)]);
  assert.equal(choice?.candidate.disc, 'disc01');
  assert.equal(choice?.matchedBy, 'key');
  assert.deepEqual(choice?.titles, { '0': 'S01E01', '1': 'S01E02', '2': 'S01E03', '3': 'S01E04' });
  assert.deepEqual(applyEntry({ titles: choice!.titles } as never, ours).episodeMap, { 0: 1, 1: 2, 2: 3, 3: 4 });
});

// data/series/Monk (2002)/2006-season-four-dvd/disc01.txt (CINFO / TINFO lines)
const LOG_MONK_D1 = `CINFO:1,6206,"DVD disc"
CINFO:32,0,"MONK"
TINFO:0,9,0,"0:43:11"
TINFO:0,24,0,"01"
TINFO:1,9,0,"0:43:08"
TINFO:1,24,0,"02"
TINFO:2,9,0,"0:43:08"
TINFO:2,24,0,"03"
TINFO:3,9,0,"0:43:10"
TINFO:3,24,0,"04"
TINFO:4,9,0,"2:52:37"
TINFO:4,24,0,"05"
TINFO:5,9,0,"0:01:01"
TINFO:5,24,0,"06"
TINFO:6,9,0,"0:00:59"
TINFO:6,24,0,"07"
TINFO:7,9,0,"0:00:56"
TINFO:7,24,0,"08"
TINFO:8,9,0,"0:00:55"
TINFO:8,24,0,"09"
TINFO:9,9,0,"0:00:32"
TINFO:9,24,0,"10"
TINFO:10,9,0,"0:00:44"
TINFO:10,24,0,"11"
TINFO:11,9,0,"0:05:07"
TINFO:11,24,0,"12"
TINFO:12,9,0,"0:03:40"
TINFO:12,24,0,"13"
TINFO:13,9,0,"0:00:23"
TINFO:13,24,0,"14"
TINFO:14,9,0,"0:00:13"
TINFO:14,24,0,"15"
TINFO:15,9,0,"0:00:09"
TINFO:15,24,0,"16"`;

// data/series/Monk (2002)/2006-season-four-dvd/disc01-summary.txt, trimmed: it describes every logo on the disc
const SUMMARY_MONK_D1 = `Name: Play All
Source file name: 05
Duration: 2:52:37
Season: 4
Episode: 1-4
Type: Episode

Source file name: 01
Duration: 0:43:11
Season: 4
Episode: 1
Type: Episode

Source file name: 02
Duration: 0:43:08
Season: 4
Episode: 2
Type: Episode

Source file name: 03
Duration: 0:43:08
Season: 4
Episode: 3
Type: Episode

Source file name: 04
Duration: 0:43:10
Season: 4
Episode: 4
Type: Episode
${[
  ['06', '0:01:01'],
  ['07', '0:00:59'],
  ['08', '0:00:56'],
  ['09', '0:00:55'],
  ['10', '0:00:32'],
  ['11', '0:00:44'],
  ['12', '0:05:07'],
  ['14', '0:00:23'],
  ['15', '0:00:13'],
  ['16', '0:00:09'],
  ['13', '0:03:40'],
]
  .map(([file, duration]) => `\nSource file name: ${file}\nDuration: ${duration}\nType: Other\n`)
  .join('')}`;

test('logos TheDiscDB lists but a ten-minute scan never sees do not make it another disc', () => {
  const ours = scanned(LOG_MONK_D1);
  const theirs = parseSummary(SUMMARY_MONK_D1);
  assert.equal(ours.length, 5);
  assert.equal(theirs.length, 16);
  assert.equal(discMatches(ours, theirs), true);
  assert.equal(discMatches(ours, theirs, 5, 600), true);
  const choice = chooseDisc(ours, [candidate('disc01', SUMMARY_MONK_D1)]);
  // "Episode: 1-4" is not an episode number, so the play-all is matched but given no role
  assert.deepEqual(choice?.titles, { '0': 'S04E01', '1': 'S04E02', '2': 'S04E03', '3': 'S04E04' });
});

// data/series/The Office (2005)/season-two-dvd/disc01.txt (CINFO / TINFO lines)
const LOG_OFFICE_D1 = `CINFO:1,6206,"DVD disc"
CINFO:32,0,"OFFICE"
${[
  ['01', '0:20:50'],
  ['02', '0:21:31'],
  ['03', '0:42:22'],
  ['06', '0:21:28'],
  ['07', '0:21:26'],
  ['08', '0:21:54'],
  ['09', '0:21:53'],
  ['10', '1:26:44'],
  ['11', '0:09:35'],
  ['12', '0:03:57'],
  ['13', '0:08:05'],
  ['14', '0:06:05'],
  ['15', '0:08:26'],
  ['16', '0:04:47'],
  ['17', '0:40:55'],
  ['24', '0:02:20'],
  ['25', '0:00:23'],
  ['26', '0:00:13'],
  ['27', '0:00:13'],
]
  .map(([number, duration], i) => `TINFO:${i},9,0,"${duration}"\nTINFO:${i},24,0,"${number}"`)
  .join('\n')}`;

// data/series/The Office (2005)/season-two-dvd/disc01-summary.txt, trimmed: the episodes, the deleted scenes, and
// two episodes listed again for their commentary track
const SUMMARY_OFFICE_D1 = [
  ['01', '0:20:50', 'Episode', 1],
  ['02', '0:21:31', 'Episode', 2],
  ['06', '0:21:28', 'Episode', 3],
  ['07', '0:21:26', 'Episode', 4],
  ['08', '0:21:54', 'Episode', 5],
  ['09', '0:21:53', 'Episode', 6],
  ['11', '0:09:35', 'DeletedScene', 1],
  ['12', '0:03:57', 'DeletedScene', 2],
  ['13', '0:08:05', 'DeletedScene', 3],
  ['16', '0:04:47', 'DeletedScene', 6],
  ['15', '0:08:26', 'DeletedScene', 5],
  ['14', '0:06:05', 'DeletedScene', 4],
  ['01', '0:20:50', 'Episode', 1],
  ['02', '0:21:31', 'Episode', 2],
  ['02', '0:21:31', 'Episode', 2],
]
  .map(([file, duration, type, episode]) => `Source file name: ${file}\nDuration: ${duration}\nSeason: 2\nEpisode: ${episode}\nType: ${type}\n`)
  .join('\n');

test('play-all titles nobody described do not make it another disc', () => {
  const ours = scanned(LOG_OFFICE_D1);
  // 01+02 back to back (03), 06 to 09 back to back (10), and the deleted scenes back to back (17)
  assert.deepEqual(
    ours.map((t) => t.sourceTitleId),
    ['01', '02', '03', '06', '07', '08', '09', '10', '17'],
  );
  const theirs = parseSummary(SUMMARY_OFFICE_D1);
  assert.equal(discMatches(ours, theirs), true);
  assert.deepEqual(
    [...compilationTitles(ours.filter((t) => !t.short))].map((t) => t.sourceTitleId),
    ['03', '10'],
    'a run of two or more of the others, end to end; 17 is the deleted scenes, which the scan never saw',
  );
  const choice = chooseDisc(ours, [candidate('disc01', SUMMARY_OFFICE_D1)]);
  assert.deepEqual(choice?.titles, { '0': 'S02E01', '1': 'S02E02', '3': 'S02E03', '4': 'S02E04', '5': 'S02E05', '6': 'S02E06' });
  // a commentary listing of an episode is the same title, not a second one to find
  assert.equal(pairByKey(ours, theirs)?.length, 6);
});

// data/series/Frasier (1993)/2006-season-8/disc01.txt (CINFO / TINFO lines): episodes within seconds of each other
const LOG_FRASIER_D1 = `CINFO:1,6206,"DVD disc"
CINFO:32,0,"FRASIER_S8_D1"
TINFO:0,9,0,"0:44:23"
TINFO:0,24,0,"01"
TINFO:1,9,0,"0:21:39"
TINFO:1,24,0,"02"
TINFO:2,9,0,"0:21:38"
TINFO:2,24,0,"03"
TINFO:3,9,0,"0:21:39"
TINFO:3,24,0,"04"
TINFO:4,9,0,"0:02:46"
TINFO:4,24,0,"05"
TINFO:5,9,0,"0:00:13"
TINFO:5,24,0,"07"
TINFO:6,9,0,"0:21:40"
TINFO:6,24,0,"08"
TINFO:7,9,0,"2:10:59"
TINFO:7,24,0,"09"`;

// data/series/Frasier (1993)/2006-season-8/disc01-summary.txt, trimmed - and not in disc order
const SUMMARY_FRASIER_D1 = `Source file name: 02
Duration: 0:21:39
Season: 8
Episode: 3
Type: Episode

Source file name: 01
Duration: 0:44:23
Season: 8
Episode: 1&2
Type: Episode

Source file name: 03
Duration: 0:21:38
Season: 8
Episode: 4
Type: Episode

Source file name: 04
Duration: 0:21:39
Season: 8
Episode: 5
Type: Episode

Source file name: 05
Duration: 0:02:46
Type: Trailer

Source file name: 08
Duration: 0:21:40
Season: 8
Episode: 6
Type: Episode
`;

test('without title numbers, a disc is lined up by its running times', () => {
  // a rip read before titles carried their DVD number has only its index, and the index is not used as a key
  const ours = withoutTitleNumbers(scanned(LOG_FRASIER_D1));
  const theirs = parseSummary(SUMMARY_FRASIER_D1);
  assert.equal(discMatches(ours, theirs), false);
  const pairs = alignByDuration(ours, theirs);
  assert.ok(pairs);
  assert.deepEqual(
    pairs.map((p) => [p.ours.id, p.theirs.sourceFile]),
    [
      [0, '01'],
      [1, '02'],
      [2, '03'],
      [3, '04'],
      [4, '08'],
    ],
    'in disc order on both sides, whatever order the summary lists them in',
  );
  const choice = chooseDisc(ours, [candidate('disc01', SUMMARY_FRASIER_D1)]);
  assert.equal(choice?.matchedBy, 'duration');
  assert.deepEqual(choice?.titles, { '1': 'S08E03', '2': 'S08E04', '3': 'S08E05', '4': 'S08E06' });

  // the 24 disc read the same way: its own summary lines up, and only that one
  const old24 = withoutTitleNumbers(scanned(LOG_24_D1));
  const found = chooseDisc(old24, [candidate('disc02', SUMMARY_24_D2), candidate('disc01', SUMMARY_24_D1)]);
  assert.equal(found?.candidate.disc, 'disc01');
  assert.equal(found?.matchedBy, 'duration');
  assert.deepEqual(found?.titles, { '0': 'S01E01', '1': 'S01E02', '2': 'S01E03', '3': 'S01E04' });
});

const summaryOf = (titles: [string, number, number?][]): string =>
  titles
    .map(([file, seconds, episode]) => `Source file name: ${file}\nDuration: 0:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}\n${episode ? `Season: 1\nEpisode: ${episode}\nType: Episode` : 'Type: Extra'}\n`)
    .join('\n');
const plain = (seconds: number[]): DiscTitle[] => seconds.map((s, i) => ({ id: i, name: `Title ${i}`, durationSeconds: s, sizeBytes: 0, chapters: 0, fileName: '', audio: [], subtitles: [] }));

test('a duration alignment that could go more than one way is no alignment', () => {
  const four = parseSummary(summaryOf([['01', 1300, 1], ['02', 1301, 2], ['03', 1299, 3], ['04', 1300, 4]]));
  // four titles against four: there is one way to pair them in order
  assert.deepEqual(alignByDuration(plain([1300, 1300, 1300, 1300]), four)?.map((p) => [p.ours.id, p.theirs.sourceFile]), [
    [0, '01'],
    [1, '02'],
    [2, '03'],
    [3, '04'],
  ]);
  // five against four: any of the five could be the one they did not describe, so which is episode 3 is a guess
  assert.equal(alignByDuration(plain([1300, 1300, 1300, 1300, 1300]), four), null);
  // and lengths that do not line up are not a match however many there are
  assert.equal(alignByDuration(plain([1300, 1500, 1700, 1900]), four), null);
  assert.equal(alignByDuration(plain([1300]), four), null);
});

test('two discs that line up by duration and disagree are neither', () => {
  const ours = plain([2556, 2463, 2544]);
  const disc = (first: number) => summaryOf([['01', 2556, first], ['02', 2463, first + 1], ['03', 2544, first + 2]]);
  // two discs of a season with the same running times: no telling which this is
  assert.equal(chooseDisc(ours, [candidate('disc01', disc(1)), candidate('disc02', disc(4))]), null);
  // the same disc in two releases says the same thing, which is an answer
  const same = chooseDisc(ours, [
    { folder: 'X', release: 'season-set', disc: 'disc01', titles: parseSummary(disc(1)) },
    { folder: 'X', release: 'complete-box', disc: 'disc01', titles: parseSummary(disc(1)) },
  ]);
  assert.equal(same?.candidate.release, 'season-set');
  assert.deepEqual(same?.titles, { '0': 'S01E01', '1': 'S01E02', '2': 'S01E03' });
  // and a key match further down beats an alignment higher up
  const keyed = ours.map((t, i) => ({ ...t, sourceTitleId: ['01', '02', '03'][i] }));
  const other = summaryOf([['05', 2556, 7], ['06', 2463, 8], ['07', 2544, 9]]);
  assert.equal(chooseDisc(keyed, [candidate('disc03', other), candidate('disc01', disc(1))])?.candidate.disc, 'disc01');
});

test('a disc name says which disc of a set it is', () => {
  assert.equal(discNumberOf('disc01'), 1);
  assert.equal(discNumberOf('Disc 2'), 2);
  assert.equal(discNumberOf('DISC_03'), 3);
  assert.equal(discNumberOf('S01D02'), 2);
  assert.equal(discNumberOf('d4'), 4);
  assert.equal(discNumberOf('special-features'), undefined);
  assert.equal(discNumberOf('disc00'), undefined);
  assert.equal(discNumberOf(undefined), undefined);
});

// Two DVDs of one season: every disc numbers its titles 01-04, and the episodes all run about 23:40.
const sameLength = (seconds: number[], numbers = ['01', '02', '03', '04']): DiscTitle[] => plain(seconds).map((t, i) => ({ ...t, sourceTitleId: numbers[i] }));
const season = (first: number, seconds: number[]) => summaryOf(seconds.map((s, i): [string, number, number] => [`0${i + 1}`, s, first + i]));
const DISC1 = season(1, [1421, 1420, 1420, 1421]);
const DISC2 = season(5, [1420, 1421, 1419, 1422]);

test('two DVDs of a season that both match by title number are neither, unless the disc number says which', () => {
  const ours = sameLength([1420, 1421, 1419, 1422]);
  // both discs pair 01-04 with durations within five seconds: which one is in the drive is not known
  assert.ok(pairByKey(ours, parseSummary(DISC1)));
  assert.ok(pairByKey(ours, parseSummary(DISC2)));
  assert.equal(chooseDisc(ours, [candidate('disc01', DISC1), candidate('disc02', DISC2)]), null);
  // the label's disc number settles it
  const second = chooseDisc(ours, [candidate('disc01', DISC1), candidate('disc02', DISC2)], { discNumber: 2 });
  assert.equal(second?.candidate.disc, 'disc02');
  assert.equal(second?.confident, true);
  assert.deepEqual(second?.titles, { '0': 'S01E05', '1': 'S01E06', '2': 'S01E07', '3': 'S01E08' });
  assert.equal(chooseDisc(ours, [candidate('disc01', DISC1), candidate('disc02', DISC2)], { discNumber: 1 })?.candidate.disc, 'disc01');
});

test('a sibling disc that only lines up by running time is reported, not trusted', () => {
  // only disc 1 is in TheDiscDB, and disc 2 is in the drive
  const keyed = sameLength([1421, 1420, 1422, 1421]);
  const viaKey = chooseDisc(keyed, [candidate('disc01', DISC1)]);
  assert.equal(viaKey?.matchedBy, 'key');
  assert.equal(viaKey?.confident, false, 'title numbers 01-04 and one length of episode fit every disc of the season');
  const old = withoutTitleNumbers(keyed);
  const viaDuration = chooseDisc(old, [candidate('disc01', DISC1)]);
  assert.equal(viaDuration?.matchedBy, 'duration');
  assert.equal(viaDuration?.confident, false);
  // with our disc number known, a disc of another number is not even a candidate
  assert.equal(chooseDisc(keyed, [candidate('disc01', DISC1)], { discNumber: 2 }), null);
  assert.equal(chooseDisc(old, [candidate('disc01', DISC1)], { discNumber: 2 }), null);
  // and one with ours is trusted
  assert.equal(chooseDisc(old, [candidate('disc01', DISC1)], { discNumber: 1 })?.confident, true);
  // running times that are this disc's own are evidence: 24's episodes differ by a minute or more
  assert.equal(chooseDisc(scanned(LOG_24_D1), [candidate('disc01', SUMMARY_24_D1)])?.confident, true);
  assert.equal(durationsDiscriminate(pairByKey(keyed, parseSummary(DISC1))!, keyed, parseSummary(DISC1)), false);
});

test('a Blu-ray whose playlists are all different from the summary is not lined up by running time', () => {
  const playlists = (numbers: string[], seconds: number[]): DiscTitle[] => plain(seconds).map((t, i) => ({ ...t, sourceFile: `${numbers[i]}.mpls` }));
  // disc 2 in the drive, only disc 3 in TheDiscDB, every episode 1420 s +-2
  const ours = playlists(['00010', '00011', '00012', '00013'], [1420, 1421, 1419, 1422]);
  const disc3 = summaryOf([['00020.mpls', 1421, 9], ['00021.mpls', 1420, 10], ['00022.mpls', 1420, 11], ['00023.mpls', 1421, 12]]);
  assert.ok(alignByDuration(ours, parseSummary(disc3)), 'the durations alone would line up');
  assert.equal(chooseDisc(ours, [candidate('disc03', disc3)]), null);
  // a playlist key match is taken as it always was
  const disc2 = summaryOf([['00010.mpls', 1421, 5], ['00011.mpls', 1420, 6], ['00012.mpls', 1420, 7], ['00013.mpls', 1421, 8]]);
  const hit = chooseDisc(ours, [candidate('disc03', disc3), candidate('disc02', disc2)]);
  assert.equal(hit?.candidate.disc, 'disc02');
  assert.equal(hit?.confident, true);
});

test('a series is found where TheDiscDb files it', () => {
  assert.equal(seriesFolder('Breaking Bad', 2008), 'Breaking Bad (2008)');
  assert.equal(seriesFolder('1883', 2021), '1883 (2021)');
  assert.equal(seriesFolder('Firefly'), 'Firefly');
  assert.equal(slugify('Breaking Bad (2008)'), 'breaking-bad-2008');
  assert.equal(slugify('1883 (2021)'), '1883-2021');
});
