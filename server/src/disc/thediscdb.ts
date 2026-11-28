/**
 * TheDiscDB as the source of which title is which episode.
 *
 * Its data repo holds, for every disc someone has scanned, a summary that says what each title on that disc is:
 *
 *     Source file name: 00800.mpls
 *     Segment map: 1065
 *     Type: Episode
 *     Season: 1
 *     Episode: 1
 *
 * which is exactly the question Rexarr otherwise answers by assuming the titles are in episode order. A Blu-ray
 * title is keyed by playlist, and so is Rexarr's own title key. A DVD title is keyed by the disc's own title
 * number ("Source file name: 06"), which MakeMKV reports separately from its running index - the index RexDB
 * keys DVDs by, and one that moves with the minimum title length. So titles are matched on the disc's own
 * numbers (`discDbKey`) and the result is handed back keyed the way the rest of Rexarr addresses titles
 * (`titleKey`), which for a Blu-ray is the same string.
 *
 * The disc in the drive is matched to one of theirs by its shape - the playlists it holds and how long each one
 * runs - rather than by its label, because a label is a marketing string and the same disc carries different
 * ones in different regions. A disc whose shape does not match is not a disc we know about, and saying nothing
 * is the right answer: a mapping from the wrong disc numbers the episodes wrongly, which is worse than a guess
 * the user was told was a guess.
 *
 * Nothing is sent anywhere. This reads public files from the data repo and caches them.
 */
import { THEDISCDB_SITE } from '../../../shared/types.js';
import type { DiscTitle } from '../../../shared/types.js';
import { titleKey } from './rexdb.js';

const RAW = 'https://raw.githubusercontent.com/TheDiscDb/data/main';
const API = 'https://api.github.com/repos/TheDiscDb/data';

/** One title, as TheDiscDB's disc summary describes it. */
export interface SummaryTitle {
  name: string;
  /** The playlist or VOB the title comes from: "00800.mpls". This is what it is matched on. */
  sourceFile: string;
  segmentMap?: string;
  durationSeconds: number;
  /** "Episode", "Extra", "MainMovie", "Trailer"… */
  type: string;
  season?: number;
  episode?: number;
}

