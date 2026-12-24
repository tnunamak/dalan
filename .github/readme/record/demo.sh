#!/bin/bash
# Record the README demo with the released Dalan and write the pictures: .github/readme/record/demo.sh
# One real run: Claude Code hands a failing test to opencode. README.md beside this file says what you need.
# NOTE=rehearsal keeps docs/demo.md as it is. OUT is another folder for the pictures.
set -eu
umask 022 # Dalan refuses to keep its copy of a patch below a folder that a group can write
HERE=$(cd "$(dirname "$0")" && pwd); ASSETS=$(dirname "$HERE")
WORK=${WORK:-$HOME/.tmp/dalan-demo-$(date +%m%d-%H%M%S)}; PORT=${PORT:-8947}
W=${W:-60}; H=${H:-20}; S=dalan-demo-$$
case $(opencode --version 2>/dev/null) in 1.*) ALONE=;; *) ALONE='--standalone ';; esac # opencode 1 does not know this flag
WORKER=${WORKER:-"DALAN_HOME=\"\$HOME/.local/share/dalan-trial\" npx @tnunamak/dalan worker run local -- opencode run $ALONE--auto"}
READY=${READY:-Waiting for jobs}
# The name in the picture comes from the command itself, so that the two cannot differ.
case "${WORKER##*-- }" in
  *opencode*) AGENT=opencode; AGENT_VERSION='opencode --version';;
  *claude*) AGENT='Claude Code'; AGENT_VERSION='claude --version';;
  *) echo 'name this agent in demo.sh first'; exit 1;;
esac
export AGENT
grep -qxF -- "$WORKER" "$ASSETS/../../README.md" || { echo "the README does not have this line: $WORKER"; exit 1; }
t() { tmux -L "$S" "$@"; }
screen() { t capture-pane -p -t "$1"; }
wait_for() { # pane, pattern, seconds, what
  for _ in $(seq $(($3 * 4))); do
    screen "$1" 2>/dev/null | grep -qE "$2" && return 0
    t has-session -t "$1" 2>/dev/null || break; answer; sleep .25
  done
  echo "gave up waiting: $4"; screen "$1" | tail -20; exit 1
}
# The trial asks its owner to approve the worker and to accept its first report. This script is that owner, on its own trial.
answer() { screen bridge 2>/dev/null | grep -v '^ *$' | tail -1 | grep -qE '\[[yY]/[nN]\] *$' && t send-keys -t bridge y Enter || true; }
YOU=/tmp/you # an empty home folder with a neutral name, because the programs show paths in it
for name in "$YOU" "$YOU-claude"; do
  [ ! -e "$name" ] && [ ! -L "$name" ] || { echo "$name exists; move it away first"; exit 1; }
done
mkdir -m 700 "$YOU"
# Only the sign-ins of the two agents and the downloads of npm come from your own home folder.
mkdir "$YOU/tmp"
for name in $(env | grep -oE '^CLAUDE(CODE|_CODE_)[A-Z_]*'); do unset "$name"; done # when an agent runs this script
AS_YOU=(-e HOME="$YOU" -e TMPDIR="$YOU/tmp" -e npm_config_cache="$(npm config get cache)" -e npm_config_loglevel=warn -e XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}")
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then ln -s "$CLAUDE_CONFIG_DIR" "$YOU-claude"; AS_YOU+=(-e CLAUDE_CONFIG_DIR="$YOU-claude")
else ln -s "$HOME/.claude" "$HOME/.claude.json" "$YOU/"; fi
finish() { # the agents still write to the home folder while they close, so it goes last
  local shells; shells=$(t list-panes -a -F '#{pane_pid}' 2>/dev/null) || true
  local all; all=$(for p in $shells; do echo "$p"; pgrep -P "$p" || true; done)
  t kill-server 2>/dev/null || true
  for _ in $(seq 40); do kill -0 $all 2>/dev/null || break; sleep .25; done
  sleep 1; rm -f /tmp/you-claude; mv /tmp/you "$WORK/you"
}
trap finish EXIT

