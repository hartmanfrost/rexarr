/**
 * How the native readers describe a title, in one place so the Blu-ray and DVD scanners cannot drift apart.
 *
 * The rest of Rexarr was written against MakeMKV's title list, and reads its strings: codecRank (audio.ts)
 * and ffCodec (estimate.ts) match codec names by pattern, the estimate takes a subtitle's language from the
 * last word of "PGS eng", resolutionTag splits "1920x1080" on the x. A native title has to read the same,
 * so everything a scanner puts in a DiscTitle goes through here.
 */
import type { DiscAudioTrack, DiscTitle } from '../../../../shared/types.js';
import { codecRank } from '../audio.js';

/** Codec names, in MakeMKV's vocabulary where it has one. */
export const CODEC = {
  mpeg1: 'Mpeg1',
  mpeg2: 'Mpeg2',
  /** H.264 / AVC: MakeMKV calls it Mpeg4. */
  h264: 'Mpeg4',
  /** H.264 MVC, the dependent view of a 3D disc: never ripped. */
  mvc: 'MVC',
  hevc: 'HEVC',
  vc1: 'VC-1',
  lpcm: 'LPCM',
  ac3: 'AC3',
  eac3: 'E-AC3',
  dts: 'DTS',
  dtsHdHra: 'DTS-HD HRA',
  dtsHdMa: 'DTS-HD MA',
  truehd: 'TrueHD',
  mp2: 'MP2',
  pgs: 'PGS',
  vobsub: 'VOBSUB',
  textst: 'TextST',
  ig: 'IG',
} as const;

/** ISO 639-1, ISO 639-2/B, ISO 639-2/T (when it differs) and the English name. */
const LANGUAGES: [string, string, string | null, string][] = [
  ['aa', 'aar', null, 'Afar'],
  ['af', 'afr', null, 'Afrikaans'],
  ['am', 'amh', null, 'Amharic'],
  ['ar', 'ara', null, 'Arabic'],
  ['as', 'asm', null, 'Assamese'],
  ['az', 'aze', null, 'Azerbaijani'],
  ['be', 'bel', null, 'Belarusian'],
  ['bg', 'bul', null, 'Bulgarian'],
  ['bn', 'ben', null, 'Bengali'],
  ['bo', 'tib', 'bod', 'Tibetan'],
  ['bs', 'bos', null, 'Bosnian'],
  ['ca', 'cat', null, 'Catalan'],
  ['cs', 'cze', 'ces', 'Czech'],
  ['cy', 'wel', 'cym', 'Welsh'],
  ['da', 'dan', null, 'Danish'],
  ['de', 'ger', 'deu', 'German'],
  ['el', 'gre', 'ell', 'Greek'],
  ['en', 'eng', null, 'English'],
  ['eo', 'epo', null, 'Esperanto'],
  ['es', 'spa', null, 'Spanish'],
  ['et', 'est', null, 'Estonian'],
  ['eu', 'baq', 'eus', 'Basque'],
  ['fa', 'per', 'fas', 'Persian'],
  ['fi', 'fin', null, 'Finnish'],
  ['fo', 'fao', null, 'Faroese'],
  ['fr', 'fre', 'fra', 'French'],
  ['ga', 'gle', null, 'Irish'],
  ['gd', 'gla', null, 'Gaelic'],
  ['gl', 'glg', null, 'Galician'],
  ['gu', 'guj', null, 'Gujarati'],
  ['he', 'heb', null, 'Hebrew'],
  ['hi', 'hin', null, 'Hindi'],
  ['hr', 'hrv', null, 'Croatian'],
  ['hu', 'hun', null, 'Hungarian'],
  ['hy', 'arm', 'hye', 'Armenian'],
  ['id', 'ind', null, 'Indonesian'],
  ['is', 'ice', 'isl', 'Icelandic'],
  ['it', 'ita', null, 'Italian'],
  ['ja', 'jpn', null, 'Japanese'],
  ['ka', 'geo', 'kat', 'Georgian'],
  ['kk', 'kaz', null, 'Kazakh'],
  ['km', 'khm', null, 'Khmer'],
  ['kn', 'kan', null, 'Kannada'],
  ['ko', 'kor', null, 'Korean'],
  ['ku', 'kur', null, 'Kurdish'],
  ['la', 'lat', null, 'Latin'],
  ['lb', 'ltz', null, 'Luxembourgish'],
  ['lo', 'lao', null, 'Lao'],
  ['lt', 'lit', null, 'Lithuanian'],
  ['lv', 'lav', null, 'Latvian'],
  ['mk', 'mac', 'mkd', 'Macedonian'],
  ['ml', 'mal', null, 'Malayalam'],
  ['mn', 'mon', null, 'Mongolian'],
  ['mr', 'mar', null, 'Marathi'],
  ['ms', 'may', 'msa', 'Malay'],
  ['mt', 'mlt', null, 'Maltese'],
  ['my', 'bur', 'mya', 'Burmese'],
  ['nb', 'nob', null, 'Norwegian Bokmal'],
  ['ne', 'nep', null, 'Nepali'],
  ['nl', 'dut', 'nld', 'Dutch'],
  ['nn', 'nno', null, 'Norwegian Nynorsk'],
  ['no', 'nor', null, 'Norwegian'],
  ['pa', 'pan', null, 'Punjabi'],
  ['pl', 'pol', null, 'Polish'],
  ['ps', 'pus', null, 'Pashto'],
  ['pt', 'por', null, 'Portuguese'],
  ['ro', 'rum', 'ron', 'Romanian'],
  ['ru', 'rus', null, 'Russian'],
  ['sa', 'san', null, 'Sanskrit'],
  ['si', 'sin', null, 'Sinhala'],
  ['sk', 'slo', 'slk', 'Slovak'],
  ['sl', 'slv', null, 'Slovenian'],
  ['so', 'som', null, 'Somali'],
  ['sq', 'alb', 'sqi', 'Albanian'],
  ['sr', 'srp', null, 'Serbian'],
  ['sv', 'swe', null, 'Swedish'],
  ['sw', 'swa', null, 'Swahili'],
  ['ta', 'tam', null, 'Tamil'],
  ['te', 'tel', null, 'Telugu'],
  ['tg', 'tgk', null, 'Tajik'],
  ['th', 'tha', null, 'Thai'],
  ['tl', 'tgl', null, 'Tagalog'],
  ['tr', 'tur', null, 'Turkish'],
  ['uk', 'ukr', null, 'Ukrainian'],
  ['ur', 'urd', null, 'Urdu'],
  ['uz', 'uzb', null, 'Uzbek'],
  ['vi', 'vie', null, 'Vietnamese'],
  ['yi', 'yid', null, 'Yiddish'],
  ['zh', 'chi', 'zho', 'Chinese'],
  ['zu', 'zul', null, 'Zulu'],
];

