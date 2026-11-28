#!/usr/bin/env bash
# Authors synthetic, license-free DVD and Blu-ray test discs for the native (no MakeMKV) disc backend, from
# FFmpeg lavfi sources with the disc, title and running time burned into the picture and a different sine tone
# per audio language, so a rip can be told apart by eye, by ear and by a test.
#
# Runs inside the dev image, which has every authoring tool it needs (tsMuxer, dvdauthor, spumux, ...):
#
#   docker build -t rexarr-dev:local - < docker/Dockerfile.dev-native
#   docker run --rm -v "$PWD":/work -w /work rexarr-dev:local scripts/make-test-discs.sh [--force] [outdir]
#   docker run --rm -v "$PWD":/work -w /work rexarr-dev:local scripts/make-test-discs.sh --verify [outdir]
#
# Output (default test-media/discs, about 410 MB, authored in under a minute):
#   dvd-movie/VIDEO_TS     NTSC, 3 titlesets, 4 titles: 95 s main feature (5 chapters, AC-3 5.1 en + AC-3 2.0
#                          ru, subpictures en + ru), 12 s trailer, 40 s with LPCM, 61 s with MPEG-1 layer II
#   dvd-series/VIDEO_TS    PAL, an 8 s extra as title 1, then 4 episodes of 60, 61, 60 and 62 s (titles 2-5)
#   bd-movie/BDMV          1080p23.976 H.264: 00800 main feature (190 s, AC-3 5.1 en, DTS 5.1 ru, LPCM 24-bit ja,
#                          PGS en + ru, a chapter every 20 s), 00801 extra (30 s), 00802 byte copy of 00800,
#                          00803 same play item as 00800 with one mark (a duplicate that is not a byte copy),
#                          00810 one source split into 3 clips (seamless, continuous timestamps), 00811 seamless
#                          branching (clips 10 + 13 + 12, timestamps restart twice), 00820 a 5 s clip played 40
#                          times (the obfuscation loop, longer than the main feature)
#   dvd-movie.iso, dvd-series.iso   ISO 9660 + UDF 1.02 bridge, as pressed DVDs
#   bd-movie.iso           UDF 2.50 with a metadata partition and the m2ts as real-time files, as pressed BDs
#   bd-aacs-clear/         bd-movie's clear streams (BDMV symlinked) plus an AACS/ directory, like a decrypted
#                          backup that kept it
#   bd-short/              only bd-movie's 30 s extra (no playlist reaches FFmpeg's 180 s minimum)
#   bd-scrambled/          a 10 s BD scrambled the way AACS lays it out, with an AACS/ directory
#   dvd-css-scrambled/     a 10 s DVD whose VOB sectors are scrambled the way CSS lays them out
# None of the "scrambled" fixtures is encrypted: the payload is only XOR-ed so that it is no longer valid,
# which is what a reader without keys sees on a protected disc.
#
# --verify writes what independent tools report about every disc (lsdvd, ffprobe -f dvdvideo, bd_list_titles,
# bd_info, mkvmerge -J, mediainfo, ffprobe bluray:, 7z / 7zz / bsdtar on the images) plus a set of test rips
# to <outdir>/_probe/, and a summary of it to <outdir>/_probe/summary.md.
set -euo pipefail

force=0
verify=0
out=""
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    --verify) verify=1 ;;
    -h | --help)
      sed -n '2,34p' "$0"
      exit 0
      ;;
    *) out="$arg" ;;
  esac
done
out="$(realpath -m "${out:-test-media/discs}")"
mkdir -p "$out"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/rexarr-discs-XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

font=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf
log() { printf '\033[36m>\033[0m %s\n' "$*"; }
need() { command -v "$1" > /dev/null || { echo "missing tool: $1 (run this inside rexarr-dev:local)" >&2; exit 1; }; }
for t in ffmpeg ffprobe dvdauthor spumux genisoimage tsMuxer udf250pack lsdvd mkvmerge bd_list_titles node; do need "$t"; done
ff() { ffmpeg -hide_banner -nostdin -loglevel error -y "$@"; }

# Exists and not forced: keep what is there (the discs take a minute or two to author).
fresh() {
  if [ -e "$out/$1" ] && [ "$force" = 0 ]; then
    log "exists   $1"
    return 1
  fi
  rm -rf "${out:?}/$1"
  return 0
}

# The picture: test pattern, a label in the centre and the running time under it.
vf_label() { # <label> <font size>
  local size="$2"
  printf "drawtext=fontfile=%s:text='%s':fontsize=%d:fontcolor=white:x=(w-text_w)/2:y=h/2-text_h-8:box=1:boxcolor=black@0.6:boxborderw=6," "$font" "$1" "$size"
  printf "drawtext=fontfile=%s:text='%%{pts\\:hms}':fontsize=%d:fontcolor=yellow:x=(w-text_w)/2:y=h/2+8:box=1:boxcolor=black@0.6:boxborderw=6" "$font" "$size"
}

# One cue every 5 s, shown for 3 s: "<text> <n>".
make_srt() { # <file> <seconds> <text>
  local file="$1" secs="$2" text="$3" n=1 s
  : > "$file"
  for ((s = 1; s + 3 <= secs; s += 5)); do
    printf '%d\n00:%02d:%02d,000 --> 00:%02d:%02d,000\n%s %d\n\n' "$n" $((s / 60)) $((s % 60)) $(((s + 3) / 60)) $(((s + 3) % 60)) "$text" "$n" >> "$file"
    n=$((n + 1))
  done
}

# Audio sources. Every language has its own tone so a test can tell the tracks apart after a rip:
# en 440 Hz, ru 660 Hz, fr 550 Hz, ja 880 Hz, de 330 Hz. 5.1 tracks carry a different tone per channel.
tone() { # <Hz> <seconds>
  printf 'sine=frequency=%s:sample_rate=48000:duration=%s' "$1" "$2"
}
tone51() { # <base Hz> <seconds>
  local b="$1"
  printf "aevalsrc=exprs=0.5*sin(%d*2*PI*t)|0.5*sin(%d*2*PI*t)|0.5*sin(%d*2*PI*t)|0.5*sin(60*2*PI*t)|0.5*sin(%d*2*PI*t)|0.5*sin(%d*2*PI*t):channel_layout=5.1:sample_rate=48000:duration=%s" \
    "$b" $((b + 40)) $((b + 80)) $((b + 120)) $((b + 160)) "$2"
}