mkdir -p "$WORK/take" "$WORK/tool"; echo "working in $WORK"
npm install --silent --prefix "$WORK/tool" @tnunamak/dalan@latest playwright @xterm/xterm
export PATH="$WORK/tool/node_modules/.bin:$(dirname "$(node -p process.execPath)"):$PATH" DALAN_HOME="$YOU/.local/share/dalan-trial"
# opencode starts without your own settings: no plugins, no other servers. AGENT_MODEL picks its model; empty is its own choice.
if [ -n "${AGENT_MODEL:-}" ]; then mkdir -p "$YOU/.config/opencode"; printf '{"model":"%s"}\n' "$AGENT_MODEL" > "$YOU/.config/opencode/opencode.json"; fi
# The windows run Dalan through npx, as the README does. It is downloaded now, so that npx does not ask later.
RUNS=$(cd / && env -u DALAN_HOME HOME="$YOU" npm_config_cache="$(npm config get cache)" npx -y @tnunamak/dalan --version)
[ "$RUNS" = "$(dalan --version)" ] || { echo "npx runs Dalan $RUNS, not $(dalan --version)"; exit 1; }

# the project, under a neutral path so that no user name shows
SHOP=/tmp/shop; [ ! -e "$SHOP" ] || { echo "$SHOP exists; move it away first"; exit 1; }
cp -r "$ASSETS/example" "$SHOP"; git -C "$SHOP" init -q -b main; git -C "$SHOP" add -A
git -C "$SHOP" -c user.name=you -c user.email=you@example.com commit -qm 'A small cart'
git clone -q --bare "$SHOP" "$WORK/shop.git"; git -C "$SHOP" remote add origin https://github.com/you/shop.git
# Dalan asks GitHub what a short commit name means, and GitHub does not know you/shop. So git shows full names here.
git -C "$SHOP" config core.abbrev 40; git -C "$SHOP" update-ref refs/remotes/origin/main HEAD

t new-session -d -s bridge -x 160 -y 50 -c "$YOU" "${AS_YOU[@]}" \
  "env -u DALAN_HOME DALAN_GITHUB_REPO_URL_YOU_SSHOP='$WORK/shop.git' npx @tnunamak/dalan try --local --port $PORT"
wait_for bridge 'Waiting for your worker' 60 'the trial to start'
dalan worker allow local you/shop > /dev/null
first=$(screen bridge | grep -oE 'req_[0-9a-f-]{36}' | head -1)

# Both sides ask git about the commit too, so git reads the local copy instead of GitHub. It is asked for in two spellings.
git config --file "$WORK/gitconfig" --add "url.$WORK/shop.git.insteadOf" https://github.com/you/shop
git config --file "$WORK/gitconfig" --add "url.$WORK/shop.git.insteadOf" https://github.com/you/shop.git
t set -g status off; t set -g default-terminal tmux-256color; t set -ga terminal-overrides ',*:Tc'
t new-session -d -s helper -x "$W" -y "$H" -c "$YOU" "${AS_YOU[@]}" -e COLORTERM=truecolor -e GIT_CONFIG_GLOBAL="$WORK/gitconfig" "env -u DALAN_HOME bash --norc"
t send-keys -t helper "PS1='$ '; clear" Enter; sleep .3; t send-keys -t helper -l -- "$WORKER"; t send-keys -t helper Enter
echo "If the worker asks something: tmux -L $S attach -t helper"
wait_for helper "$READY" "${READY_SECONDS:-120}" 'the worker to wait for jobs'
wait_for bridge 'The bridge stays up' 90 "the worker to finish the trial's first job ($first)"
screen bridge | grep -q 'did not complete' && { echo 'the worker failed the first job of the trial'; screen helper; exit 1; }
dalan accept "$first" > /dev/null 2>&1 || true
# Start the worker again: it is signed in now, so its window opens with the command and "Waiting for jobs".
t send-keys -t helper C-c; for _ in $(seq 40); do screen helper | grep -v '^ *$' | tail -1 | grep -qE '^\$ *$' && break; sleep .25; done
t send-keys -t helper "clear" Enter; sleep .3; t send-keys -t helper -l -- "$WORKER"; t send-keys -t helper Enter
wait_for helper "$READY" 60 'the worker to wait for jobs again'

printf '{"mcpServers":{"dalan":{"command":"npx","args":["-y","@tnunamak/dalan","mcp"],"env":{"DALAN_HOME":"%s","GIT_CONFIG_GLOBAL":"%s"}}}}' \
  "$DALAN_HOME" "$WORK/gitconfig" > "$WORK/mcp.json"
