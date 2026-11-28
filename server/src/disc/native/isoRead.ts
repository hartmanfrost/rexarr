/**
 * Reading files out of a disc image without mounting it: a pod cannot loop-mount, and a mount would need root.
 *
 * Listing and extraction go through 7z (7zip / p7zip-full) or bsdtar (libarchive), whichever tools.ts found.
 * Verified on the synthetic images: a Blu-ray image (UDF 2.50 with a metadata partition, its .m2ts stored as UDF
 * real-time files) is read only by 7-Zip 26 or later - 7-Zip 25 refuses it ("Cannot open the file as archive")
 * and bsdtar lists it as empty with exit 0, because it has no UDF reader. DVD images carry an ISO 9660 bridge,
 * which every 7-Zip and bsdtar read. tools.ts therefore prefers the newest 7-Zip, and an empty bsdtar listing
 * is reported as "cannot read", never as an empty image.
 *
 * Only metadata is ever extracted - playlists, clip information, IFOs, the disc name - into a temporary folder
 * under os.tmpdir() that the caller removes (exec.ts withTempDir). The image is opened read-only and nothing is
 * written next to it.
 *
 * Format safety: an image is a download, and a tool that guesses its format reads a ZIP or a 7z archive named .iso
 * just as well - with its compression, and with the parser of whatever format it claims to be. So an image is only
 * handed to a tool once its own volume descriptors say it is ISO 9660 or UDF (read here, in TypeScript), 7-Zip is
 * told the format (-tudf, then -tiso; never its own guess) and every later call uses the one the listing worked
 * with, and a listing that names one file twice is refused. Neither ISO 9660 nor UDF compresses, so the sizes of
 * the listing are what an extraction writes.
 *
 * Path safety: an image is untrusted input. Every entry name is checked with safeEntryPath() before anything is
 * written, the extraction names the entries it wants rather than extracting by pattern (7-Zip with wildcards
 * off, -spd; bsdtar only ever writes to a pipe, and the file is written here), and every written file is
 * checked to lie inside the destination folder after it is written (a symlink entry is never followed and
 * never created: one that appears is removed and the extraction fails).
 *
 * Some answers need no tool at all and are read from the image's volume descriptors in TypeScript: the volume
 * label (UDF and ISO 9660), whether an image is a DVD (its ISO 9660 root directory), and the UDF revision, by
 * which a Blu-ray image is still recognised as one where the tool cannot read it.
 *
 * Pure parts (safeEntryPath, the listing parsers, the volume descriptor reader) are unit
 * tested in isoRead.test.ts; listing and extraction are tested against the synthetic images.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IsoEntry, NativeToolsInfo } from './types.js';
import { bounded, readToolBytes, runTool } from './exec.js';

const SECTOR = 2048;
const LIST_TIMEOUT_MS = 120_000;
const EXTRACT_TIMEOUT_MS = 120_000;
const HEAD_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_EXTRACT_BYTES = 64 * 1024 * 1024;
/** More files than any disc's metadata (an obfuscated disc has a few thousand playlists). */
const MAX_EXTRACT_ENTRIES = 20_000;
/** Names per 7-Zip run, so the command line stays far below every platform's limit. */
const NAMES_PER_RUN = 200;

/**
 * An entry name as a safe relative path with forward slashes ("BDMV/PLAYLIST/00800.mpls"), or null when it is
 * absolute, has a drive letter, climbs out with "..", holds a NUL or a control character, or is empty.
 */
export function safeEntryPath(entry: string): string | null {
  if (typeof entry !== 'string' || !entry) return null;
  if (/[\u0000-\u001f\u007f]/.test(entry)) return null;
  const p = entry.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[a-z]:/i.test(p)) return null;
  const parts = p.split('/').filter((s) => s !== '' && s !== '.');
  // ".." climbs out; a colon inside a name is a drive or an NTFS stream on Windows, and no disc file has one
  if (!parts.length || parts.some((s) => s === '..' || s.includes(':'))) return null;
  return parts.join('/');
}

// ---- listings -----------------------------------------------------------------------------------------

/**
 * `7z l -slt` output as entries. The archive's own block (its path and type) comes first and ends at a line of
 * ten dashes; every entry after it is a block of "Key = value" lines. Links and unsafe names are left out.
 */