# Burns one subtitle stream per SRT into a DVD program stream with spumux (stream numbers in order).
dvd_add_subs() { # <in.mpg> <out.mpg> <std> <width> <height> <fps> <srt>...
  local in="$1" dest="$2" std="$3" w="$4" h="$5" fps="$6" i=0 cur next
  shift 6
  cur="$in"
  for srt in "$@"; do
    next="$tmp/spu-$i-$(basename "$dest")"
    cat > "$tmp/spu.xml" << EOF
<subpictures format="$std">
  <stream>
    <textsub filename="$srt" characterset="UTF-8" fontsize="24.0" font="DejaVuSans.ttf" horizontal-alignment="center"
             vertical-alignment="bottom" left-margin="40" right-margin="40" top-margin="20" bottom-margin="40"
             subtitle-fps="$fps" movie-fps="$fps" movie-width="$w" movie-height="$h" force="no"/>
  </stream>
</subpictures>
EOF
    VIDEO_FORMAT="$std" spumux -m dvd -s "$i" "$tmp/spu.xml" < "$cur" > "$next" 2> "$tmp/spumux.log" ||
      { cat "$tmp/spumux.log" >&2; exit 1; }
    cur="$next"
    i=$((i + 1))
  done
  mv "$cur" "$dest"
}

# MPEG-2 program stream for one DVD title. Audio: "<codec>:<lang>:<channels>[:<kbps>]" with codec ac3, mp2
# or lpcm. Key frames are forced at the chapter points so the chapters land on the exact second.
dvd_title() { # <out.mpg> <ntsc|pal> <aspect> <seconds> <label> <chapters, comma separated s> <audio>...
  local dest="$1" std="$2" aspect="$3" secs="$4" label="$5" chapters="$6" size rate target i=1 freq
  shift 6
  if [ "$std" = ntsc ]; then size=720x480 rate=30000/1001 target=ntsc-dvd; else size=720x576 rate=25 target=pal-dvd; fi
  local -a inputs=(-f lavfi -i "testsrc2=size=$size:rate=$rate:duration=$secs") maps=(-map 0:v) codecs=()
  local a=0
  for spec in "$@"; do
    IFS=: read -r codec lang ch kbps <<< "$spec"
    case "$lang" in en) freq=440 ;; ru) freq=660 ;; fr) freq=550 ;; ja) freq=880 ;; de) freq=330 ;; *) freq=1000 ;; esac
    if [ "$ch" = 6 ]; then inputs+=(-f lavfi -i "$(tone51 "$freq" "$secs")"); else inputs+=(-f lavfi -i "$(tone "$freq" "$secs")"); fi
    maps+=(-map "$i:a")
    case "$codec" in
      ac3) codecs+=("-c:a:$a" ac3 "-b:a:$a" "${kbps:-192}k" "-ac:a:$a" "$ch") ;;
      mp2) codecs+=("-c:a:$a" mp2 "-b:a:$a" "${kbps:-192}k" "-ac:a:$a" "$ch") ;;
      lpcm) codecs+=("-c:a:$a" pcm_dvd "-ac:a:$a" "$ch") ;;
    esac
    i=$((i + 1))
    a=$((a + 1))
  done
  ff "${inputs[@]}" "${maps[@]}" -vf "$(vf_label "$label" 30)" -target "$target" -aspect "$aspect" \
    -b:v 800k -maxrate 4000k -bufsize 1835k -force_key_frames "$chapters" "${codecs[@]}" -f dvd "$dest"
}

# dvdauthor's chapter list: seconds -> m:ss
dvd_chapters() { # <comma separated seconds>
  local IFS=, parts=() s
  for s in $1; do parts+=("$((s / 60)):$(printf '%02d' $((s % 60)))"); done
  echo "${parts[*]}"
}

make_dvd_movie() {
  fresh dvd-movie || return 0
  log "authoring dvd-movie (NTSC, 4 titles in 3 titlesets)"
  local d="$tmp/dvd-movie"
  mkdir -p "$d"
  make_srt "$d/t01.en.srt" 95 "English subtitle"
  make_srt "$d/t01.ru.srt" 95 "Русские субтитры"
  make_srt "$d/t04.de.srt" 61 "Deutsche Untertitel"
  # titleset 1: main feature + trailer, AC-3 5.1 en + AC-3 2.0 ru, subpictures en + ru
  dvd_title "$d/t01.raw.mpg" ntsc 16:9 95 "DVD-MOVIE  TITLE 01  MAIN FEATURE" 0,19,38,57,76 ac3:en:6:448 ac3:ru:2:192
  dvd_add_subs "$d/t01.raw.mpg" "$d/t01.mpg" NTSC 720 480 29.97 "$d/t01.en.srt" "$d/t01.ru.srt"
  dvd_title "$d/t02.mpg" ntsc 16:9 12 "DVD-MOVIE  TITLE 02  TRAILER" 0 ac3:en:6:448 ac3:ru:2:192
  # titleset 2: LPCM (audio attributes are per titleset, so LPCM needs its own)
  dvd_title "$d/t03.mpg" ntsc 4:3 40 "DVD-MOVIE  TITLE 03  LPCM" 0,20 lpcm:en:2
  # titleset 3: MPEG-1 layer II audio, a German subpicture
  dvd_title "$d/t04.raw.mpg" ntsc 16:9 61 "DVD-MOVIE  TITLE 04  MP2" 0,30 mp2:fr:2:224
  dvd_add_subs "$d/t04.raw.mpg" "$d/t04.mpg" NTSC 720 480 29.97 "$d/t04.de.srt"
  cat > "$d/dvd.xml" << EOF
<dvdauthor dest="$out/dvd-movie" jumppad="0">
  <vmgm><fpc>jump title 1;</fpc></vmgm>
  <titleset>
    <titles>
      <video format="ntsc" aspect="16:9" widescreen="nopanscan"/>
      <audio format="ac3" channels="6" lang="en"/>
      <audio format="ac3" channels="2" lang="ru"/>
      <subpicture lang="en"/>
      <subpicture lang="ru"/>
      <pgc><vob file="$d/t01.mpg" chapters="$(dvd_chapters 0,19,38,57,76)"/></pgc>
      <pgc><vob file="$d/t02.mpg"/></pgc>
    </titles>
  </titleset>
  <titleset>
    <titles>
      <video format="ntsc" aspect="4:3"/>
      <audio format="pcm" channels="2" lang="en"/>
      <pgc><vob file="$d/t03.mpg" chapters="$(dvd_chapters 0,20)"/></pgc>
    </titles>
  </titleset>
  <titleset>
    <titles>
      <video format="ntsc" aspect="16:9" widescreen="nopanscan"/>
      <audio format="mp2" channels="2" lang="fr"/>
      <subpicture lang="de"/>
      <pgc><vob file="$d/t04.mpg" chapters="$(dvd_chapters 0,30)"/></pgc>
    </titles>
  </titleset>
</dvdauthor>
EOF
  VIDEO_FORMAT=NTSC dvdauthor -x "$d/dvd.xml" > "$d/dvdauthor.log" 2>&1 || { cat "$d/dvdauthor.log" >&2; exit 1; }
  log "created  dvd-movie/VIDEO_TS"
}