/** "1:06:55" and "0:43:31" – hours are not padded. */
export function parseDuration(text: string): number {
  const parts = text.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

/**
 * A disc summary, which is blocks of `Key: value` separated by blank lines.
 *
 * Anything without a source file is skipped: without one there is nothing to match a title to, and a summary
 * that has drifted from its disc is better ignored than guessed at.
 */
export function parseSummary(text: string): SummaryTitle[] {
  const out: SummaryTitle[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const field = (name: string): string | undefined => new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(block)?.[1]?.trim();
    const sourceFile = field('Source file name');
    if (!sourceFile) continue;
    const season = field('Season');
    const episode = field('Episode');
    out.push({
      name: field('Name') ?? '',
      sourceFile,
      segmentMap: field('Segment map'),
      durationSeconds: parseDuration(field('Duration') ?? ''),
      type: field('Type') ?? '',
      season: season !== undefined && /^\d+$/.test(season) ? Number(season) : undefined,
      episode: episode !== undefined && /^\d+$/.test(episode) ? Number(episode) : undefined,
    });
  }
  return out;
}

// ---- which title is which ------------------------------------------------------------------------

/** A key as both sides are compared on: lowercase, and a bare title number at least two digits ("6" is "06"). */
function normaliseKey(key: string): string {
  const k = key.trim().toLowerCase();
  return /^\d+$/.test(k) ? k.padStart(2, '0') : k;
}

/**
 * The key TheDiscDB knows a title by: the playlist ("00800.mpls"), else the DVD's own title number ("06"), else
 * the title's index. This is not RexDB's `titleKey`, which keys a DVD by index and has to stay that way.
 */
export function discDbKey(t: Pick<DiscTitle, 'id' | 'sourceFile' | 'sourceTitleId'>): string {
  const file = (t.sourceFile ?? '').trim();
  if (file) return normaliseKey(file);
  const title = (t.sourceTitleId ?? '').trim();
  return normaliseKey(title || String(t.id));
}

/**
 * The key a title can be matched on by key at all. A bare index is not one: it is MakeMKV's numbering after its
 * own minimum-length filter, and on a DVD index 1 looks exactly like title 01 while usually being title 02. A
 * title with nothing better - a rip read before titles carried their number - is left to the duration
 * alignment, which does not care what the titles are called.
 */
function stableKey(t: DiscTitle): string | undefined {
  return (t.sourceFile ?? '').trim() || (t.sourceTitleId ?? '').trim() ? discDbKey(t) : undefined;
}

/** One of our titles and the summary entry it was found to be. */
export interface TitlePair {
  ours: DiscTitle;
  theirs: SummaryTitle;
}

/** What one side holds once both are cut down to what the other side could have seen. */
interface Sides {
  mine: DiscTitle[];
  named: SummaryTitle[];
}

/**
 * Both sides of a comparison.
 *
 * Ours: the full-length titles (short extras are only there when extras are included, and a summary may or may
 * not list them). Theirs: each title once - a summary lists a title again for each commentary track - and only
 * what is long enough to have survived our minimum title length. A summary that lists every 12-second logo on a
 * disc is not describing a different disc from the one MakeMKV read with a ten-minute minimum. The minimum is
 * the one the scan used when the caller knows it, else the shortest title we kept, which is the most it can
 * have been.
 */
function sides(ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds: number, minSeconds?: number): Sides {
  const mine = ours.filter((t) => !t.short);
  const floor = (minSeconds ?? (mine.length ? Math.min(...mine.map((t) => Math.trunc(t.durationSeconds))) : 0)) - toleranceSeconds;
  const seen = new Set<string>();
  const named = theirs.filter((t) => {
    const key = normaliseKey(t.sourceFile);
    if (t.durationSeconds <= 0 || seen.has(key)) return false;
    seen.add(key);
    return t.durationSeconds >= floor;
  });
  return { mine, named };
}

/**
 * Titles that run exactly as long as a run of two or more of the others: the "play all" compilations.
 *
 * TheDiscDB rarely describes them, and a disc whose only undescribed titles are its episodes played back to back
 * is not a different disc. In disc order, because that is how a play-all strings episodes together.
 */
export function compilationTitles(titles: DiscTitle[], toleranceSeconds = 5): Set<DiscTitle> {
  const out = new Set<DiscTitle>();
  for (const t of titles) {
    const seconds = Math.trunc(t.durationSeconds);
    const others = titles.filter((o) => o !== t);
    search: for (let i = 0; i < others.length; i++) {
      let sum = 0;
      for (let j = i; j < others.length; j++) {
        sum += Math.trunc(others[j].durationSeconds);
        const run = j - i + 1;
        if (run >= 2 && Math.abs(sum - seconds) <= Math.max(toleranceSeconds * run, seconds * 0.01)) {
          out.add(t);
          break search;
        }
        if (sum > seconds * 1.05) break;
      }
    }
  }
  return out;
}

/**
 * Most of what they describe has to be here, and most of what is here has to be described - except the play-all
 * compilations nobody describes. Two titles in common are the least that is not a coincidence.
 */
function enough(pairs: TitlePair[], s: Sides, toleranceSeconds: number): boolean {
  if (s.mine.length < 2 || s.named.length < 2 || pairs.length < 2) return false;
  const matched = new Set(pairs.map((p) => p.ours));
  const compilations = compilationTitles(s.mine, toleranceSeconds);
  const ourCount = s.mine.filter((t) => matched.has(t) || !compilations.has(t)).length;
  return pairs.length / s.named.length >= 0.8 && pairs.length / ourCount >= 0.8;
}

/** Our titles and theirs paired by the disc's own numbers, when the durations agree; null when the disc is not it. */
export function pairByKey(ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5, minSeconds?: number): TitlePair[] | null {
  const s = sides(ours, theirs, toleranceSeconds, minSeconds);
  const byKey = new Map<string, DiscTitle>();
  for (const t of s.mine) {
    const key = stableKey(t);
    if (key !== undefined && !byKey.has(key)) byKey.set(key, t);
  }
  const pairs: TitlePair[] = [];
  for (const t of s.named) {
    const mine = byKey.get(normaliseKey(t.sourceFile));
    if (mine && Math.abs(Math.trunc(mine.durationSeconds) - t.durationSeconds) <= toleranceSeconds) pairs.push({ ours: mine, theirs: t });
  }
  return enough(pairs, s, toleranceSeconds) ? pairs : null;
}

/**
 * Is the disc in the drive the disc this summary describes?
 *
 * Playlists alone are not enough - two discs of one season are pressed from the same template and reuse the
 * numbers - so the duration has to agree too. A few seconds of slack covers MakeMKV rounding and the odd
 * re-authoring; anything looser starts matching disc 2 to disc 3. DVD title numbers are reused the same way:
 * every disc of a season has a title 01.
 */
export function discMatches(ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5, minSeconds?: number): boolean {
  return pairByKey(ours, theirs, toleranceSeconds, minSeconds) !== null;
}

/** Where a title sits on its disc: the playlist or title number, which is the order the disc itself lists them in. */
function discNumber(key: string | undefined): number {
  const n = /^(\d+)(?:\.[a-z0-9]+)?$/i.exec((key ?? '').trim())?.[1];
  return n === undefined ? Number.POSITIVE_INFINITY : Number(n);
}

/** Sorted by the disc's own numbers; titles without one keep their order, after the rest. */
function inDiscOrder<T>(items: T[], key: (t: T) => string | undefined): T[] {
  return items
    .map((item, i) => ({ item, i, n: discNumber(key(item)) }))
    .sort((a, b) => a.n - b.n || a.i - b.i)
    .map((x) => x.item);
}

/**
 * Our titles and theirs lined up by duration alone, for when the keys do not line up: a rip read before titles
 * carried their DVD number, or a summary whose numbers come from a different authoring of the same disc.
 *
 * Both lists are put in disc order and the longest order-preserving pairing of titles whose durations agree
 * within the tolerance is taken (a longest common subsequence). It is accepted on the same terms as a key match,
 * and only when it is the only pairing that long: two titles of ours that could each be their episode 3 are a
 * guess. That it is the only pairing does not make it the right disc, though: four episodes of one length line
 * up with any four of the season the same way, so chooseDisc trusts a duration match only when the disc number
 * agrees too.
 */
export function alignByDuration(ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5, minSeconds?: number): TitlePair[] | null {
  const s = sides(ours, theirs, toleranceSeconds, minSeconds);
  const a = inDiscOrder(s.mine, (t) => ((t.sourceFile ?? '').trim() ? t.sourceFile : (t.sourceTitleId ?? '').trim() || undefined));
  const b = inDiscOrder(s.named, (t) => t.sourceFile);
  if (a.length < 2 || b.length < 2) return null;
  const fits = (i: number, j: number) => Math.abs(Math.trunc(a[i].durationSeconds) - b[j].durationSeconds) <= toleranceSeconds;

  // best[i][j]: the most pairs ours[i..] and theirs[j..] make; ways[i][j]: how many different pairings make that
  // many. Any order-preserving pairing either pairs i with j, or leaves i out, or leaves j out, so the count is
  // the three cases less the one counted twice (both left out).
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  const ways = Array.from({ length: a.length + 1 }, () => new Array<bigint>(b.length + 1).fill(1n));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const take = fits(i, j) ? 1 + best[i + 1][j + 1] : -1;
      const most = Math.max(take, best[i + 1][j], best[i][j + 1]);
      let count = 0n;
      if (take === most) count += ways[i + 1][j + 1];
      if (best[i + 1][j] === most) count += ways[i + 1][j];
      if (best[i][j + 1] === most) count += ways[i][j + 1];
      if (best[i + 1][j + 1] === most) count -= ways[i + 1][j + 1];
      best[i][j] = most;
      ways[i][j] = count;
    }
  }
  if (ways[0][0] !== 1n) return null;

  const pairs: TitlePair[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (fits(i, j) && best[i][j] === 1 + best[i + 1][j + 1]) pairs.push({ ours: a[i++], theirs: b[j++] });
    else if (best[i + 1][j] === best[i][j]) i++;
    else j++;
  }
  return enough(pairs, s, toleranceSeconds) ? pairs : null;
}