export function parse7zList(stdout: string): IsoEntry[] {
  const text = (stdout ?? '').replace(/\r\n?/g, '\n');
  const sep = /^-{10}$/m.exec(text);
  const body = sep ? text.slice(sep.index + sep[0].length) : text;
  const out: IsoEntry[] = [];
  for (const block of body.split(/\n[ \t]*\n/)) {
    const fields = new Map<string, string>();
    for (const line of block.split('\n')) {
      const m = /^([A-Za-z][A-Za-z ]*?) =(?: (.*))?$/.exec(line);
      if (m) fields.set(m[1], m[2] ?? '');
    }
    const raw = fields.get('Path');
    if (raw === undefined) continue;
    if ((fields.get('Symbolic Link') ?? '').trim() || (fields.get('Hard Link') ?? '').trim()) continue;
    const p = safeEntryPath(raw);
    if (!p) continue;
    const dir = fields.has('Folder') ? fields.get('Folder') === '+' : /D/.test(fields.get('Attributes') ?? '');
    out.push({ path: p, size: dir ? 0 : Number(fields.get('Size')) || 0, dir });
  }
  return out;
}

/**
 * `bsdtar -tv` output as entries: "-r--------  1 0  0  8192 Nov 28 02:19 VIDEO_TS/VIDEO_TS.IFO". Only files and
 * folders are kept: links, devices and the root "." are left out.
 */
export function parseBsdtarList(stdout: string): IsoEntry[] {
  const out: IsoEntry[] = [];
  for (const line of (stdout ?? '').split(/\r?\n/)) {
    const m = /^([-dlbcphs])\S{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+[A-Za-z]{3}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4})\s(.+)$/.exec(line);
    if (!m || (m[1] !== '-' && m[1] !== 'd')) continue;
    const p = safeEntryPath(m[3]);
    if (!p) continue;
    out.push({ path: p, size: m[1] === 'd' ? 0 : Number(m[2]), dir: m[1] === 'd' });
  }
  return out;
}

/** The last line a tool printed that says something, with the phrases MakeMKV's error handling reacts to defused. */
function lastLine(text: string): string {
  const line =
    (text ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? '';
  return line.replace(/could not open the disc/gi, 'could not read the image').replace(/failed to open disc/gi, 'could not read the image');
}

function noTool(tools: NativeToolsInfo): Error {
  return new Error(`No program to read disc images was found (${tools.iso.error ?? 'install 7-Zip 26 or later, the 7zz program'})`);
}

function sevenZipName(tools: NativeToolsInfo): string {
  return ['7-Zip', tools.iso.version].filter(Boolean).join(' ');
}

/** The formats 7-Zip is told an image is, in the order they are tried: UDF (every Blu-ray, and DVD-Video's own), then ISO 9660. */
const SEVEN_ZIP_TYPES = ['udf', 'iso'] as const;
type SevenZipType = (typeof SEVEN_ZIP_TYPES)[number];

/** The format a listing of this image worked with, so extraction and reading use the same one. */
const sevenZipTypes = new Map<string, SevenZipType>();
const typeKey = (tools: NativeToolsInfo, iso: string) => `${tools.iso.path}\n${path.resolve(iso)}`;

/** A file the listing names twice (case folded): an image that is not what it says, refused rather than guessed at. */
export function duplicateEntry(entries: IsoEntry[]): string | undefined {
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.dir) continue;
    const key = e.path.toLowerCase();
    if (seen.has(key)) return e.path;
    seen.add(key);
  }
  return undefined;
}

/** Whether the file has the volume descriptors of a disc image at all: ISO 9660, or a UDF anchor. */
async function looksLikeImage(iso: string, signal?: AbortSignal): Promise<boolean> {
  const d = await bounded(readIsoDescriptors(iso), `Reading ${iso}`, signal).catch((err: unknown) => {
    if (signal?.aborted) throw err;
    return null;
  });
  return !!d && (d.isoRoot !== undefined || d.udfLogicalVolume !== undefined || d.udfPrimaryVolume !== undefined || d.udfRevision !== undefined);
}