make_dvd_series() {
  fresh dvd-series || return 0
  log "authoring dvd-series (PAL, extra + 4 episodes)"
  local d="$tmp/dvd-series" e secs pgcs=""
  mkdir -p "$d"
  dvd_title "$d/t01.mpg" pal 16:9 8 "DVD-SERIES  TITLE 01  EXTRA NCOP" 0 ac3:ja:2:192 ac3:en:2:192
  pgcs+="      <pgc><vob file=\"$d/t01.mpg\"/></pgc>"$'\n'
  e=1
  for secs in 60 61 60 62; do
    make_srt "$d/e$e.en.srt" "$secs" "Episode $e subtitle"
    dvd_title "$d/e$e.raw.mpg" pal 16:9 "$secs" "DVD-SERIES  TITLE 0$((e + 1))  EPISODE $e" 0,20,40 ac3:ja:2:192 ac3:en:2:192
    dvd_add_subs "$d/e$e.raw.mpg" "$d/e$e.mpg" PAL 720 576 25 "$d/e$e.en.srt"
    pgcs+="      <pgc><vob file=\"$d/e$e.mpg\" chapters=\"$(dvd_chapters 0,20,40)\"/></pgc>"$'\n'
    e=$((e + 1))
  done
  cat > "$d/dvd.xml" << EOF
<dvdauthor dest="$out/dvd-series" jumppad="0">
  <vmgm><fpc>jump title 1;</fpc></vmgm>
  <titleset>
    <titles>
      <video format="pal" aspect="16:9" widescreen="nopanscan"/>
      <audio format="ac3" channels="2" lang="ja"/>
      <audio format="ac3" channels="2" lang="en"/>
      <subpicture lang="en"/>
$pgcs    </titles>
  </titleset>
</dvdauthor>
EOF
  VIDEO_FORMAT=PAL dvdauthor -x "$d/dvd.xml" > "$d/dvdauthor.log" 2>&1 || { cat "$d/dvdauthor.log" >&2; exit 1; }
  log "created  dvd-series/VIDEO_TS"
}

# ---------- Blu-ray ----------

# H.264 1080p23.976 elementary stream, BD compatible, key frames at the chapter points.
bd_video() { # <out.264> <seconds> <label> <key frames, comma separated s>
  ff -f lavfi -i "testsrc2=size=1920x1080:rate=24000/1001:duration=$2" -vf "$(vf_label "$3" 64)" \
    -c:v libx264 -preset veryfast -profile:v high -level 4.1 -pix_fmt yuv420p -b:v 900k -maxrate 8000k -bufsize 8000k \
    -x264-params "bluray-compat=1:keyint=24:min-keyint=1:open-gop=0:nal-hrd=vbr" -force_key_frames "$4" \
    -bsf:v h264_mp4toannexb -f h264 "$1"
}
bd_ac3() { # <out.ac3> <seconds> <Hz> <channels> <kbps>
  local src
  if [ "$4" = 6 ]; then src="$(tone51 "$3" "$2")"; else src="$(tone "$3" "$2")"; fi
  ff -f lavfi -i "$src" -ac "$4" -c:a ac3 -b:a "$5k" "$1"
}
# The FFmpeg DTS encoder is experimental (-strict -2); it writes a DTS core stream tsMuxer accepts.
bd_dts() { ff -f lavfi -i "$(tone51 "$3" "$2")" -c:a dca -strict -2 -b:a 768k "$1"; }
bd_lpcm() { ff -f lavfi -i "$(tone "$3" "$2")" -ac 2 -c:a pcm_s24le "$1"; }

# tsMuxer --custom-chapters wants hh:mm:ss.zzz
ts_chapters() { # <comma separated seconds>
  local IFS=, parts=() s
  for s in $1; do parts+=("$(printf '%02d:%02d:%02d.000' $((s / 3600)) $((s / 60 % 60)) $((s % 60)))"); done
  local IFS=';'
  echo "${parts[*]}"
}

pgs_line() { # <srt> <lang>
  printf 'S_TEXT/UTF8, "%s", font-name="DejaVu Sans", font-size=56, font-color=0xffffffff, bottom-offset=48, font-border=4, text-align=center, video-width=1920, video-height=1080, fps=23.976, lang=%s\n' "$1" "$2"
}

# One tsMuxer pass: <meta body> -> <dir>/BDMV with playlist <mpls> and clip <m2ts> (both numbers)
tsmux() { # <dir> <mpls> <m2ts> <MUXOPT extra> <meta lines>
  local dir="$1" mpls="$2" m2ts="$3" extra="$4" body="$5"
  printf 'MUXOPT --no-pcr-on-video-pid --new-audio-pes --blu-ray --vbr --mplsOffset=%s --m2tsOffset=%s --label="BD_MOVIE" %s\n%s' \
    "$mpls" "$m2ts" "$extra" "$body" > "$dir.meta"
  tsMuxer "$dir.meta" "$dir" > "$dir.log" 2>&1 || { cat "$dir.log" >&2; exit 1; }
  if grep -qiE 'error|can.t|not found' "$dir.log"; then
    echo "tsMuxer reported a problem for $dir:" >&2
    grep -iE 'error|can.t|not found' "$dir.log" >&2
    exit 1
  fi
}

