# Disc parser fixtures

`bd-movie/` holds the playlist (`.mpls`) and clip information (`.clpi`) files of the synthetic `bd-movie` test
disc that `scripts/make-test-discs.sh` authors. Its streams come from FFmpeg's test sources (lavfi), the files
were written by tsMuxer, and two playlists (00811, 00820) were assembled by the script itself. There is no
content of any real disc here. The files are a few hundred bytes each and are kept so that the parser tests
run without the generated test media.

| Playlist | Play items | Duration | Notes |
| --- | --- | --- | --- |
| 00800 | 00000 | 190.023156 s | main feature: H.264, AC-3 5.1 eng, DTS 5.1 rus, LPCM stereo jpn, PGS eng + rus, a mark every 20 s |
| 00801 | 00001 | 30.03 s | extra: H.264, AC-3 stereo eng |
| 00802 | 00000 | 190.023156 s | byte copy of 00800 |
| 00803 | 00000 | 190.023156 s | the same play item as 00800 with one mark |
| 00810 | 00010, 00011, 00012 | 30.03 s | one source split into three clips, connection condition 6 |
| 00811 | 00010, 00013, 00012 | 27.027 s | seamless branching, connection condition 5, marks at 0 / 10.01 / 17.017 s |
| 00820 | 00020 x 40 | 200.2 s | a clip repeated 40 times, the obfuscation loop |