const BY_CODE = new Map<string, { code: string; name: string }>();
for (const [two, bib, term, name] of LANGUAGES) {
  const entry = { code: bib, name };
  BY_CODE.set(two, entry);
  BY_CODE.set(bib, entry);
  if (term) BY_CODE.set(term, entry);
}
// codes discs and tools use that are not languages of their own
BY_CODE.set('iw', BY_CODE.get('he')!);
BY_CODE.set('in', BY_CODE.get('id')!);
BY_CODE.set('ji', BY_CODE.get('yi')!);

/**
 * A language code as Rexarr stores it: ISO 639-2/B, lowercase ("eng", "ger", "fre"), which is also what
 * Matroska and MakeMKV use. DVDs store ISO 639-1 ("en") and some tools hand back 639-2/T ("deu"); both map
 * here. A three-letter code that is not in the table is kept as it is. Blank, "und", "xx" and anything
 * unreadable become '' (no language), which is how MakeMKV reports a track without one.
 */
export function normaliseLanguage(code: string | undefined | null): string {
  const c = (code ?? '').trim().toLowerCase().replace(/\0/g, '');
  if (!c || c === 'und' || c === 'xx' || c === 'zxx' || c === 'mis' || c === 'mul') return '';
  const known = BY_CODE.get(c);
  if (known) return known.code;
  return /^[a-z]{3}$/.test(c) ? c : '';
}

/** "English" for "eng" (or "en", or "en-US"), undefined when the code is not in the table. */
export function languageName(code: string | undefined | null): string | undefined {
  const c = (code ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return BY_CODE.get(c)?.name;
}

/** Two digits at least: the form a DVD title number takes in sourceTitleId, as MakeMKV and TheDiscDB write it. */
export function padTitleNumber(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, '0');
}

/** The file a title is ripped to inside the work folder, as MakeMKV would call it. */
export function titleFileName(id: number): string {
  return `title_t${String(id).padStart(2, '0')}.mkv`;
}

/** "00800.mpls" for 800. */
export function playlistFile(n: number): string {
  return `${String(n).padStart(5, '0')}.mpls`;
}

/** 800 for "00800.mpls" (any case, with or without a path); null when it is not a playlist name. */
export function playlistNumber(file: string | undefined): number | null {
  const m = /(?:^|[\\/])(\d{5})\.mpls$/i.exec((file ?? '').trim());
  return m ? Number(m[1]) : null;
}

