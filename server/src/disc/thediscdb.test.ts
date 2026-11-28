import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseDisc, discDbKey, discMatches, discNumberOf, durationsDiscriminate, pairByKey, parseDuration, parseSummary, seriesFolder, slugify, summaryToTitles, type DiscCandidate } from './thediscdb.js';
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
  assert.equal(choice?.confident, true);
  // on a Blu-ray TheDiscDB's key and Rexarr's are the same string, so this is exactly what it always was
  assert.deepEqual(choice?.titles, summaryToTitles(theirs));
  assert.deepEqual(applyEntry({ titles: choice!.titles } as never, ours).episodeMap, { 0: 1, 1: 2 });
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
  assert.equal(choice?.confident, true);
  assert.deepEqual(choice?.titles, { '0': 'S01E01', '1': 'S01E02', '2': 'S01E03', '3': 'S01E04' });
  assert.deepEqual(applyEntry({ titles: choice!.titles } as never, ours).episodeMap, { 0: 1, 1: 2, 2: 3, 3: 4 });
});


const summaryOf = (titles: [string, number, number?][]): string =>
  titles
    .map(([file, seconds, episode]) => `Source file name: ${file}\nDuration: 0:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}\n${episode ? `Season: 1\nEpisode: ${episode}\nType: Episode` : 'Type: Extra'}\n`)
    .join('\n');
const plain = (seconds: number[]): DiscTitle[] => seconds.map((s, i) => ({ id: i, name: `Title ${i}`, durationSeconds: s, sizeBytes: 0, chapters: 0, fileName: '', audio: [], subtitles: [] }));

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

test('a sibling disc whose title numbers and running times fit any disc of the set is reported, not trusted', () => {
  // only disc 1 is in TheDiscDB, and disc 2 is in the drive
  const keyed = sameLength([1421, 1420, 1422, 1421]);
  const viaKey = chooseDisc(keyed, [candidate('disc01', DISC1)]);
  assert.ok(viaKey);
  assert.equal(viaKey?.confident, false, 'title numbers 01-04 and one length of episode fit every disc of the season');
  // with our disc number known, a disc of another number is not even a candidate
  assert.equal(chooseDisc(keyed, [candidate('disc01', DISC1)], { discNumber: 2 }), null);
  // and one with ours is trusted
  assert.equal(chooseDisc(keyed, [candidate('disc01', DISC1)], { discNumber: 1 })?.confident, true);
  // running times that are this disc's own are evidence: 24's episodes differ by a minute or more
  assert.equal(chooseDisc(scanned(LOG_24_D1), [candidate('disc01', SUMMARY_24_D1)])?.confident, true);
  assert.equal(durationsDiscriminate(pairByKey(keyed, parseSummary(DISC1))!, keyed, parseSummary(DISC1)), false);
});

test('a series is found where TheDiscDb files it', () => {
  assert.equal(seriesFolder('Breaking Bad', 2008), 'Breaking Bad (2008)');
  assert.equal(seriesFolder('1883', 2021), '1883 (2021)');
  assert.equal(seriesFolder('Firefly'), 'Firefly');
  assert.equal(slugify('Breaking Bad (2008)'), 'breaking-bad-2008');
  assert.equal(slugify('1883 (2021)'), '1883-2021');
});