/** What TheDiscDB says a title is, in the spelling RexDB entries use; undefined when it says nothing usable. */
function summaryRole(t: SummaryTitle): string | undefined {
  if (/episode/i.test(t.type) && t.season !== undefined && t.episode !== undefined) {
    return `S${String(t.season).padStart(2, '0')}E${String(t.episode).padStart(2, '0')}`;
  }
  if (/trailer/i.test(t.type)) return 'extra:trailer';
  if (/featurette|behind/i.test(t.type)) return 'extra:featurette';
  if (/interview/i.test(t.type)) return 'extra:interview';
  if (/extra|bonus|deleted|promo/i.test(t.type)) return 'extra';
  return undefined;
}

/**
 * The summary as the title map Rexarr already knows how to apply, so TheDiscDB and RexDB end up in one code
 * path rather than two that drift apart. Keyed by TheDiscDB's own keys; `titlesForDisc` turns it into ours.
 */
export function summaryToTitles(summary: SummaryTitle[]): Record<string, string> {
  const titles: Record<string, string> = {};
  for (const t of summary) {
    const role = summaryRole(t);
    if (role) titles[t.sourceFile.toLowerCase()] = role;
  }
  return titles;
}

/**
 * The mapping keyed by our `titleKey`, which is what `applyEntry` looks titles up by.
 *
 * A key match maps every title of ours whose key the summary has, short extras included, as a Blu-ray always
 * was (there the two keys are the same string). A duration match maps exactly the pairs it found.
 */
