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
 * The key a title can be matched on at all. A bare index is not one: it is MakeMKV's numbering after its own
 * minimum-length filter, and on a DVD index 1 looks exactly like title 01 while usually being title 02. A title
 * read before titles carried their number is not matched, as before.
 */
function stableKey(t: DiscTitle): string | undefined {
  return (t.sourceFile ?? '').trim() || (t.sourceTitleId ?? '').trim() ? discDbKey(t) : undefined;
}

/** One of our titles and the summary entry it was found to be. */
export interface TitlePair {
  ours: DiscTitle;
  theirs: SummaryTitle;
}

/** Our titles and theirs paired by the disc's own numbers, when the durations agree; null when the disc is not it. */
export function pairByKey(ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5): TitlePair[] | null {
  const mine = ours.filter((t) => !t.short);
  const named = theirs.filter((t) => t.durationSeconds > 0);
  const byKey = new Map<string, DiscTitle>();
  for (const t of mine) {
    const key = stableKey(t);
    if (key !== undefined && !byKey.has(key)) byKey.set(key, t);
  }
  const ourCount = new Set(mine.map((t) => stableKey(t) ?? `#${t.id}`)).size;
  if (ourCount < 2 || named.length < 2) return null;
  const pairs: TitlePair[] = [];
  for (const t of named) {
    const m = byKey.get(normaliseKey(t.sourceFile));
    if (m && Math.abs(Math.trunc(m.durationSeconds) - t.durationSeconds) <= toleranceSeconds) pairs.push({ ours: m, theirs: t });
  }
  // most of what they describe has to be here, and most of what is here has to be described
  return pairs.length / named.length >= 0.8 && pairs.length / ourCount >= 0.8 ? pairs : null;
}

/**
 * Is the disc in the drive the disc this summary describes?
 *
 * Playlists alone are not enough - two discs of one season are pressed from the same template and reuse the
 * numbers - so the duration has to agree too. A few seconds of slack covers MakeMKV rounding and the odd
 * re-authoring; anything looser starts matching disc 2 to disc 3. DVD title numbers are reused the same way:
 * every disc of a season has a title 01.
 */
export function discMatches(ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5): boolean {
  return pairByKey(ours, theirs, toleranceSeconds) !== null;
}

/**
 * The summary as the title map Rexarr already knows how to apply, so TheDiscDB and RexDB end up in one code
 * path rather than two that drift apart. Keyed by TheDiscDB's own keys; `titlesForDisc` turns it into ours.
 */
export function summaryToTitles(summary: SummaryTitle[]): Record<string, string> {
  const titles: Record<string, string> = {};
  for (const t of summary) {
    const key = t.sourceFile.toLowerCase();
    if (/episode/i.test(t.type) && t.season !== undefined && t.episode !== undefined) {
      titles[key] = `S${String(t.season).padStart(2, '0')}E${String(t.episode).padStart(2, '0')}`;
    } else if (/trailer/i.test(t.type)) titles[key] = 'extra:trailer';
    else if (/featurette|behind/i.test(t.type)) titles[key] = 'extra:featurette';
    else if (/interview/i.test(t.type)) titles[key] = 'extra:interview';
    else if (/extra|bonus|deleted|promo/i.test(t.type)) titles[key] = 'extra';
  }
  return titles;
}

/**
 * The mapping keyed by our `titleKey`, which is what `applyEntry` looks titles up by. On a Blu-ray the two keys
 * are the same string, so this is the summary's own mapping, cut to the titles we have.
 */