/** Every file and folder in the image. Timeout: 2 minutes per try. */
export async function listIso(iso: string, tools: NativeToolsInfo, signal?: AbortSignal): Promise<IsoEntry[]> {
  const t = tools.iso;
  if (!t.available || !t.tool) throw noTool(tools);
  const name = path.basename(iso);
  if (!(await looksLikeImage(iso, signal))) throw new Error(`${name} is not a disc image: it has neither ISO 9660 nor UDF volume descriptors`);
  const checked = (entries: IsoEntry[]) => {
    const twice = duplicateEntry(entries);
    if (twice) throw new Error(`${name} lists ${twice} more than once; an image like that is not read`);
    return entries;
  };
  if (t.tool === '7z') {
    let why = '';
    for (const type of SEVEN_ZIP_TYPES) {
      const r = await runTool(t.path, ['l', '-slt', '-sccUTF-8', `-t${type}`, '--', iso], { timeoutMs: LIST_TIMEOUT_MS, signal });
      const entries = parse7zList(r.stdout);
      // exit 1 is a warning (data after the end of the image and the like); the listing still stands
      if ((r.code === 0 || r.code === 1) && entries.length) {
        sevenZipTypes.set(typeKey(tools, iso), type);
        return checked(entries);
      }
      // "ERROR: /path/to/x.iso : Cannot open the file as archive" - the path is already in the sentence
      why ||= r.code === 0 ? 'it lists nothing' : (lastLine(r.stderr) || lastLine(r.stdout) || `exit code ${r.code}`).replace(/^ERROR:\s*/i, '').replace(/^.*?\s:\s+/, '');
    }
    throw new Error(`${sevenZipName(tools)} cannot read ${name} as UDF or ISO 9660: ${why || 'it lists nothing'} (Blu-ray images need 7-Zip 26 or later)`);
  }
  const r = await runTool(t.path, ['-tv', '--numeric-owner', '-f', iso], { timeoutMs: LIST_TIMEOUT_MS, signal });
  const entries = parseBsdtarList(r.stdout);
  if (r.code !== 0 && !entries.length) throw new Error(`bsdtar cannot read ${name}: ${lastLine(r.stderr) || `exit code ${r.code}`}`);
  // bsdtar reads ISO 9660 only; on a UDF-only image (every Blu-ray) it lists nothing and still exits 0
  if (!entries.length) throw new Error(`bsdtar found nothing in ${name}: it reads ISO 9660 images only, not UDF ones such as Blu-ray images (install 7-Zip 26 or later)`);
  return checked(entries);
}

/** The -t option for a 7-Zip call on this image: the format its listing worked with, listing it first if need be. */
async function sevenZipTypeArg(iso: string, tools: NativeToolsInfo, signal?: AbortSignal): Promise<string> {
  let type = sevenZipTypes.get(typeKey(tools, iso));
  if (!type) {
    await listIso(iso, tools, signal);
    type = sevenZipTypes.get(typeKey(tools, iso));
  }
  if (!type) throw new Error(`${path.basename(iso)}: no format to read it as`);
  return `-t${type}`;
}

// ---- extraction ---------------------------------------------------------------------------------------