export function titlesForDisc(ours: DiscTitle[], summary: SummaryTitle[], match: { by: 'key' | 'duration'; pairs: TitlePair[] }): Record<string, string> {
  const roles = new Map(Object.entries(summaryToTitles(summary)).map(([key, role]) => [normaliseKey(key), role]));
  const titles: Record<string, string> = {};
  if (match.by === 'key') {
    for (const t of ours) {
      const key = stableKey(t);
      const role = key === undefined ? undefined : roles.get(key);
      if (role) titles[titleKey(t)] = role;
    }
  } else {
    for (const p of match.pairs) {
      const role = roles.get(normaliseKey(p.theirs.sourceFile));
      if (role) titles[titleKey(p.ours)] = role;
    }
  }
  return titles;
}

/** One disc summary, wherever it came from. */
export interface DiscCandidate {
  folder: string;
  release: string;
  disc: string;
  titles: SummaryTitle[];
}

/** The disc that was picked, the mapping onto our titles, and how it was found. */
export interface DiscChoice {
  candidate: DiscCandidate;
  titles: Record<string, string>;
  matchedBy: 'key' | 'duration';
  /**
   * Whether the match says which disc of a set this is, rather than only that it is shaped like one of them.
   * False when nothing but running times that every disc of the season shares tells it from its siblings (see
   * matchIsConfident); such a choice is reported, not applied.
   */
  confident: boolean;
}

/** What `chooseDisc` knows about our disc beyond its titles. */
export interface ChooseOptions {
  /** The minimum title length the disc was scanned with. */
  minSeconds?: number;
  /** Which disc of the set ours is (from its label or the batch it was put in), when that is known. */
  discNumber?: number;
}

/**
 * Which disc of a set a TheDiscDB disc name says it is: "disc01", "Disc 2", "S01D02". Undefined when the name does
 * not say.
 */