# Hand assembly of a playlist from play items of other playlists (tsMuxer writes one playlist per pass).
# Spec: <src.mpls>#<play item index>@<connection_condition>. The header and AppInfoPlayList come from the
# first source; every play item gets one entry mark (a chapter) at its IN_time on the video PID 0x1011.
write_mpls_tool() {
  cat > "$tmp/mpls.mjs" << 'EOF'
import fs from 'node:fs';
const [, , outFile, ...specs] = process.argv;
const playItems = (b) => {
  const start = b.readUInt32BE(8);
  const count = b.readUInt16BE(start + 6);
  if (b.readUInt16BE(start + 8) !== 0) throw new Error('sub paths are not supported');
  const items = [];
  for (let i = 0, p = start + 10; i < count; i++) {
    const len = b.readUInt16BE(p);
    items.push(Buffer.from(b.subarray(p, p + 2 + len)));
    p += 2 + len;
  }
  return items;
};
let header = null;
const items = specs.map((spec) => {
  const m = /^(.+)#(\d+)@(\d+)$/.exec(spec);
  if (!m) throw new Error(`bad spec ${spec}`);
  const b = fs.readFileSync(m[1]);
  if (b.readUInt32BE(16) !== 0) throw new Error('extension data is not supported');
  header ??= Buffer.from(b.subarray(0, b.readUInt32BE(8)));
  const item = playItems(b)[Number(m[2])];
  // reserved(11) is_multi_angle(1) connection_condition(4), after length(2) + clip name(5) + codec id(4)
  item.writeUInt16BE((item.readUInt16BE(11) & 0xfff0) | Number(m[3]), 11);
  return item;
});
const list = Buffer.concat(items);
const pl = Buffer.alloc(10);
pl.writeUInt32BE(6 + list.length, 0);
pl.writeUInt16BE(items.length, 6);
const marks = Buffer.alloc(6 + 14 * items.length);
marks.writeUInt32BE(2 + 14 * items.length, 0);
marks.writeUInt16BE(items.length, 4);
items.forEach((item, i) => {
  const o = 6 + 14 * i;
  marks.writeUInt8(1, o + 1);                  // entry mark
  marks.writeUInt16BE(i, o + 2);               // ref_to_PlayItem_id
  marks.writeUInt32BE(item.readUInt32BE(14), o + 4); // IN_time
  marks.writeUInt16BE(0x1011, o + 8);
});
header.writeUInt32BE(header.length + pl.length + list.length, 12);
header.writeUInt32BE(0, 16);
fs.writeFileSync(outFile, Buffer.concat([header, pl, list, marks]));
EOF
}

# Audio of the 00810 / 00811 clips: the clips of one playlist must carry the same streams
seam_audio() { printf 'A_AC3, "%s.en.ac3", lang=eng\nA_AC3, "%s.ja.ac3", lang=jpn\n' "$1" "$1"; }

