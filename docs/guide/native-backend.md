# Native disc backend

!!! info "A feature of this fork"
    The native backend is part of the [hartmanfrost/rexarr](https://github.com/hartmanfrost/rexarr) fork of
    [Rexarr](https://github.com/MoonlightLaboratory/rexarr). Report problems with it on the fork, not upstream.

Rexarr normally reads and rips every disc with [MakeMKV](https://www.makemkv.com/). A Blu-ray or DVD that is
already decrypted, such as a full-disc download, a backup folder or an `.iso`, does not need it. The native backend
reads that kind of source with Rexarr's own reader and rips it with FFmpeg by stream copy, so the result is as
lossless as a MakeMKV rip. MakeMKV does not have to be installed, licensed or kept up to date for it.

It produces the same title list as MakeMKV, so everything after the scan works the same way: identifying the disc,
TheDiscDB and RexDB, choosing titles and tracks, encoding, delivering to Radarr and Sonarr.

## What it reads

| Source | What it is | Needs |
| --- | --- | --- |
| Blu-ray folder | a folder holding `BDMV/` (the `BDMV` folder itself works too) | FFmpeg with libbluray |
| Blu-ray image | an `.iso` / `.img` of a Blu-ray (UDF 2.50) | the above, plus 7-Zip 26 or later |
| DVD folder | a folder holding `VIDEO_TS/` (the `VIDEO_TS` folder itself works too) | FFmpeg 7 or later with libdvdnav and libdvdread |
| DVD image | an `.iso` / `.img` of a DVD | the same |

These are the sources a [virtual drive](disc-ripping.md#virtual-drives) can point at, and the ones Rexarr finds
in a finished [full-disc download](disc-ripping.md#full-disc-releases-from-search).

## What it does not do

- **It never decrypts.** A source that is still AACS-, BD+- or CSS-encrypted is refused, with a message that says
  so, rather than ripped into a file of noise. On *Auto* it goes to MakeMKV instead, when MakeMKV is installed.
  Many decrypted backups keep their `AACS` folder, so the folder alone does not decide it: the reader samples the
  streams themselves.
- **It does not read drives.** A disc in a drive is encrypted, so drives always go to MakeMKV.
- **It does not run on agents.** A disc on a [rip farm](rip-farm.md) agent is ripped with MakeMKV on that agent;
  the native backend works on the server, on folders and images the server can see.
- **It does not change the source.** See [The source stays as it is](#the-source-stays-as-it-is).

## Choosing the backend

**Settings → Disc ripping → Backend** (`disc.backend`):

| Setting | Drives and agents | Folders and images |
| --- | --- | --- |
| **Auto** (default) | MakeMKV | the native backend when it can read that kind of source here and the source is not encrypted; otherwise MakeMKV, if it is installed |
| **MakeMKV** | MakeMKV | MakeMKV, as in upstream Rexarr |
| **Native** | refused | the native backend only; an encrypted source is refused |

Two kinds of Blu-ray image are decrypted and readable, but FFmpeg's Blu-ray reader will not open them, so the
native backend treats them as sources it cannot read: an image that keeps an `AACS` folder, and an image without
a playlist of at least three minutes (see [Known limitations](#known-limitations)). *Auto* hands both to MakeMKV
when it is installed; *Native* refuses them at the scan, with the reason, so no disc is listed whose every rip would
fail. A folder keeps its `AACS` folder without harm, and a folder playlist that plays whole clips is read clip by clip,
so the three-minute rule does not apply to it either; only a folder playlist that plays part of a clip still goes
through FFmpeg's Blu-ray reader and needs a disc with a playlist of three minutes.

Sometimes the reader cannot sample a source well enough to be sure it is decrypted. When that source also carries
signs of encryption, such as an `AACS` folder, *Auto* uses MakeMKV if it is installed. Otherwise the source is read
natively, and the disc log says that it could not be checked: a rip that comes out as noise was encrypted after all.

A disc is ripped by the backend that scanned it, because the two number titles differently. Changing the setting
takes effect at the next scan, so press **Re-read disc** on the Discs page to switch a disc that is already listed.
The disc log says which backend read the disc and why. **System → Status** shows what the native backend can read
on this machine, and what is missing for the rest.

## Which titles are listed

### Blu-ray

Every playlist in `BDMV/PLAYLIST` that runs at least *Minimum title length* is a title, except:

- **Duplicates.** Playlists that play the same clips with the same in and out points are one title, listed under
  the lowest playlist number. A copy that differs only in its chapter marks is still a duplicate.
- **Loops.** A playlist that plays one short clip over and over, a common copy-protection trick, is dropped,
  however long it runs.
- **Playlists without video, or whose clips are missing** from `BDMV/STREAM`.

Each title is named by its playlist, `00800.mpls`, which is what MakeMKV reports as the source file and what
TheDiscDB records, so the native scan and a MakeMKV scan of the same disc refer to titles the same way.

### DVD

Every title in the disc's title table that runs at least *Minimum title length*, in the disc's own order. A title
keeps the disc's own number (*Title 6*), whatever was filtered out before it.

### Title numbers

The numbers in the title list (0, 1, 2, …) only say where a title is in the list. The rip asks for a Blu-ray title by
its playlist and for a DVD title by the disc's own title number, so a title cannot change between the scan and the
rip, even when *Minimum title length* changed in between.

## What ends up in the file

One title becomes one MKV:

- **Video** is copied as it is: MPEG-2, H.264, HEVC or VC-1.
- **Every audio track** is kept, with its language: AC-3, E-AC-3, DTS, DTS-HD and TrueHD are copied, and so is
  a DVD's MPEG audio (written as MPEG layer II, `A_MPEG/L2`, which is what DVDs carry; FFmpeg's DVD reader calls
  it layer I).
  **LPCM is converted to FLAC**, which is lossless too (24-bit stays 24-bit). Matroska cannot carry LPCM the way
  Blu-ray and DVD store it.
- **Every subtitle track** is kept, with its language: PGS on Blu-ray, VobSub with its colour palette on DVD.
- **Chapters** come from the playlist's chapter marks (Blu-ray) or the title's chapters (DVD).

How a Blu-ray is read depends on the source. A folder whose playlist plays whole clips is read clip by clip, each
clip placed where the playlist puts it, which is exact even for seamless branching. An image, or a playlist that
plays only part of a clip, goes through FFmpeg's Blu-ray reader (libbluray). The disc log says which.

The languages come from the disc's own tables (the playlist on a Blu-ray, the IFO on a DVD). FFmpeg's stream reader
does not know them, so without this every track would be *undetermined*.

A DVD title that is a still-picture gallery (no sound and almost no video data) is left out of the title list:
FFmpeg's DVD reader cannot rip it. The disc log names it.

Left out, and listed in the disc log when a disc has them: picture-in-picture video and secondary audio (Blu-ray
commentary overlays), the menus (interactive graphics), and Blu-ray text subtitles. *Best audio per language* and the
track choices on the Discs page then work on what is in the file, as they do for a MakeMKV rip.

## DVD titles in TheDiscDB

TheDiscDB names a DVD title by the disc's own title number (`01`, `06`). MakeMKV reports that number as well, but
upstream Rexarr only read MakeMKV's running number, so a DVD looked up in TheDiscDB never matched. Both backends
now record the disc's own number, and DVDs are matched by it; Blu-rays are still matched by playlist.

Every disc of a DVD season numbers its titles `01`, `02`, ... again, so a title number alone does not say which
disc of the set is in the drive. Every disc TheDiscDB has for the series is compared, and when two of them match
and say different things, neither is used. A disc whose name says it is another disc of the set than the one in
the drive (its label or batch says disc 2, TheDiscDB's is `disc01`) is not compared at all. And when the episodes
all run about as long as each other, a match on title numbers and running times would fit a sibling disc just as
well; it is then used only when the disc numbers agree, and otherwise only mentioned in the disc log.

When the titles cannot be matched by name, for example a rip read before titles carried their number, they are
lined up by their order and length instead, with the same rule as the disc match: four fifths of the titles both
ways, within five seconds each. Such a match is used only when the disc numbers agree, and never against a disc
whose playlists or title numbers are all different from this one's. Anything less is not applied, and RexDB or
the ordered guess is used as before.

RexDB is unchanged: its fingerprints and keys are what they always were.

## The source stays as it is

The native backend only reads the source. It never writes into it, renames anything in it or deletes anything
from it, so a folder or image can keep seeding while it is ripped. To be sure of that, mount the downloads
read-only:

```bash
docker run ... -v /path/to/downloads:/downloads:ro ...
```

Working files go to the rip's own work folder or the system's temporary folder, and are removed afterwards. The rip
is written as `<name>.partial` and renamed only once FFmpeg has finished without an error and the file runs as long as
the title (within a few seconds), so a cancelled, failed or cut-short rip leaves no file that looks finished. A rip
that makes no progress for as long as **Settings → Encoding → Stop stalled encodes after** is stopped; when that is 0
(never), a rip still stops after 10 minutes without progress.

## Requirements

| Tool | For | Check |
| --- | --- | --- |
| FFmpeg built with libbluray | Blu-ray folders and images | `ffmpeg -hide_banner -protocols` lists `bluray` |
| FFmpeg 7.0 or later built with libdvdnav and libdvdread | DVD folders and images | `ffmpeg -hide_banner -demuxers` lists `dvdvideo` |
| FFmpeg's FLAC encoder | LPCM tracks only | `ffmpeg -hide_banner -encoders` lists `flac` |
| ffprobe or lsdvd | reading DVD titles | |
| 7-Zip 26.00 or later (`7zz`) | Blu-ray images: the playlists are read out of the image without mounting it | `7zz` prints its version |

FFmpeg and ffprobe are the ones set under **Settings → Encoding → FFmpeg**. What is missing is listed under
**System → Status**, in words, for example *FFmpeg was built without libbluray*.

!!! warning "Older 7-Zip cannot open Blu-ray images"
    A Blu-ray image stores its video streams as UDF real-time files, which 7-Zip only reads from version 26.00.
    Debian 13's `7zip` package (25.01) and Alpine's before 3.24 (24.x) refuse the image, and bsdtar (libarchive) has
    no UDF reader and lists it as empty. Alpine 3.24's `7zip` (26.01) reads it. DVD images carry an ISO 9660 copy of their file list, which every one of them reads.
    Install 7-Zip from [7-zip.org](https://www.7-zip.org/download.html) or its
    [GitHub releases](https://github.com/ip7z/7zip/releases) if your system's is older.

### Docker

The main image (`Dockerfile`, Alpine) has what the native backend needs: its FFmpeg 8.1 has both disc readers and
FLAC, and this fork adds Alpine's 7-Zip (26.01) to it for Blu-ray images. Without MakeMKV it rips decrypted folders
and images only, so *Auto* is the right setting there.

`docker/Dockerfile.native` builds Rexarr on Debian with everything above and without MakeMKV. Nothing in it is
proprietary, so the image can be built in CI and published:

```bash
docker build -f docker/Dockerfile.native -t rexarr:native .
docker run -d --name rexarr -p 3939:3939 -e PUID=1000 -e PGID=1000 \
  -v ./config:/config -v /path/to/media:/data/media -v /path/to/downloads:/downloads:ro \
  rexarr:native
```

It runs on amd64 and arm64. Its FFmpeg is Debian's, with x264, x265, SVT-AV1, libaom, NVENC and VAAPI for the
encodes, and QuickSync on amd64. The VAAPI drivers for AMD (Mesa) are in both builds, and Intel's in the amd64
build.

What this image does not have:

- **MakeMKV**: no drives and no encrypted sources. For those, use
  [Rexarr with MakeMKV](makemkv-in-docker.md#1-build-rexarr-with-makemkv-in-it). That image's FFmpeg (Debian 12,
  5.1) has libbluray but no `dvdvideo` demuxer, and it has no 7-Zip, so there the native backend reads Blu-ray
  folders only, and *Auto* hands everything else to MakeMKV.
- **fre:ac**, which Debian does not package: no music profiles, cue splitting or audio CDs. The main image has it.

## Known limitations

- **Not tested yet** on UHD Blu-ray (HEVC), 3D, multi-angle titles, or discs with TrueHD, DTS-HD MA or E-AC-3
  tracks. The test discs cover H.264, MPEG-2, AC-3, DTS, LPCM, MPEG audio, PGS and VobSub.
- **FFmpeg 7.1 opens a Blu-ray only when one of its playlists runs at least 180 seconds**, a limit built into its
  Blu-ray reader. That matters for images, which are always read through it: an image that holds nothing longer, a
  disc of extras for example, is refused at the scan (on *Auto* it goes to MakeMKV). Extract it to a folder, which is
  read clip by clip, or use MakeMKV. A folder playlist that plays only part of a clip is read through it too, and
  fails the same way on such a disc; the rip then says why.
- **A Blu-ray image that still holds an `AACS` folder** is refused by FFmpeg's Blu-ray reader as encrypted, even when
  its streams are decrypted, so the native backend does not take it (on *Auto* it goes to MakeMKV). A folder that
  keeps its `AACS` folder is fine: the rip reads around it.
- **Seamless branching from an image.** Some Blu-rays build their main playlist from clips whose timestamps jump
  between them. From a folder that is exact; from an image FFmpeg corrects the jumps itself, and the result can run
  a fraction of a second shorter than the playlist (27.03 s came out as 26.91 s on the test disc).
- **RexDB fingerprints can differ** between a native scan and a MakeMKV scan of the same disc: a folder has no volume
  label (the rip's label is used instead), and the two backends can list slightly different titles. RexDB then offers
  the entry rather than applying it. TheDiscDB is not affected: it matches title by title.
