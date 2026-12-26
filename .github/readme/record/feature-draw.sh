#!/bin/bash
# Draw the pictures of a finished take of feature.sh: feature-draw.sh WORK_DIR
# It writes feature.gif, feature-dark.gif, feature-phone.gif and feature-phone-dark.gif, and of each the last picture as a still (.png).
set -eu
WORK=$1; W=${W:-56}; H=${H:-22}
HERE=$(cd "$(dirname "$0")" && pwd); ASSETS=$(dirname "$HERE"); OUT=${OUT:-$ASSETS}
mkdir -p "$WORK/tool"
[ -d "$WORK/tool/node_modules/@xterm/xterm" ] || npm install --silent --prefix "$WORK/tool" playwright @xterm/xterm
cp "$HERE/feature.html" "$WORK/tool/"
one() { # THEME wide|phone NAME WIDTH
  local pictures="$WORK/pictures/$3"
  mkdir -p "$pictures"; find "$pictures" -name '*.png' -delete
  node "$HERE/feature.mjs" "$WORK" "$W" "$H" "$1" "$2" "$pictures"
  ffmpeg -v error -y -framerate 12 -i "$pictures/%04d.png" -vf "scale=$4:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${COLOURS:-128}:stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" "$OUT/$3.gif"
  local drawn kept
  drawn=$(find "$pictures" -name '*.png' | wc -l)
  ffmpeg -v error -y -i "$pictures/$(printf %04d $((drawn - 1))).png" -vf "scale=$4:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=none" "$OUT/$3.png"
  kept=$(ffprobe -v error -count_frames -show_entries stream=nb_read_frames -of csv=p=0 "$OUT/$3.gif" | tr -dc 0-9)
  [ "$drawn" -eq "$kept" ] || { echo "void picture: $3.gif holds $kept of $drawn pictures"; return 1; }
}
one light wide feature 1640 & a=$!
one light phone feature-phone 780 & b=$!
wait $a; wait $b
one dark wide feature-dark 1640 & a=$!
one dark phone feature-phone-dark 780 & b=$!
wait $a; wait $b
ls -la "$OUT"/feature*