# Copies one pass's playlists, clip infos and streams into the disc (and its BACKUP folder).
bd_merge() { # <pass dir> <disc dir>
  local src="$1/BDMV" dst="$2/BDMV"
  cp "$src"/PLAYLIST/*.mpls "$dst/PLAYLIST/"
  cp "$src"/PLAYLIST/*.mpls "$dst/BACKUP/PLAYLIST/"
  cp "$src"/CLIPINF/*.clpi "$dst/CLIPINF/"
  cp "$src"/CLIPINF/*.clpi "$dst/BACKUP/CLIPINF/"
  cp "$src"/STREAM/*.m2ts "$dst/STREAM/"
}

make_bd_movie() {
  fresh bd-movie || return 0
  log "authoring bd-movie (1080p24, playlists 00800 00801 00802 00803 00810 00811 00820)"
  local d="$tmp/bd" disc="$out/bd-movie"
  mkdir -p "$d"
  write_mpls_tool

  # 00800 / 00000.m2ts: main feature, 190 s. FFmpeg's bluray protocol refuses a disc that has no playlist of
  # at least 180 s (hard coded), so the main feature has to be longer than that for the rip tests to work.
  local main=190 main_ch=0,20,40,60,80,100,120,140,160,180
  bd_video "$d/main.264" "$main" "BD-MOVIE  00800  MAIN FEATURE" "$main_ch"
  bd_ac3 "$d/main.en.ac3" "$main" 440 6 448
  bd_dts "$d/main.ru.dts" "$main" 660
  bd_lpcm "$d/main.ja.wav" "$main" 880
  make_srt "$d/main.en.srt" "$main" "English subtitle"
  make_srt "$d/main.ru.srt" "$main" "Русские субтитры"
  tsmux "$d/p800" 800 0 "--custom-chapters=$(ts_chapters "$main_ch")" "V_MPEG4/ISO/AVC, \"$d/main.264\", fps=23.976, insertSEI, contSPS
A_AC3, \"$d/main.en.ac3\", lang=eng
A_DTS, \"$d/main.ru.dts\", lang=rus
A_LPCM, \"$d/main.ja.wav\", lang=jpn
$(pgs_line "$d/main.en.srt" eng)
$(pgs_line "$d/main.ru.srt" rus)
"
  mkdir -p "$disc"
  cp -r "$d/p800/BDMV" "$disc/"
  mkdir -p "$disc/CERTIFICATE/BACKUP"

  # 00801 / 00001.m2ts: a 30 s extra, video + English AC-3 2.0
  bd_video "$d/extra.264" 30 "BD-MOVIE  00801  EXTRA" 0
  bd_ac3 "$d/extra.en.ac3" 30 440 2 192
  tsmux "$d/p801" 801 1 "" "V_MPEG4/ISO/AVC, \"$d/extra.264\", fps=23.976, insertSEI, contSPS
A_AC3, \"$d/extra.en.ac3\", lang=eng
"
  bd_merge "$d/p801" "$disc"

  # 00802: byte copy of 00800. 00803: the same play item with a single mark, so a different file with the same
  # play item sequence. Both must collapse into 00800.
  cp "$disc/BDMV/PLAYLIST/00800.mpls" "$disc/BDMV/PLAYLIST/00802.mpls"
  cp "$disc/BDMV/PLAYLIST/00800.mpls" "$disc/BDMV/BACKUP/PLAYLIST/00802.mpls"
  node "$tmp/mpls.mjs" "$disc/BDMV/PLAYLIST/00803.mpls" "$disc/BDMV/PLAYLIST/00800.mpls#0@1"
  cp "$disc/BDMV/PLAYLIST/00803.mpls" "$disc/BDMV/BACKUP/PLAYLIST/"

  # 00810 / 00010-00012.m2ts: one 30 s source split by tsMuxer into three clips (connection_condition 6,
  # timestamps continuous across the clips). Streams: English AC-3 2.0, Japanese AC-3 2.0, English PGS.
  local part="%{eif\\:floor(t/10)+1\\:d}"
  bd_video "$d/seam.264" 30 "BD-MOVIE  00810  SEAMLESS PART $part" 0,10,20
  bd_ac3 "$d/seam.en.ac3" 30 440 2 192
  bd_ac3 "$d/seam.ja.ac3" 30 880 2 192
  make_srt "$d/seam.en.srt" 30 "Seamless subtitle"
  tsmux "$d/p810" 810 10 "--split-duration=10s" "V_MPEG4/ISO/AVC, \"$d/seam.264\", fps=23.976, insertSEI, contSPS
$(seam_audio "$d/seam")
$(pgs_line "$d/seam.en.srt" eng)
"
  bd_merge "$d/p810" "$disc"

  # 00811: seamless branching. Clips 00010 + 00013 + 00012, where 00013 is an alternative 7 s middle part
  # authored on its own: its timestamps restart, so the playlist has two STC discontinuities
  # (connection_condition 5). Same streams and PIDs as 00810.
  bd_video "$d/alt.264" 7 "BD-MOVIE  00811  ALTERNATE PART 2" 0
  bd_ac3 "$d/alt.en.ac3" 7 440 2 192
  bd_ac3 "$d/alt.ja.ac3" 7 880 2 192
  make_srt "$d/alt.en.srt" 7 "Alternate subtitle"
  tsmux "$d/p813" 813 13 "" "V_MPEG4/ISO/AVC, \"$d/alt.264\", fps=23.976, insertSEI, contSPS
$(seam_audio "$d/alt")
$(pgs_line "$d/alt.en.srt" eng)
"
  cp "$d/p813/BDMV/CLIPINF/00013.clpi" "$disc/BDMV/CLIPINF/"
  cp "$d/p813/BDMV/CLIPINF/00013.clpi" "$disc/BDMV/BACKUP/CLIPINF/"
  cp "$d/p813/BDMV/STREAM/00013.m2ts" "$disc/BDMV/STREAM/"
  local p810="$disc/BDMV/PLAYLIST/00810.mpls"
  node "$tmp/mpls.mjs" "$disc/BDMV/PLAYLIST/00811.mpls" "$p810#0@1" "$d/p813/BDMV/PLAYLIST/00813.mpls#0@5" "$p810#2@5"

  # 00820 / 00020.m2ts: the obfuscation loop, one 5 s clip played 40 times (200 s, longer than the main
  # feature, so "pick the longest playlist" picks the wrong one)
  bd_video "$d/loop.264" 5 "BD-MOVIE  00820  LOOP CLIP" 0
  bd_ac3 "$d/loop.en.ac3" 5 440 2 192
  tsmux "$d/p820" 820 20 "" "V_MPEG4/ISO/AVC, \"$d/loop.264\", fps=23.976, insertSEI, contSPS
A_AC3, \"$d/loop.en.ac3\", lang=eng
"
  cp "$d/p820/BDMV/CLIPINF/00020.clpi" "$disc/BDMV/CLIPINF/"
  cp "$d/p820/BDMV/CLIPINF/00020.clpi" "$disc/BDMV/BACKUP/CLIPINF/"
  cp "$d/p820/BDMV/STREAM/00020.m2ts" "$disc/BDMV/STREAM/"
  local loop=() i
  for ((i = 0; i < 40; i++)); do loop+=("$d/p820/BDMV/PLAYLIST/00820.mpls#0@1"); done
  node "$tmp/mpls.mjs" "$disc/BDMV/PLAYLIST/00820.mpls" "${loop[@]}"

  local f
  for f in 00811 00820; do cp "$disc/BDMV/PLAYLIST/$f.mpls" "$disc/BDMV/BACKUP/PLAYLIST/"; done
  log "created  bd-movie/BDMV"
}

# ---------- images ----------

make_isos() {
  local name
  for name in dvd-movie dvd-series; do
    [ -d "$out/$name/VIDEO_TS" ] || continue
    fresh "$name.iso" || continue
    # -dvd-video: ISO 9660 + UDF 1.02 bridge with the VIDEO_TS files sorted and aligned, as on a pressed DVD
    genisoimage -quiet -dvd-video -V "$(echo "$name" | tr 'a-z-' 'A-Z_')" -o "$out/$name.iso" "$out/$name"
    log "created  $name.iso"
  done
  if [ -d "$out/bd-movie/BDMV" ] && fresh bd-movie.iso; then
    udf250pack "$out/bd-movie" "$out/bd-movie.iso" BD_MOVIE > /dev/null
    log "created  bd-movie.iso (UDF 2.50)"
  fi
}

# ---------- encrypted look-alikes and edge cases ----------

# XORs a deterministic key stream into ranges of a file, in place. Modes:
#   aacs  every 6144-byte aligned unit: copy_permission_indicator bits set in the first TP_extra_header, bytes
#         16..6143 scrambled (the layout of AACS: the 0x47 sync bytes are lost inside the unit)
#   css   every 2048-byte VOB sector carrying video or audio: PES_scrambling_control set to 01 (byte 0x14),
#         bytes 0x80..0x7ff scrambled (the layout of CSS); navigation packs stay clear
write_scramble_tool() {
  cat > "$tmp/scramble.mjs" << 'EOF'
import fs from 'node:fs';
const [, , mode, file] = process.argv;
const b = fs.readFileSync(file);
let x = 0x12345678;
const key = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x & 0xff; };
let touched = 0;
if (mode === 'aacs') {
  for (let u = 0; u + 6144 <= b.length; u += 6144) {
    b[u] |= 0xc0;
    for (let i = u + 16; i < u + 6144; i++) b[i] ^= key();
    touched++;
  }
} else if (mode === 'css') {
  for (let s = 0; s + 2048 <= b.length; s += 2048) {
    if (b.readUInt32BE(s) !== 0x1ba || b.readUInt32BE(s + 14) >>> 8 !== 1) continue;
    const id = b[s + 17];
    if (!(id === 0xe0 || id === 0xbd || (id >= 0xc0 && id <= 0xc7))) continue;
    b[s + 0x14] = (b[s + 0x14] & 0xcf) | 0x10;
    for (let i = s + 0x80; i < s + 2048; i++) b[i] ^= key();
    touched++;
  }
} else throw new Error(`mode ${mode}`);
fs.writeFileSync(file, b);
console.log(`${file}: ${touched} ${mode === 'aacs' ? 'aligned units' : 'sectors'} scrambled`);
EOF
}

make_edge_cases() {
  write_scramble_tool
  local d="$tmp/edge"
  mkdir -p "$d"

  # bd-aacs-clear: the clear bd-movie plus an AACS/ directory, like a decrypted backup that kept it
  if [ -d "$out/bd-movie/BDMV" ] && fresh bd-aacs-clear; then
    mkdir -p "$out/bd-aacs-clear/AACS"
    ln -s ../bd-movie/BDMV "$out/bd-aacs-clear/BDMV"
    head -c 2048 /dev/zero > "$out/bd-aacs-clear/AACS/Unit_Key_RO.inf"
    head -c 2048 /dev/zero > "$out/bd-aacs-clear/AACS/MKB_RO.inf"
    log "created  bd-aacs-clear (symlinked BDMV + AACS/)"
  fi

  # bd-short: only bd-movie's 30 s extra, so no playlist reaches FFmpeg's 180 s minimum
  if [ -d "$out/bd-movie/BDMV" ] && fresh bd-short; then
    local s="$out/bd-short/BDMV" p
    for p in PLAYLIST CLIPINF STREAM BACKUP/PLAYLIST BACKUP/CLIPINF; do mkdir -p "$s/$p"; done
    for p in index.bdmv MovieObject.bdmv BACKUP/index.bdmv BACKUP/MovieObject.bdmv; do cp "$out/bd-movie/BDMV/$p" "$s/$p"; done
    cp "$out/bd-movie/BDMV/PLAYLIST/00801.mpls" "$s/PLAYLIST/"
    cp "$out/bd-movie/BDMV/PLAYLIST/00801.mpls" "$s/BACKUP/PLAYLIST/"
    cp "$out/bd-movie/BDMV/CLIPINF/00001.clpi" "$s/CLIPINF/"
    cp "$out/bd-movie/BDMV/CLIPINF/00001.clpi" "$s/BACKUP/CLIPINF/"
    ln -s ../../../bd-movie/BDMV/STREAM/00001.m2ts "$s/STREAM/00001.m2ts"
    log "created  bd-short (00801 only)"
  fi

  # bd-scrambled: a small disc of its own, scrambled like AACS, with the AACS/ files
  if fresh bd-scrambled; then
    bd_video "$d/s.264" 10 "BD-SCRAMBLED" 0
    bd_ac3 "$d/s.en.ac3" 10 440 2 192
    tsmux "$d/scr" 800 0 "" "V_MPEG4/ISO/AVC, \"$d/s.264\", fps=23.976, insertSEI, contSPS
A_AC3, \"$d/s.en.ac3\", lang=eng
"
    mkdir -p "$out/bd-scrambled/AACS"
    cp -r "$d/scr/BDMV" "$out/bd-scrambled/"
    head -c 2048 /dev/zero > "$out/bd-scrambled/AACS/Unit_Key_RO.inf"
    head -c 2048 /dev/zero > "$out/bd-scrambled/AACS/MKB_RO.inf"
    node "$tmp/scramble.mjs" aacs "$out/bd-scrambled/BDMV/STREAM/00000.m2ts" > /dev/null
    log "created  bd-scrambled (AACS layout)"
  fi

  # dvd-css-scrambled: a one-title DVD with CSS-style scrambled sectors
  if fresh dvd-css-scrambled; then
    dvd_title "$d/css.mpg" pal 16:9 10 "DVD-CSS-SCRAMBLED" 0 ac3:en:2:192
    cat > "$d/css.xml" << EOF
<dvdauthor dest="$out/dvd-css-scrambled" jumppad="0">
  <vmgm><fpc>jump title 1;</fpc></vmgm>
  <titleset><titles>
    <video format="pal" aspect="16:9" widescreen="nopanscan"/>
    <audio format="ac3" channels="2" lang="en"/>
    <pgc><vob file="$d/css.mpg"/></pgc>
  </titles></titleset>
</dvdauthor>
EOF
    VIDEO_FORMAT=PAL dvdauthor -x "$d/css.xml" > "$d/css.log" 2>&1 || { cat "$d/css.log" >&2; exit 1; }
    local v
    for v in "$out"/dvd-css-scrambled/VIDEO_TS/VTS_*_[1-9].VOB; do node "$tmp/scramble.mjs" css "$v" > /dev/null; done
    log "created  dvd-css-scrambled (CSS layout)"
  fi
}

# ---------- verification ----------

# Runs a command, keeps stdout in <file>, stderr in <file>.stderr and the exit code in <file>.rc
keep() { # <file> <command>...
  local file="$1" rc=0
  shift
  "$@" > "$file" 2> "$file.stderr" || rc=$?
  echo "$rc" > "$file.rc"
}
ffjson() { ffprobe -hide_banner -v error -show_format -show_streams -show_chapters -of json "$@"; }

probe_dvd() { # <name> (folder or .iso)
  local src="$out/$1" p="$probe/$1" n t
  [ -e "$src" ] || return 0
  log "probing  $1"
  keep "$p.lsdvd.json" lsdvd -x -Oj "$src"
  keep "$p.lsdvd.txt" lsdvd -x -q "$src"
  n="$(jq '.track | length' "$p.lsdvd.json" 2> /dev/null || echo 0)"
  for ((t = 1; t <= n; t++)); do
    keep "$p.t$t.ffprobe.json" ffjson -f dvdvideo -title "$t" -i "$src"
    keep "$p.t$t.preindex.ffprobe.json" ffjson -f dvdvideo -title "$t" -preindex 1 -i "$src"
  done
  if [ -d "$src/VIDEO_TS" ]; then
    for t in "$src"/VIDEO_TS/VTS_*_0.IFO; do keep "$p.$(basename "$t" .IFO).mediainfo.json" mediainfo --Output=JSON "$t"; done
  fi
}

probe_bd() { # <name> (folder or .iso)
  local src="$out/$1" p="$probe/$1" pl n playlists
  [ -e "$src" ] || return 0
  log "probing  $1"
  keep "$p.bd_list_titles-all.txt" bd_list_titles -a -l "$src"
  keep "$p.bd_list_titles-relevant.txt" bd_list_titles -l "$src"
  keep "$p.bd_info.txt" bd_info "$src"
  mapfile -t playlists < <(grep -o '[0-9]\{5\}\.mpls' "$p.bd_list_titles-all.txt" | sort -u)
  for pl in "${playlists[@]}"; do
    n="${pl%.mpls}"
    keep "$p.$n.ffprobe.json" ffjson -playlist "$((10#$n))" -i "bluray:$src"
    if [ -d "$src/BDMV" ]; then
      keep "$p.$n.mkvmerge.json" mkvmerge -J "$src/BDMV/PLAYLIST/$pl"
      keep "$p.$n.mediainfo.json" mediainfo --Output=JSON "$src/BDMV/PLAYLIST/$pl"
    fi
  done
}

probe_image() { # <name>.iso
  local src="$out/$1" p="$probe/$1"
  [ -e "$src" ] || return 0
  keep "$p.7z.txt" 7z l -slt "$src"
  keep "$p.7zz.txt" 7zz l -slt "$src"
  keep "$p.bsdtar.txt" bsdtar -tvf "$src"
  keep "$p.udfinfo.txt" udfinfo "$src"
  keep "$p.file.txt" file -b "$src"
}

# A rip as the native backend would run it: output probed and dropped, log and exit code kept.
rip_check() { # <name> <ffmpeg input and mapping args>...
  local name="$1" mkv="$tmp/rip.mkv" rc=0
  shift
  log "rip      $name"
  ffmpeg -hide_banner -nostdin -v warning -y "$@" -f matroska "$mkv" > "$probe/rips/$name.log" 2>&1 || rc=$?
  echo "$rc" > "$probe/rips/$name.rc"
  if [ -s "$mkv" ]; then
    ffjson "$mkv" > "$probe/rips/$name.ffprobe.json" 2> /dev/null || true
    mkvmerge -J "$mkv" > "$probe/rips/$name.mkvmerge.json" 2> /dev/null || true
  fi
  rm -f "$mkv"
}

ffmeta_chapters() { # <file> <comma separated start seconds> <end seconds>
  local file="$1" IFS=, s prev="" n=1
  printf ';FFMETADATA1\n' > "$file"
  for s in $2 "$3"; do
    if [ -n "$prev" ]; then
      printf '[CHAPTER]\nTIMEBASE=1/1000\nSTART=%d\nEND=%d\ntitle=Chapter %02d\n' $((prev * 1000)) $((s * 1000)) "$n" >> "$file"
      n=$((n + 1))
    fi
    prev="$s"
  done
}

verify() {
  probe="$out/_probe"
  rm -rf "$probe"
  mkdir -p "$probe/rips"
  local x
  for x in dvd-movie dvd-movie.iso dvd-series dvd-series.iso dvd-css-scrambled; do probe_dvd "$x"; done
  for x in bd-movie bd-movie.iso bd-aacs-clear bd-short bd-scrambled; do probe_bd "$x"; done
  for x in dvd-movie.iso dvd-series.iso bd-movie.iso; do probe_image "$x"; done

  local bd="$out/bd-movie" dvd="$out/dvd-movie" ch="$tmp/ch800.txt"
  local -a map800=(-map 0:i:0x1011 -map 0:i:0x1100 -map 0:i:0x1101 -map 0:i:0x1102 -map 0:i:0x1200 -map 0:i:0x1201)
  local -a lang800=(-metadata:s:a:0 language=eng -metadata:s:a:1 language=rus -metadata:s:a:2 language=jpn
    -metadata:s:s:0 language=eng -metadata:s:s:1 language=rus)
  ffmeta_chapters "$ch" 0,20,40,60,80,100,120,140,160,180 190
  rip_check bd800-folder -playlist 800 -i "bluray:$bd" -i "$ch" "${map800[@]}" -map_chapters 1 -map_metadata -1 \
    -c copy -c:a:2 flac "${lang800[@]}"
  rip_check bd800-iso -playlist 800 -i "bluray:$bd.iso" -i "$ch" "${map800[@]}" -map_chapters 1 -map_metadata -1 \
    -c copy -c:a:2 flac "${lang800[@]}"
  rip_check bd800-lpcm-copy -playlist 800 -i "bluray:$bd" -map 0:i:0x1102 -c copy -t 5
  rip_check bd801-folder -playlist 801 -i "bluray:$bd" -map 0:i:0x1011 -map 0:i:0x1100 -c copy
  rip_check bd810-folder -playlist 810 -i "bluray:$bd" -map 0:i:0x1011 -map 0:i:0x1100 -map 0:i:0x1101 -map 0:i:0x1200 -c copy
  rip_check bd811-folder -playlist 811 -i "bluray:$bd" -map 0:i:0x1011 -map 0:i:0x1100 -map 0:i:0x1101 -map 0:i:0x1200 -c copy
  printf "file '%s'\n" "$bd/BDMV/STREAM/00010.m2ts" "$bd/BDMV/STREAM/00013.m2ts" "$bd/BDMV/STREAM/00012.m2ts" > "$tmp/c811.txt"
  rip_check bd811-concat-clips -f concat -safe 0 -i "$tmp/c811.txt" -map 0:v:0 -map 0:a:0 -map 0:a:1 -map 0:s:0 -c copy
  rip_check bd820-folder -playlist 820 -i "bluray:$bd" -map 0:i:0x1011 -map 0:i:0x1100 -c copy
  rip_check dvd-movie-t1 -f dvdvideo -title 1 -i "$dvd" -map 0 -c copy
  rip_check dvd-movie-t1-preindex -f dvdvideo -title 1 -preindex 1 -i "$dvd" -map 0 -c copy
  rip_check dvd-movie-t1-iso-preindex -f dvdvideo -title 1 -preindex 1 -i "$dvd.iso" -map 0 -c copy
  rip_check dvd-movie-t3-lpcm-copy -f dvdvideo -title 3 -i "$dvd" -map 0:a -c copy -t 5
  rip_check dvd-movie-t3-flac -f dvdvideo -title 3 -preindex 1 -i "$dvd" -map 0 -c copy -c:a flac
  rip_check dvd-movie-t4-mpa -f dvdvideo -title 4 -preindex 1 -i "$dvd" -map 0 -c copy
  local t
  for t in 1 2 3 4 5; do rip_check "dvd-series-iso-t$t" -f dvdvideo -title "$t" -preindex 1 -i "$out/dvd-series.iso" -map 0 -c copy; done
  rip_check dvd-css-scrambled-t1 -f dvdvideo -title 1 -i "$out/dvd-css-scrambled" -map 0 -c copy

  write_summary_tool
  node "$tmp/summary.mjs" "$probe" > "$probe/summary.md"
  log "wrote    _probe/ and _probe/summary.md"
}

write_summary_tool() {
  cat > "$tmp/summary.mjs" << 'EOF'
import fs from 'node:fs';
import path from 'node:path';
const dir = process.argv[2];
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return null; } };
const json = (f) => { try { return JSON.parse(read(f)); } catch { return null; } };
const rc = (f) => (read(`${f}.rc`) ?? '?').trim();
const s3 = (v) => (v == null || v === '' ? '' : Number(v).toFixed(3));
const out = [];
const p = (l = '') => out.push(l);

p('# Probe summary (generated by scripts/make-test-discs.sh --verify)');
for (const disc of ['dvd-movie', 'dvd-movie.iso', 'dvd-series', 'dvd-series.iso', 'dvd-css-scrambled']) {
  const ls = json(`${disc}.lsdvd.json`);
  if (!ls) continue;
  p(`\n## ${disc}\n\nlsdvd: disc title \`${ls.title}\`, longest title ${ls.longest_track}.\n`);
  p('| Title | VTS/TTN | lsdvd length | ffprobe duration | Chapters (IFO starts) | Chapters (-preindex 1 starts) | Video | Audio | Subpictures |');
  p('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const t of ls.track) {
    const fp = json(`${disc}.t${t.ix}.ffprobe.json`) ?? {};
    const pre = json(`${disc}.t${t.ix}.preindex.ffprobe.json`) ?? {};
    const starts = (c) => (c?.chapters ?? []).map((x) => s3(x.start_time)).join(' ');
    const audio = (t.audio ?? []).map((a) => {
      // the dvdvideo demuxer reports MPEG audio by its PES start code (0x1c0), lsdvd by the stream id (0xc0)
      const st = (fp.streams ?? []).find((s) => s.id === a.streamid || s.id === `0x1${a.streamid.slice(2)}`);
      return `${a.streamid} ${a.format}${st ? `→${st.codec_name}` : ''} ${a.langcode} ${a.channels}ch`;
    }).join('<br>');
    const subs = (t.subp ?? []).map((s) => `${s.streamid} ${s.langcode}`).join('<br>');
    p(`| ${String(t.ix).padStart(2, '0')} | ${t.vts}/${t.ttn} | ${s3(t.length)} | ${s3(fp.format?.duration)} | ${(t.chapter ?? []).length}: ${starts(fp)} | ${starts(pre)} | ${t.width}x${t.height} ${t.format} ${t.fps} ${t.aspect} | ${audio} | ${subs} |`);
  }
}
for (const disc of ['bd-movie', 'bd-movie.iso', 'bd-aacs-clear', 'bd-short', 'bd-scrambled']) {
  const all = read(`${disc}.bd_list_titles-all.txt`);
  if (all == null) continue;
  const rel = read(`${disc}.bd_list_titles-relevant.txt`) ?? '';
  const info = read(`${disc}.bd_info.txt`) ?? '';
  const aacs = /AACS detected\s*:\s*(\w+)/.exec(info)?.[1] ?? '?';
  p(`\n## ${disc}\n\nbd_info: AACS detected ${aacs}. bd_list_titles -a exit ${rc(`${disc}.bd_list_titles-all.txt`)}.\n`);
  p('| Playlist | libbluray relevant | mkvmerge duration | Chapters | Clips | Tracks (PID codec lang channels) | ffprobe bluray: |');
  p('| --- | --- | --- | --- | --- | --- | --- |');
  const lists = [...new Set((all.match(/\d{5}\.mpls/g) ?? []))].sort();
  for (const pl of lists) {
    const n = pl.slice(0, 5);
    const mkRaw = json(`${disc}.${n}.mkvmerge.json`);
    const mk = mkRaw?.container?.properties?.playlist_duration ? mkRaw : null;
    const fp = json(`${disc}.${n}.ffprobe.json`);
    const line = all.split('\n').find((l) => l.includes(pl)) ?? '';
    const chapters = /chapters:\s*(\d+)/.exec(line)?.[1] ?? '';
    const clips = mk ? (mk.container.properties.playlist_file ?? []).map((f) => path.basename(f, '.m2ts')).join(' ') : /clips:\s*(\d+)/.exec(line)?.[1] ?? '';
    const tracks = mk ? mk.tracks.map((t) => `0x${t.properties.stream_id.toString(16)} ${t.codec} ${t.properties.language ?? '-'}${t.properties.audio_channels ? ` ${t.properties.audio_channels}ch` : ''}`).join('<br>') : '';
    const err = (read(`${disc}.${n}.ffprobe.json.stderr`) ?? '').split('\n').filter((l) => /error|usable|encrypted/i.test(l)).pop();
    const ff = fp?.format ? `${s3(fp.format.duration)} s, ${fp.streams.length} streams` : `fails: ${err ?? `exit ${rc(`${disc}.${n}.ffprobe.json`)}`}`;
    const dur = mk ? s3(mk.container.properties.playlist_duration / 1e9) : (/duration:\s*([\d:]+)/.exec(line)?.[1] ?? '');
    p(`| ${n} | ${rel.includes(pl) ? 'yes' : 'no'} | ${dur} | ${chapters} | ${clips} | ${tracks} | ${ff} |`);
  }
}
p('\n## Images\n');
p('| Image | file | 7z (Debian 25.01) | 7zz (26.06) | bsdtar | udfinfo udfrev |');
p('| --- | --- | --- | --- | --- | --- |');
for (const img of ['dvd-movie.iso', 'dvd-series.iso', 'bd-movie.iso']) {
  if (read(`${img}.file.txt`) == null) continue;
  const count = (t) => (read(t) ?? '').split('\n').filter((l) => l.startsWith('Path = ')).length - 1;
  const z = (t) => (rc(t) === '0' ? `ok, ${count(t)} entries` : `exit ${rc(t)}: ${((read(t) ?? '') + (read(`${t}.stderr`) ?? '')).split('\n').find((l) => /ERROR|Cannot|Unsupported/.test(l)) ?? ''}`);
  const bsd = (read(`${img}.bsdtar.txt`) ?? '').split('\n').filter(Boolean).length;
  const udf = /udfrev=(\S+)/.exec(read(`${img}.udfinfo.txt`) ?? '')?.[1] ?? '';
  p(`| ${img} | ${(read(`${img}.file.txt`) ?? '').trim()} | ${z(`${img}.7z.txt`)} | ${z(`${img}.7zz.txt`)} | exit ${rc(`${img}.bsdtar.txt`)}, ${bsd} entries | ${udf} |`);
}
p('\n## Test rips (ffmpeg ... -f matroska)\n');
p('| Rip | Exit | Duration | Streams (codec lang) | Chapters | Warnings (unique) |');
p('| --- | --- | --- | --- | --- | --- |');
for (const f of fs.readdirSync(path.join(dir, 'rips')).filter((f) => f.endsWith('.log')).sort()) {
  const name = f.slice(0, -4);
  const fpRaw = json(`rips/${name}.ffprobe.json`);
  const fp = fpRaw?.format ? { streams: [], chapters: [], ...fpRaw } : null;
  const log = (read(`rips/${f}`) ?? '').split('\n')
    .filter((l) => l && !/css library|Encrypted DVD|device name|name block|dvd_read_name|^\*|README\.css|more information|Last message repeated/.test(l))
    .map((l) => l.replace(/0x[0-9a-f]{6,}/g, '0x…').replace(/-?\d{4,}/g, 'N'));
  const uniq = [...new Set(log)];
  const streams = fp ? fp.streams.map((s) => `${s.codec_name}${s.tags?.language ? ` ${s.tags.language}` : ''}`).join(', ') : '';
  p(`| ${name} | ${rc(`rips/${f.slice(0, -4)}`)} | ${fp ? s3(fp.format.duration) : ''} | ${streams} | ${fp ? fp.chapters.length : ''} | ${uniq.slice(0, 4).map((l) => l.replace(/\|/g, '/')).join('<br>')}${uniq.length > 4 ? `<br>(+${uniq.length - 4} more)` : ''} |`);
}
console.log(out.join('\n'));
EOF
}

make_dvd_movie
make_dvd_series
make_bd_movie
make_isos
make_edge_cases
# tsMuxer writes 0640 files
chmod -R a+rX "$out"
if [ "$verify" = 1 ]; then
  for t in jq mediainfo bd_info 7z 7zz bsdtar udfinfo; do need "$t"; done
  verify
fi