/** Every path under `dir`, relative, with whether it is a symlink; links are reported, never followed. */
async function walk(dir: string, rel = ''): Promise<{ rel: string; link: boolean; dir: boolean }[]> {
  let items: fs.Dirent[];
  try {
    items = await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { rel: string; link: boolean; dir: boolean }[] = [];
  for (const it of items) {
    const r = rel ? `${rel}/${it.name}` : it.name;
    if (it.isSymbolicLink()) out.push({ rel: r, link: true, dir: false });
    else if (it.isDirectory()) {
      out.push({ rel: r, link: false, dir: true });
      out.push(...(await walk(dir, r)));
    } else out.push({ rel: r, link: false, dir: false });
  }
  return out;
}

/** True when `p` is `root` or lies inside it. Both are resolved; the caller passes real paths. */
function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * After an extraction: everything new in `destDir` must be a requested file or a folder on the way to one,
 * no symlink anywhere, and every requested file must resolve inside `destDir`. Anything else is removed and
 * the extraction fails. Returns the absolute paths of the requested files that were written.
 */
export async function checkExtracted(destDir: string, before: Set<string>, requested: Set<string>): Promise<string[]> {
  const root = await fs.promises.realpath(destDir);
  const now = await walk(destDir);
  const folders = new Set<string>();
  for (const r of requested) {
    const parts = r.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  const bad: string[] = [];
  for (const e of now) {
    if (before.has(e.rel)) continue;
    if (e.link || (e.dir ? !folders.has(e.rel) : !requested.has(e.rel))) bad.push(e.rel);
  }
  if (bad.length) {
    for (const b of bad) await fs.promises.rm(path.join(destDir, b), { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`The image extraction wrote something that was not asked for (${bad.slice(0, 3).join(', ')}); it was removed`);
  }
  const written: string[] = [];
  for (const r of requested) {
    const abs = path.join(destDir, r);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(abs);
    } catch {
      continue;
    }
    const real = await fs.promises.realpath(abs);
    if (!st.isFile() || !inside(root, real)) {
      await fs.promises.rm(abs, { recursive: true, force: true }).catch(() => undefined);
      throw new Error(`The image extraction of ${r} did not produce a plain file inside the work folder; it was removed`);
    }
    written.push(abs);
  }
  return written;
}

/**
 * Extract the named entries (as listIso returned them) into `destDir`, keeping their relative paths. Returns the
 * absolute paths written, every one inside `destDir`. An entry that is not in the image is skipped, not an error.
 * Refuses (rejects) when an entry's total size is over `maxBytes` (default 64 MiB): metadata is small, and a
 * request for a stream file here is a bug. `listing` saves a second listing when the caller already has one.
 */
export async function extractIsoFiles(iso: string, entries: string[], destDir: string, tools: NativeToolsInfo, opts: { signal?: AbortSignal; maxBytes?: number; listing?: IsoEntry[] } = {}): Promise<string[]> {
  const t = tools.iso;
  if (!t.available || !t.tool) throw noTool(tools);
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_EXTRACT_BYTES;
  const listing = opts.listing ?? (await listIso(iso, tools, opts.signal));
  // a name twice would be extracted twice, the size check measuring only one of them
  const twice = duplicateEntry(listing);
  if (twice) throw new Error(`${path.basename(iso)} lists ${twice} more than once; an image like that is not read`);
  const byPath = new Map(listing.map((e) => [e.path, e]));
  const byLower = new Map(listing.map((e) => [e.path.toLowerCase(), e]));

  const wanted: IsoEntry[] = [];
  const seen = new Set<string>();
  for (const name of entries) {
    const safe = safeEntryPath(name);
    if (!safe) throw new Error(`Refusing to extract "${name}" from ${path.basename(iso)}: not a plain relative path`);
    const e = byPath.get(safe) ?? byLower.get(safe.toLowerCase());
    if (!e) continue;
    if (e.dir) throw new Error(`Refusing to extract the folder ${e.path} from ${path.basename(iso)}: only named files are extracted`);
    if (seen.has(e.path)) continue;
    seen.add(e.path);
    wanted.push(e);
  }
  if (wanted.length > MAX_EXTRACT_ENTRIES) throw new Error(`Refusing to extract ${wanted.length} files from ${path.basename(iso)}: more than ${MAX_EXTRACT_ENTRIES}`);
  const total = wanted.reduce((n, e) => n + e.size, 0);
  if (total > maxBytes) throw new Error(`Refusing to extract ${Math.round(total / 1024 / 1024)} MiB from ${path.basename(iso)}: metadata is never more than ${Math.round(maxBytes / 1024 / 1024)} MiB`);
  if (!wanted.length) return [];

  await fs.promises.mkdir(destDir, { recursive: true });
  const before = new Set((await walk(destDir)).map((e) => e.rel));
  const requested = new Set(wanted.map((e) => e.path));

  if (t.tool === '7z') {
    const type = await sevenZipTypeArg(iso, tools, opts.signal);
    for (let i = 0; i < wanted.length; i += NAMES_PER_RUN) {
      const names = wanted.slice(i, i + NAMES_PER_RUN).map((e) => e.path);
      // -spd: names are names, never wildcards; -y: no prompts (the folder is fresh, nothing is overwritten)
      const r = await runTool(t.path, ['x', '-y', '-spd', type, '-bso0', '-bsp0', `-o${destDir}`, '--', iso, ...names], { timeoutMs: EXTRACT_TIMEOUT_MS, signal: opts.signal });
      if (r.code !== 0 && r.code !== 1) {
        await checkExtracted(destDir, before, requested).catch(() => undefined);
        throw new Error(`${sevenZipName(tools)} could not extract from ${path.basename(iso)}: ${lastLine(r.stderr) || lastLine(r.stdout) || `exit code ${r.code}`}`);
      }
    }
  } else {
    for (const e of wanted) {
      if (/[*?[\]\\]/.test(e.path)) throw new Error(`Refusing to extract "${e.path}" with bsdtar: the name holds a pattern character`);
      // bsdtar writes to the pipe only; the file is created here, exclusively, so nothing is followed or replaced
      const data = e.size ? await readToolBytes(t.path, ['-xOf', iso, '--', e.path], { maxBytes: e.size, timeoutMs: EXTRACT_TIMEOUT_MS, signal: opts.signal }) : Buffer.alloc(0);
      const abs = path.join(destDir, e.path);
      await fs.promises.mkdir(path.dirname(abs), { recursive: true });
      await fs.promises.writeFile(abs, data, { flag: 'wx' });
    }
  }
  return checkExtracted(destDir, before, requested);
}

/**
 * Which files a Blu-ray scan needs from a listing, and which BACKUP copies stand in for missing main files
 * (`moves`: where each backup copy goes once extracted, so the folder reads like a disc folder). Pure.
 */
export function blurayMetadataPlan(listing: IsoEntry[]): { extract: string[]; moves: { from: string; to: string }[] } {
  const files = listing.filter((e) => !e.dir);
  const dirs = new Map(listing.filter((e) => e.dir).map((e) => [e.path.toLowerCase(), e.path]));
  const main = /^bdmv\/(index\.bdmv|movieobject\.bdmv|playlist\/[^/]+\.mpls|clipinf\/[^/]+\.clpi|meta\/dl\/[^/]+\.xml)$/;
  const backup = /^bdmv\/backup\/(index\.bdmv|movieobject\.bdmv|playlist\/[^/]+\.mpls|clipinf\/[^/]+\.clpi)$/;
  const mains = files.filter((e) => main.test(e.path.toLowerCase()));
  const have = new Set(mains.map((e) => e.path.toLowerCase()));
  const extract = mains.map((e) => e.path);
  const moves: { from: string; to: string }[] = [];
  for (const e of files) {
    const m = backup.exec(e.path.toLowerCase());
    if (!m || have.has(`bdmv/${m[1]}`)) continue;
    // the main copy's path, spelled like the folders the image does have
    const parts = e.path.split('/');
    const rest = parts.slice(2);
    const bdmv = dirs.get('bdmv') ?? parts[0];
    const sub = rest.length > 1 ? dirs.get(`bdmv/${rest[0].toLowerCase()}`)?.split('/')[1] ?? rest[0] : undefined;
    const to = [bdmv, ...(sub ? [sub] : []), rest[rest.length - 1]].join('/');
    extract.push(e.path);
    moves.push({ from: e.path, to });
    have.add(`bdmv/${m[1]}`);
  }
  return { extract, moves };
}

/**
 * The Blu-ray metadata a scan needs: BDMV/index.bdmv, BDMV/MovieObject.bdmv, BDMV/PLAYLIST/*.mpls,
 * BDMV/CLIPINF/*.clpi and BDMV/META/DL/*.xml (and their BACKUP copies only when the main ones are missing).
 * Returns `destDir`, which then holds BDMV/ like a disc folder does.
 */
export async function extractBlurayMetadata(iso: string, destDir: string, tools: NativeToolsInfo, signal?: AbortSignal): Promise<string> {
  const listing = await listIso(iso, tools, signal);
  const plan = blurayMetadataPlan(listing);
  if (!plan.extract.some((p) => /\.mpls$/i.test(p))) throw new Error(`${path.basename(iso)} has no playlists (BDMV/PLAYLIST/*.mpls) to read`);
  await extractIsoFiles(iso, plan.extract, destDir, tools, { signal, listing });
  const root = await fs.promises.realpath(destDir);
  for (const mv of plan.moves) {
    const from = path.join(root, mv.from);
    const to = path.join(root, mv.to);
    if (!inside(root, from) || !inside(root, to) || !fs.existsSync(from)) continue;
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rename(from, to);
  }
  if (plan.moves.length) {
    const backupDir = path.join(root, plan.moves[0].from.split('/').slice(0, 2).join('/'));
    if (inside(root, backupDir) && backupDir !== root) await fs.promises.rm(backupDir, { recursive: true, force: true });
  }
  return destDir;
}

// ---- volume descriptors, read in TypeScript ------------------------------------------------------------

/** One record of an ISO 9660 directory: name without its ";1" version, extent and size in bytes. */
export interface Iso9660Record {
  name: string;
  lba: number;
  size: number;
  dir: boolean;
}

/** The records of an ISO 9660 directory extent, without "." and "..". Records never cross a sector; a zero length pads the rest of one. */
export function parseIso9660Directory(buf: Buffer): Iso9660Record[] {
  const out: Iso9660Record[] = [];
  let off = 0;
  while (off < buf.length) {
    const len = buf[off];
    if (len === 0) {
      off = (Math.floor(off / SECTOR) + 1) * SECTOR;
      continue;
    }
    if (len < 34 || off + len > buf.length) break;
    const nameLen = buf[off + 32];
    if (33 + nameLen > len) break;
    const raw = buf.subarray(off + 33, off + 33 + nameLen);
    if (!(nameLen === 1 && raw[0] <= 1)) {
      const name = raw.toString('latin1').replace(/;\d*$/, '').replace(/\.$/, '');
      out.push({ name, lba: buf.readUInt32LE(off + 2), size: buf.readUInt32LE(off + 10), dir: (buf[off + 25] & 0x02) !== 0 });
    }
    off += len;
  }
  return out;
}

/** A UDF descriptor tag is valid: its checksum (byte 4 is the sum of bytes 0-3 and 5-15) and, when given, its location. */
export function udfTagOk(buf: Buffer, sector?: number): boolean {
  if (buf.length < 16) return false;
  let sum = 0;
  for (let i = 0; i < 16; i++) if (i !== 4) sum = (sum + buf[i]) & 0xff;
  if (sum !== buf[4]) return false;
  return sector === undefined || buf.readUInt32LE(12) === sector;
}

/** A UDF dstring (OSTA compressed Unicode, its used length in the last byte): 8 = one byte per character, 16 = UTF-16BE. */
export function decodeDstring(field: Buffer): string {
  if (field.length < 2) return '';
  let used = field[field.length - 1];
  if (!used || used > field.length - 1) {
    // a writer that left the length byte empty: whatever is there up to the padding
    used = field.length - 1;
    while (used > 1 && field[used - 1] === 0) used--;
  }
  const comp = field[0];
  const bytes = field.subarray(1, used);
  let s = '';
  if (comp === 8 || comp === 254) s = bytes.toString('latin1');
  else if (comp === 16 || comp === 255) for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes.readUInt16BE(i));
  return s.replace(/\u0000+$/, '').trim();
}

/** What the volume descriptors say: the labels, the UDF revision (0x0102, 0x0250) and the ISO 9660 root. */
export interface IsoDescriptors {
  udfLogicalVolume?: string;
  udfPrimaryVolume?: string;
  udfRevision?: number;
  isoVolume?: string;
  isoRoot?: { lba: number; size: number };
}

/** Read sectors of an image; short at the end of the file. */
async function readSectors(fh: fs.promises.FileHandle, lba: number, count: number): Promise<Buffer> {
  const buf = Buffer.alloc(count * SECTOR);
  const { bytesRead } = await fh.read(buf, 0, buf.length, lba * SECTOR);
  return buf.subarray(0, bytesRead);
}

/** The descriptors of an image file, read directly: ISO 9660 at sector 16 on, UDF from the anchor at 256 (or the end). */
export async function readIsoDescriptors(iso: string): Promise<IsoDescriptors> {
  const out: IsoDescriptors = {};
  const fh = await fs.promises.open(iso, 'r');
  try {
    const { size } = await fh.stat();
    const sectors = Math.floor(size / SECTOR);
    // ISO 9660: volume descriptors from sector 16 until the set terminator (type 255)
    for (let s = 16; s < Math.min(sectors, 64); s++) {
      const d = await readSectors(fh, s, 1);
      if (d.length < SECTOR || d.toString('latin1', 1, 6) !== 'CD001') break;
      if (d[0] === 255) break;
      if (d[0] === 1 && out.isoVolume === undefined) {
        out.isoVolume = d.toString('latin1', 40, 72).replace(/\u0000/g, '').trim();
        out.isoRoot = { lba: d.readUInt32LE(156 + 2), size: d.readUInt32LE(156 + 10) };
      }
    }
    // UDF: the anchor volume descriptor pointer at 256, else at the last sector or 256 before it
    for (const at of [256, sectors - 1, sectors - 257]) {
      if (at < 0 || at >= sectors) continue;
      const avdp = await readSectors(fh, at, 1);
      if (avdp.readUInt16LE(0) !== 2 || !udfTagOk(avdp, at)) continue;
      // main volume descriptor sequence, then the reserve copy
      for (const [lenAt, locAt] of [
        [16, 20],
        [24, 28],
      ]) {
        const len = avdp.readUInt32LE(lenAt);
        const loc = avdp.readUInt32LE(locAt);
        const n = Math.min(Math.ceil(len / SECTOR), 64);
        if (!n || loc + n > sectors) continue;
        const vds = await readSectors(fh, loc, n);
        for (let i = 0; i < n; i++) {
          const d = vds.subarray(i * SECTOR, (i + 1) * SECTOR);
          if (d.length < SECTOR || !udfTagOk(d, loc + i)) continue;
          const tag = d.readUInt16LE(0);
          if (tag === 8) break;
          if (tag === 1 && out.udfPrimaryVolume === undefined) out.udfPrimaryVolume = decodeDstring(d.subarray(24, 56));
          if (tag === 6 && out.udfLogicalVolume === undefined) {
            out.udfLogicalVolume = decodeDstring(d.subarray(84, 212));
            // domain identifier at 216: "*OSTA UDF Compliant", its suffix (at 240) starts with the UDF revision
            if (d.toString('latin1', 217, 236) === '*OSTA UDF Compliant') out.udfRevision = d.readUInt16LE(240);
          }
        }
        if (out.udfLogicalVolume !== undefined) break;
      }
      if (out.udfLogicalVolume !== undefined || out.udfPrimaryVolume !== undefined) break;
    }
    return out;
  } finally {
    await fh.close();
  }
}

/**
 * The records of an ISO 9660 directory, by its path from the root (["VIDEO_TS"]), read directly from the image;
 * null when the image has no ISO 9660 file system or no such directory. Names are matched without case.
 */
export async function readIso9660Directory(iso: string, dirPath: string[]): Promise<Iso9660Record[] | null> {
  const d = await readIsoDescriptors(iso).catch(() => null);
  if (!d?.isoRoot) return null;
  const fh = await fs.promises.open(iso, 'r');
  try {
    let at = d.isoRoot;
    for (let depth = 0; ; depth++) {
      // a directory of a disc is a few sectors; a huge "directory" is a damaged or hostile image
      const n = Math.min(Math.ceil(at.size / SECTOR), 64);
      const records = parseIso9660Directory(await readSectors(fh, at.lba, n));
      if (depth === dirPath.length) return records;
      const next = records.find((r) => r.dir && r.name.toLowerCase() === dirPath[depth].toLowerCase());
      if (!next) return null;
      at = next;
    }
  } finally {
    await fh.close();
  }
}

/** Blu-ray or DVD from a listing, by the same rule as a folder (source.ts folderDiscKind). Pure. */
export function discKindFromListing(entries: IsoEntry[]): 'bluray' | 'dvd' | null {
  const has = new Set(entries.map((e) => e.path.toLowerCase()));
  if (has.has('bdmv/playlist') || has.has('bdmv/index.bdmv')) return 'bluray';
  if (has.has('video_ts/video_ts.ifo') || has.has('video_ts/video_ts.bup')) return 'dvd';
  return null;
}

/**
 * Blu-ray or DVD from the descriptors alone. An ISO 9660 root that holds BDMV/ or VIDEO_TS/ says it outright;
 * failing that, a UDF 2.50 or later file system is taken for a Blu-ray - DVD-Video is UDF 1.02, every BD-ROM
 * is 2.50 (or 2.60), and a Blu-ray image often has no ISO 9660 bridge at all. That last rule is a judgement and
 * is used only when no tool could list the image, so the user is told what is missing to read it rather than
 * that it is not a disc.
 */
async function discKindFromDescriptors(iso: string, signal?: AbortSignal): Promise<'bluray' | 'dvd' | null> {
  // bounded like every read of the source; a cancel ends it, a share that stopped answering is "cannot tell"
  const read = <T>(p: Promise<T>) =>
    bounded(p, `Reading ${iso}`, signal).catch((err: unknown) => {
      if (signal?.aborted) throw err;
      return null;
    });
  const root = await read(readIso9660Directory(iso, []));
  if (root) {
    const dir = (name: string) => root.find((r) => r.dir && r.name.toLowerCase() === name);
    if (dir('bdmv')) return 'bluray';
    if (dir('video_ts')) {
      const vts = await read(readIso9660Directory(iso, ['VIDEO_TS']));
      if (vts?.some((r) => /^video_ts\.(ifo|bup)$/i.test(r.name))) return 'dvd';
    }
  }
  const d = await read(readIsoDescriptors(iso));
  if (d?.udfRevision !== undefined && d.udfRevision >= 0x0250) return 'bluray';
  return null;
}

/**
 * Blu-ray (a BDMV/ folder at the root), DVD (VIDEO_TS/), or null, from the listing; BDMV wins when both are
 * there. With no 7z or bsdtar, it falls back to the ISO 9660 root directory read in TypeScript (sector 16's
 * root directory record), which every DVD image has as its UDF bridge - so a DVD image is still recognised on a
 * machine whose only native tool is FFmpeg. Null, not a rejection, when neither way can tell. The same fallback
 * is used when the tool cannot read the image (7-Zip before 26 on a Blu-ray image).
 */
export async function isoDiscKind(iso: string, tools: NativeToolsInfo, signal?: AbortSignal): Promise<'bluray' | 'dvd' | null> {
  if (tools.iso.available && tools.iso.tool) {
    try {
      const kind = discKindFromListing(await listIso(iso, tools, signal));
      if (kind) return kind;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  return discKindFromDescriptors(iso, signal);
}

/**
 * The image's volume label, read directly from its volume descriptors in TypeScript (no tool): the UDF Logical
 * Volume Identifier, else the UDF Primary Volume Descriptor's, else ISO 9660's (sector 16, byte 40). Undefined
 * when there is none. This is what MakeMKV reports as the volume name, and RexDB fingerprints a disc with it.
 */
export async function readIsoVolumeLabel(iso: string): Promise<string | undefined> {
  const d = await readIsoDescriptors(iso).catch(() => null);
  if (!d) return undefined;
  return d.udfLogicalVolume || d.udfPrimaryVolume || d.isoVolume || undefined;
}

/**
 * The first `maxBytes` of one file inside the image (7z x -so / bsdtar -xOf, stopped once enough has arrived):
 * for sampling a stream file without unpacking it. Timeout: 60 seconds. 7-Zip writes nothing and exits 0 for a
 * name that is not in the image, so an empty buffer means "not read", not "an empty file".
 */
export async function readIsoFileHead(iso: string, entry: string, maxBytes: number, tools: NativeToolsInfo, signal?: AbortSignal): Promise<Buffer> {
  const t = tools.iso;
  if (!t.available || !t.tool) throw noTool(tools);
  const safe = safeEntryPath(entry);
  if (!safe) throw new Error(`Refusing to read "${entry}" from ${path.basename(iso)}: not a plain relative path`);
  if (t.tool === '7z') return readToolBytes(t.path, ['x', '-so', '-spd', await sevenZipTypeArg(iso, tools, signal), '--', iso, safe], { maxBytes, timeoutMs: HEAD_TIMEOUT_MS, signal });
  if (/[*?[\]\\]/.test(safe)) throw new Error(`Refusing to read "${safe}" with bsdtar: the name holds a pattern character`);
  // bsdtar cannot be told the format, so the image has to be one before it is handed over
  if (!(await looksLikeImage(iso, signal))) throw new Error(`${path.basename(iso)} is not a disc image: it has neither ISO 9660 nor UDF volume descriptors`);
  return readToolBytes(t.path, ['-xOf', iso, '--', safe], { maxBytes, timeoutMs: HEAD_TIMEOUT_MS, signal });
}
