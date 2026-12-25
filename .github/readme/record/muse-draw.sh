#!/bin/bash
# Draw the pictures of a finished Muse take: muse-draw.sh WORK_DIR
set -eu
WORK=$1; W=${W:-54}; H=${H:-22}; export AGENT=Muse
HERE=$(cd "$(dirname "$0")" && pwd); ASSETS=$(dirname "$HERE")
npm install --silent --prefix "$WORK/tool" playwright @xterm/xterm
python3 "$HERE/cuts.py" "$WORK/take"
cp "$HERE/render.html" "$WORK/tool/"
for mode in wide tall; do node "$HERE/render.mjs" "$WORK/take" "$W" "$H" "$mode" "$WORK/$mode" "$WORK/tool" & done; wait
gif() { ffmpeg -v error -y -framerate 10 -i "$WORK/$1/%04d.png" -vf "scale=$2:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" "$3"; }
OUT=${OUT:-$ASSETS}
gif wide 1660 "$OUT/muse.gif" & gif tall 780 "$OUT/muse-phone.gif" & wait
for pair in wide:muse.gif tall:muse-phone.gif; do
  drawn=$(find "$WORK/${pair%%:*}" -name '*.png' | wc -l)
  kept=$(ffprobe -v error -count_frames -show_entries stream=nb_read_frames -of csv=p=0 "$OUT/${pair#*:}" | tr -dc 0-9)
  [ "$drawn" -eq "$kept" ] || { echo "void picture: ${pair#*:} holds $kept of $drawn pictures"; exit 1; }
done
ls -la "$OUT/muse.gif" "$OUT/muse-phone.gif"