/** 6 for "06"; null when it is not a title number. */
export function dvdTitleNumber(id: string | undefined): number | null {
  const s = (id ?? '').trim();
  return /^\d{1,3}$/.test(s) && Number(s) > 0 ? Number(s) : null;
}

/** "Stereo", "5.1", "7.1" - what MakeMKV writes as the channel layout. */
export function channelLayout(channels: number | undefined): string | undefined {
  switch (channels) {
    case 1:
      return 'Mono';
    case 2:
      return 'Stereo';
    case 3:
      return '2.1';
    case 6:
      return '5.1';
    case 7:
      return '6.1';
    case 8:
      return '7.1';
    default:
      return channels ? `${channels}ch` : undefined;
  }
}

export interface AudioParts {
  codec: string;
  /** Any form; normalised here. */
  language: string;
  channels?: number;
  bitrateKbps?: number;
  /** "Director's comments", as the disc labels it. */
  name?: string;
}

/** One audio track, built the way makemkv.ts builds it, label included. `index` is its place among the title's audio tracks. */
export function audioTrack(index: number, a: AudioParts): DiscAudioTrack {
  const language = normaliseLanguage(a.language);
  const languageNameText = languageName(language);
  const layout = channelLayout(a.channels);
  return {
    index,
    codec: a.codec,
    language,
    languageName: languageNameText,
    channels: a.channels,
    bitrateKbps: a.bitrateKbps,
    name: a.name,
    lossless: codecRank(a.codec).lossless,
    label: [languageNameText || language || 'Unknown', [a.codec, layout ?? '', a.bitrateKbps ? `${a.bitrateKbps} kbps` : ''].filter(Boolean).join(' ')].filter(Boolean).join(' · '),
  };
}

/** "TrueHD 8ch eng", the short form DiscTitle.audio holds. */
export function audioSummary(t: Pick<DiscAudioTrack, 'codec' | 'channels' | 'language'>): string {
  return [t.codec, t.channels ? `${t.channels}ch` : '', t.language].filter(Boolean).join(' ');
}

/** "PGS eng": the codec first and the language last, which is how the estimate reads it. */
export function subtitleSummary(codec: string, language: string): string {
  return [codec, normaliseLanguage(language)].filter(Boolean).join(' ');
}

export interface TitleParts {
  id: number;
  name: string;
  /** Seconds; truncated here, as MakeMKV's H:MM:SS is. */
  durationSeconds: number;
  /** A real estimate: the size estimate divides by it. Blu-ray from the clips, DVD from the cells. */
  sizeBytes: number;
  chapters: number;
  /** Blu-ray: "00800.mpls". Leave it out for a DVD - RexDB keys DVD titles by their index. */
  sourceFile?: string;
  /** DVD: the disc's own title number, any form; stored zero-padded ("06"). */
  sourceTitleId?: string | number;
  video?: { codec: string; resolution?: string; frameRate?: string };
  audio: AudioParts[];
  subtitles: { codec: string; language: string }[];
}

/** A DiscTitle in exactly the shape MakeMKV's scan produces, so nothing downstream can tell the two apart. */
export function nativeTitle(p: TitleParts): DiscTitle {
  const audioTracks = p.audio.map((a, i) => audioTrack(i, a));
  const titleNumber = p.sourceTitleId === undefined || p.sourceTitleId === '' ? NaN : Number(p.sourceTitleId);
  const sourceTitleId = Number.isInteger(titleNumber) && titleNumber > 0 ? padTitleNumber(titleNumber) : undefined;
  const resolution = p.video?.resolution && /^\d+x\d+$/.test(p.video.resolution) ? p.video.resolution : undefined;
  const frameRate = p.video?.frameRate && /^\d/.test(p.video.frameRate) ? p.video.frameRate : undefined;
  return {
    id: p.id,
    name: p.name,
    durationSeconds: Math.max(0, Math.trunc(p.durationSeconds)),
    sizeBytes: Math.max(0, Math.round(p.sizeBytes)),
    chapters: Math.max(0, Math.trunc(p.chapters)),
    fileName: titleFileName(p.id),
    ...(p.sourceFile ? { sourceFile: p.sourceFile } : {}),
    ...(sourceTitleId ? { sourceTitleId } : {}),
    videoCodec: p.video?.codec,
    resolution,
    frameRate,
    audio: audioTracks.map(audioSummary),
    audioTracks,
    subtitles: p.subtitles.map((s) => subtitleSummary(s.codec, s.language)),
  };
}