export function discNumberOf(name: string | undefined): number | undefined {
  const s = (name ?? '').trim();
  const m = /(?:^|[^a-z])dis[ck][\s_-]*0*(\d{1,3})(?!\d)/i.exec(s) ?? /(?:^|[^a-z])s\d{1,2}[\s_-]*d0*(\d{1,3})(?!\d)/i.exec(s) ?? /^d0*(\d{1,3})$/i.exec(s);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** A key that is a bare title number ("01"), which every disc of a DVD season reuses, rather than a playlist. */
const bareNumber = (key: string) => /^\d+$/.test(key.trim());

/**
 * Whether the running times tell this disc from its siblings: every paired title of ours fits exactly one of
 * theirs within the tolerance, and theirs exactly one of ours. On a disc of episodes that all run 23:40 they do
 * not - disc 2 of the season lines up with disc 1's summary exactly as well as disc 1 does.
 */
export function durationsDiscriminate(pairs: TitlePair[], ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5, minSeconds?: number): boolean {
  const s = sides(ours, theirs, toleranceSeconds, minSeconds);
  const fit = (a: number, b: number) => Math.abs(Math.trunc(a) - b) <= toleranceSeconds;
  return pairs.every(
    (p) => s.named.filter((t) => fit(p.ours.durationSeconds, t.durationSeconds)).length === 1 && s.mine.filter((t) => fit(t.durationSeconds, p.theirs.durationSeconds)).length === 1,
  );
}

/**
 * Whether a match identifies the disc. A playlist key match is taken as it always was. A DVD title-number match
 * is, when the disc numbers agree or the running times discriminate. A duration-only match is only when the disc
 * numbers agree: with uniform episode lengths the in-order pairing is the only one there is, which says nothing
 * about which disc of the season this is.
 */
function matchIsConfident(by: 'key' | 'duration', pairs: TitlePair[], ours: DiscTitle[], candidate: DiscCandidate, opts: ChooseOptions): boolean {
  const theirNumber = discNumberOf(candidate.disc);
  const sameDisc = opts.discNumber !== undefined && theirNumber !== undefined && opts.discNumber === theirNumber;
  if (by === 'duration') return sameDisc;
  if (!pairs.every((p) => bareNumber(p.theirs.sourceFile))) return true;
  return sameDisc || durationsDiscriminate(pairs, ours, candidate.titles, 5, opts.minSeconds);
}

/** The candidate's mapping when its keys and durations match ours; null when they do not or it says nothing. */
export function keyChoice(ours: DiscTitle[], candidate: DiscCandidate, o: ChooseOptions = {}): DiscChoice | null {
  const pairs = pairByKey(ours, candidate.titles, 5, o.minSeconds);
  if (!pairs) return null;
  const titles = titlesForDisc(ours, candidate.titles, { by: 'key', pairs });
  return Object.keys(titles).length ? { candidate, titles, matchedBy: 'key', confident: matchIsConfident('key', pairs, ours, candidate, o) } : null;
}

/**
 * Both sides have the disc's own keys and not one of them is the same: a different disc, whatever its running
 * times. Disc 2 of a season is 00010-00013.mpls, disc 3 is 00020-00023.mpls; that they run equally long is no
 * reason to line them up.
 */
function keysDisjoint(ours: DiscTitle[], theirs: SummaryTitle[], minSeconds?: number): boolean {
  const s = sides(ours, theirs, 5, minSeconds);
  const mine = new Set(s.mine.map(stableKey).filter((k): k is string => k !== undefined));
  if (!mine.size) return false;
  return !s.named.some((t) => mine.has(normaliseKey(t.sourceFile)));
}

/** The one answer the choices give, or null when they do not all say the same about our titles. */
function agreed(choices: DiscChoice[]): DiscChoice | null {
  if (!choices.length) return null;
  const answer = (c: DiscChoice) => JSON.stringify(Object.entries(c.titles).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  if (!choices.every((c) => answer(c) === answer(choices[0]))) return null;
  // the same disc found twice (a season set and a complete box) is as sure as the surer of the two
  return { ...choices[0], confident: choices.some((c) => c.confident) };
}

/**
 * Which of these discs is the one in the drive.
 *
 * A disc whose number says it is another disc of the set than ours is not it, when both numbers are known. Of the
 * rest, every one that matches by key is looked at, and only one answer is accepted: two discs of a season that
 * both line up (DVD title numbers 01-04 on every disc, episodes of one length) and say different things are not
 * a choice between them, they are a sign it is not known which disc this is. The same disc in two releases - a
 * season set and a complete box - says the same thing, and that is not a doubt. Only when nothing matches by key
 * are durations tried, by the same rule, and never against a disc whose keys are all different from ours.
 *
 * The answer can still be one that does not tell the disc from its siblings (`confident` false); the caller
 * reports it rather than applying it.
 */
export function chooseDisc(ours: DiscTitle[], candidates: DiscCandidate[], o: ChooseOptions = {}): DiscChoice | null {
  const possible = candidates.filter((c) => {
    const theirs = discNumberOf(c.disc);
    return o.discNumber === undefined || theirs === undefined || theirs === o.discNumber;
  });
  const keyed = possible.map((c) => keyChoice(ours, c, o)).filter((c): c is DiscChoice => c !== null);
  if (keyed.length) return agreed(keyed);
  const aligned: DiscChoice[] = [];
  for (const c of possible) {
    if (keysDisjoint(ours, c.titles, o.minSeconds)) continue;
    const pairs = alignByDuration(ours, c.titles, 5, o.minSeconds);
    if (!pairs) continue;
    const titles = titlesForDisc(ours, c.titles, { by: 'duration', pairs });
    if (Object.keys(titles).length) aligned.push({ candidate: c, titles, matchedBy: 'duration', confident: matchIsConfident('duration', pairs, ours, c, o) });
  }
  return agreed(aligned);
}

/** The folder a series lives in: "Breaking Bad (2008)". */
export function seriesFolder(title: string, year?: number): string {
  return year ? `${title} (${year})` : title;
}

// ---- reading the repo ----------------------------------------------------------------------------

const cache = new Map<string, { at: number; value: unknown }>();
const TTL = 6 * 3600_000;

async function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value as T;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 300) cache.delete(cache.keys().next().value as string);
  return value;
}