# This window keeps the GitHub address, so that the agent sees a project on GitHub. Git must not wait there for a sign-in to you/shop.
t new-session -d -s asker -x "$W" -y "$H" "${AS_YOU[@]}" -e COLORTERM=truecolor -e DISABLE_AUTOUPDATER=1 -e GIT_TERMINAL_PROMPT=0 "env -u DALAN_HOME bash --norc"
# pipe-pane gives each program's own output, before tmux draws it. The right pane first repeats what it shows now.
t pipe-pane -t asker "python3 '$HERE/stamp.py' '$WORK/take/left.jsonl'"
t send-keys -t asker "cd $SHOP; clear; claude --setting-sources project --strict-mcp-config --mcp-config '$WORK/mcp.json' --model '${MODEL:-sonnet}' --permission-mode acceptEdits --allowedTools Bash mcp__dalan" Enter
wait_for asker 'Claude Code|trust this folder' 30 'Claude Code to start'
if screen asker | grep -q 'trust this folder'; then t send-keys -t asker Down Enter; fi
wait_for asker 'Claude Code v' 30 'Claude Code to be ready'; sleep 2.5
if screen asker | grep -qE '/passes|usage credits|limit'; then echo 'void take: Claude Code opened with a message about this account'; exit 1; fi
screen helper | python3 "$HERE/stamp.py" "$WORK/take/right.jsonl" --screen
t pipe-pane -t helper "python3 '$HERE/stamp.py' '$WORK/take/right-live.jsonl'"

mark() { python3 -c 'import time; print(time.time())' > "$WORK/take/$1"; }
mark start; sleep .5
printf '%s' "${SENTENCE:-npm test fails. Have another agent fix it with Dalan, then apply its patch and run the tests. Answer in one line.}" | grep -o . |
  while IFS= read -r c; do t send-keys -t asker -l -- "$c"; sleep 0.045; done
sleep .8; t send-keys -t asker Enter; mark sent; echo 'the job is asked for'
for _ in $(seq "${LIMIT:-300}"); do sleep 1; screen asker | grep -q '· done ' && break; done
sleep 2; mark end
screen asker | tee "$WORK/take/left.txt"; echo =====; screen helper | tee "$WORK/take/right.txt"
cat "$WORK/take/right-live.jsonl" >> "$WORK/take/right.jsonl"

# A take counts only if the tests failed before, pass now, and the change came from the job.
( cd "$SHOP" && npm test > "$WORK/take/test.txt" 2>&1 ) || { echo 'void take: the tests do not pass'; exit 1; }
[ -z "$(git -C "$SHOP" status --short test)" ] || { echo 'void take: the tests were changed'; exit 1; }
patched=
for id in $(dalan jobs --json | grep -oE 'req_[0-9a-f-]{36}' | sort -u); do
  dalan get "$id" --peek --json 2>/dev/null | grep -q '"patch_artifact": *{' && patched=$id
done
[ -n "$patched" ] || { echo 'void take: no job sent a patch back'; exit 1; }
if python3 "$HERE/stamp.py" --text "$WORK/take" | sed 's#npx @tnunamak/##g' | grep -E "$(id -un)|$(hostname)|$(basename "${CLAUDE_CONFIG_DIR:-no-such-name}")|/home/|/Users/"; then
  echo 'void take: a private name or path was on a screen'; [ "${NOTE:-}" = rehearsal ] || exit 1
fi

python3 "$HERE/cuts.py" "$WORK/take"
cp "$HERE/render.html" "$WORK/tool/"
for mode in wide tall; do node "$HERE/render.mjs" "$WORK/take" "$W" "$H" "$mode" "$WORK/$mode" "$WORK/tool" & done; wait
gif() { ffmpeg -v error -y -framerate 10 -i "$WORK/$1/%04d.png" -vf "scale=$2:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" "$3"; }
OUT=${OUT:-$ASSETS}
gif wide 1660 "$OUT/demo.gif" & gif tall 780 "$OUT/demo-phone.gif" & wait
for pair in wide:demo.gif tall:demo-phone.gif; do
  drawn=$(find "$WORK/${pair%%:*}" -name '*.png' | wc -l)
  kept=$(ffprobe -v error -count_frames -show_entries stream=nb_read_frames -of csv=p=0 "$OUT/${pair#*:}" | tr -dc 0-9)
  [ "$drawn" -eq "$kept" ] || { echo "void picture: ${pair#*:} holds $kept of $drawn pictures"; exit 1; }
done
[ "${NOTE:-}" = rehearsal ] || python3 "$HERE/cuts.py" "$WORK/take" --facts "$ASSETS/../../docs/demo.md" "$RUNS" "$(claude --version)" "$AGENT" "$($AGENT_VERSION)" "${AGENT_MODEL:-}" "${WORKER#* -- }"
ls -la "$OUT/demo.gif" "$OUT/demo-phone.gif"
echo "Look at every step before you publish: $WORK/wide and $WORK/tall. Then remove $SHOP and $WORK."