export function titlesForDisc(ours: DiscTitle[], summary: SummaryTitle[]): Record<string, string> {
  const roles = new Map(Object.entries(summaryToTitles(summary)).map(([key, role]) => [normaliseKey(key), role]));
  const titles: Record<string, string> = {};
  for (const t of ours) {
    const key = stableKey(t);
    const role = key === undefined ? undefined : roles.get(key);
    if (role) titles[titleKey(t)] = role;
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

/** The disc that was picked and the mapping onto our titles. */
export interface DiscChoice {
  candidate: DiscCandidate;
  titles: Record<string, string>;
  /** False when the match does not tell this disc from the other discs of its set; such a choice is not applied. */
  confident: boolean;
}

/** Which disc of a set a TheDiscDB disc name says it is: "disc01", "Disc 2", "S01D02". Undefined when it does not say. */
export function discNumberOf(name: string | undefined): number | undefined {
  const s = (name ?? '').trim();
  const m = /(?:^|[^a-z])dis[ck][\s_-]*0*(\d{1,3})(?!\d)/i.exec(s) ?? /(?:^|[^a-z])s\d{1,2}[\s_-]*d0*(\d{1,3})(?!\d)/i.exec(s) ?? /^d0*(\d{1,3})$/i.exec(s);
  const n = m ? Number(m[1]) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * Whether the running times tell this disc from its siblings: every paired title of ours fits exactly one of
 * theirs within the tolerance, and theirs exactly one of ours. On a disc of episodes that all run 23:40 they do
 * not - disc 2 of the season lines up with disc 1's summary exactly as well as disc 1 does.
 */
export function durationsDiscriminate(pairs: TitlePair[], ours: DiscTitle[], theirs: SummaryTitle[], toleranceSeconds = 5): boolean {
  const mine = ours.filter((t) => !t.short);
  const named = theirs.filter((t) => t.durationSeconds > 0);
  const fit = (a: number, b: number) => Math.abs(Math.trunc(a) - b) <= toleranceSeconds;
  return pairs.every((p) => named.filter((t) => fit(p.ours.durationSeconds, t.durationSeconds)).length === 1 && mine.filter((t) => fit(t.durationSeconds, p.theirs.durationSeconds)).length === 1);
}

/** What `chooseDisc` knows about our disc beyond its titles. */
export interface ChooseOptions {
  /** Which disc of the set ours is (from its label or the batch it was put in), when that is known. */
  discNumber?: number;
}

/**
 * The candidate's mapping when its keys and durations match ours; null when they do not or it says nothing. A
 * playlist match is trusted as it always was. A DVD title-number match is only when the disc numbers agree or the
 * running times discriminate: every disc of a season numbers its titles 01, 02, ...
 */
export function keyChoice(ours: DiscTitle[], candidate: DiscCandidate, opts: ChooseOptions = {}): DiscChoice | null {
  const pairs = pairByKey(ours, candidate.titles);
  if (!pairs) return null;
  const titles = titlesForDisc(ours, candidate.titles);
  if (!Object.keys(titles).length) return null;
  const theirNumber = discNumberOf(candidate.disc);
  const sameDisc = opts.discNumber !== undefined && theirNumber !== undefined && opts.discNumber === theirNumber;
  const confident = !pairs.every((p) => /^\d+$/.test(p.theirs.sourceFile.trim())) || sameDisc || durationsDiscriminate(pairs, ours, candidate.titles);
  return { candidate, titles, confident };
}

/**
 * Which of these discs is the one in the drive.
 *
 * A disc whose number says it is another disc of the set than ours is not it, when both numbers are known. Of the
 * rest, every one that matches is looked at, and only one answer is accepted: two discs of a season that both
 * match and say different things are a sign it is not known which disc this is. The same disc in two releases - a
 * season set and a complete box - says the same thing, and that is not a doubt.
 */
export function chooseDisc(ours: DiscTitle[], candidates: DiscCandidate[], opts: ChooseOptions = {}): DiscChoice | null {
  const hits = candidates
    .filter((c) => {
      const theirs = discNumberOf(c.disc);
      return opts.discNumber === undefined || theirs === undefined || theirs === opts.discNumber;
    })
    .map((c) => keyChoice(ours, c, opts))
    .filter((c): c is DiscChoice => c !== null);
  if (!hits.length) return null;
  const answer = (c: DiscChoice) => JSON.stringify(Object.entries(c.titles).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  if (!hits.every((c) => answer(c) === answer(hits[0]))) return null;
  return { ...hits[0], confident: hits.some((c) => c.confident) };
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
  return { folder, release: choice.candidate.release, disc: choice.candidate.disc, titles: choice.titles, summary: choice.candidate.titles, url: `${THEDISCDB_SITE}/series/${slugify(folder)}`, confident: choice.confident };
}

/** "Breaking Bad (2008)" → "breaking-bad-2008", the shape the site's own URLs use. */
export function slugify(folder: string): string {
  return folder
    .toLowerCase()
    .replace(/[()]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