async function json<T>(url: string): Promise<T | null> {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  return res?.ok ? ((await res.json().catch(() => null)) as T | null) : null;
}

async function text(url: string): Promise<string | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  return res?.ok ? await res.text().catch(() => null) : null;
}

/** The releases TheDiscDB has for a series, as folder names. */
export async function releasesFor(folder: string): Promise<string[]> {
  return cached(`releases:${folder}`, async () => {
    const body = await json<{ name: string; type: string }[]>(`${API}/contents/${encodeURI(`data/series/${folder}`)}`);
    return Array.isArray(body) ? body.filter((e) => e.type === 'dir').map((e) => e.name) : [];
  });
}

/** Every disc summary in a release, in disc order. */
export async function discSummaries(folder: string, release: string): Promise<{ disc: string; titles: SummaryTitle[] }[]> {
  return cached(`discs:${folder}/${release}`, async () => {
    const body = await json<{ name: string; type: string }[]>(`${API}/contents/${encodeURI(`data/series/${folder}/${release}`)}`);
    const names = (Array.isArray(body) ? body : []).filter((e) => e.type === 'file' && /-summary\.txt$/i.test(e.name)).map((e) => e.name).sort();
    const out: { disc: string; titles: SummaryTitle[] }[] = [];
    for (const name of names) {
      const body2 = await text(`${RAW}/${encodeURI(`data/series/${folder}/${release}/${name}`)}`);
      if (body2) out.push({ disc: name.replace(/-summary\.txt$/i, ''), titles: parseSummary(body2) });
    }
    return out;
  });
}

export interface DiscDbDiscMatch {
  folder: string;
  release: string;
  disc: string;
  /** What each of our titles is, keyed by RexDB's `titleKey` - the shape `applyEntry` takes. */
  titles: Record<string, string>;
  summary: SummaryTitle[];
  url: string;
  /** `key`: the disc's own playlist or title numbers lined up; `duration`: only the running times did. */
  matchedBy: 'key' | 'duration';
  /** False when the match does not tell this disc from the other discs of its set; it is then not applied. */
  confident: boolean;
}

/**
 * The disc in the drive, found in TheDiscDB by its shape.
 *
 * Every release of the series is looked through, because the same season comes as a season set, a complete
 * series box and a steelbook, and which of those is in the drive is not something the label reliably says. Every
 * summary is read before anything is chosen (chooseDisc), so that a second disc that matches as well - disc 2 of
 * a DVD season numbers its titles 01-04 like disc 1 does - is noticed rather than losing to the first one found.
 * `minSeconds` is the minimum title length the disc was scanned with, `discNumber` which disc of the set ours is,
 * when the caller knows them.
 */
export async function lookupDisc(series: { title: string; year?: number }, ours: DiscTitle[], opts: ChooseOptions = {}): Promise<DiscDbDiscMatch | null> {
  if (!series.title.trim() || ours.length < 2) return null;
  const folder = seriesFolder(series.title.trim(), series.year);
  const releases = await releasesFor(folder);
  const seen: DiscCandidate[] = [];
  for (const release of releases) {
    for (const disc of await discSummaries(folder, release)) seen.push({ folder, release, disc: disc.disc, titles: disc.titles });
  }
  const choice = chooseDisc(ours, seen, opts);
  if (!choice) return null;
  return {
    folder,
    release: choice.candidate.release,
    disc: choice.candidate.disc,
    titles: choice.titles,
    summary: choice.candidate.titles,
    url: `${THEDISCDB_SITE}/series/${slugify(folder)}`,
    matchedBy: choice.matchedBy,
    confident: choice.confident,
  };
}

/** "Breaking Bad (2008)" → "breaking-bad-2008", the shape the site's own URLs use. */
export function slugify(folder: string): string {
  return folder
    .toLowerCase()
    .replace(/[()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
