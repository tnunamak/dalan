#!/bin/bash
# Record Claude Code on the left and Muse's chat on the right.
#   take.sh browser    open the recording browser, for the person to sign in to Muse once
#   take.sh preview    one picture of what the right window would show, to look for anything private
#   take.sh rehearsal  a throwaway bridge, a stand-in worker and a stand-in page; every picture is marked
#   take.sh real       your running trial (REAL_HOME) and the recording browser. See CHECKLIST.md
set -eu
umask 022 # Dalan refuses to keep files below a folder that a group can write
HERE=$(cd "$(dirname "$0")" && pwd); CHECKOUT=$(cd "$HERE/../../.." && pwd)
EXAMPLE=$CHECKOUT/.github/readme/example # the project of the README's "Try it"
export MODE=${1:-}
case $MODE in browser|preview|rehearsal|real) ;; *) echo 'usage: take.sh browser | preview | rehearsal | real'; exit 2;; esac
. "$HERE/settings.sh"
old() { [ "$(printf '%s\n' "$NEED_VERSION" "$1" | sort -V | head -1)" != "$NEED_VERSION" ]; }
stop_old() { echo "stop: this recording needs Dalan $NEED_VERSION or later, and $1 is $2"; exit 1; }
if [ "$MODE" = browser ]; then
  # The first command of a sitting, so the version is looked at here before the person does anything.
  published=$(npm view @tnunamak/dalan version)
  ! old "$published" || stop_old 'the newest published one' "$published"
  node "$HERE/browser.mjs" open "$BROWSER_PROFILE" "$MUSE_URL"
  echo 'Sign in to Muse in that window. Keep it open. Close any sidebar that shows names or other chats.'; exit
fi
if [ "$MODE" = preview ]; then
  mkdir -p "$HOME/.tmp"; shot=$HOME/.tmp/pair-preview.png
  node "$HERE/browser.mjs" preview "$BROWSER_PROFILE" "$shot" > "$shot.txt"
  if grep -niE "$(id -un)|$(hostname)|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}${PRIVATE_WORDS:+|$PRIVATE_WORDS}" "$shot.txt"; then echo 'NOT CLEAN: the words above would void a take'; else echo 'no private word found in the text'; fi
  echo "look at the picture too, names and faces in it are not read: $shot"; exit
fi

WORK=${WORK:-$HOME/.tmp/pair-$(date +%m%d-%H%M%S)}; TAKE=$WORK/take; PORT=${PORT:-8971}; S=pair-$$
NEUTRAL=${NEUTRAL:-/tmp/pair}; YOU=$NEUTRAL/you; PROJECT=$NEUTRAL/example
TOOL=${TOOL:-$WORK/tool} # Dalan and the drawing libraries; set it to reuse them between takes
for need in tmux python3 ffmpeg node claude npm; do command -v "$need" > /dev/null || { echo "missing: $need"; exit 1; }; done
[ ! -e "$NEUTRAL" ] || { echo "$NEUTRAL exists; move it away first"; exit 1; }
t() { tmux -L "$S" "$@"; }
screen() { t capture-pane -p -t asker; }
BRIDGE_PID=; STANDIN_PID=; CAMERA_PID=
finish() {
  [ ! -d "$TAKE" ] || touch "$TAKE/stop"
  [ -z "$CAMERA_PID" ] || wait "$CAMERA_PID" 2>/dev/null || true
  [ "$MODE" != rehearsal ] || node "$HERE/browser.mjs" close "$WORK/browser" 2>/dev/null || true
  local shells; shells=$(t list-panes -a -F '#{pane_pid}' 2>/dev/null) || true
  t kill-server 2>/dev/null || true
  for _ in $(seq 40); do kill -0 $shells 2>/dev/null || break; sleep .25; done
  [ -z "$STANDIN_PID" ] || kill "$STANDIN_PID" 2>/dev/null || true
  [ -z "$BRIDGE_PID" ] || { kill "$BRIDGE_PID" 2>/dev/null; wait "$BRIDGE_PID" 2>/dev/null; } || true
  sleep 1; [ ! -d "$NEUTRAL" ] || mv "$NEUTRAL" "$WORK/neutral"
}

mkdir -p "$TAKE" "$TOOL"; chmod go-w "$WORK" "$TAKE" "$TOOL"; echo "working in $WORK"
mkdir -m 700 "$NEUTRAL"; mkdir -m 700 "$YOU" "$YOU/tmp" "$NEUTRAL/bin"
trap finish EXIT
[ -x "$TOOL/node_modules/.bin/dalan" ] || npm install --silent --prefix "$TOOL" "$DALAN_SPEC" playwright @xterm/xterm
DALAN=$TOOL/node_modules/.bin/dalan
PACKAGE=$TOOL/node_modules/@tnunamak/dalan
version=$("$DALAN" --version)
if old "$version"; then
  # A build from the branch of the next version still carries the old number. A rehearsal takes it if it has the part.
  { [ "$MODE" = rehearsal ] && [ -f "$PACKAGE/src/trial-agent.mjs" ]; } || stop_old "the one in TOOL=$TOOL" "$version"
fi
cp -r "$EXAMPLE" "$PROJECT"
if ( cd "$PROJECT" && npm test > "$TAKE/test-before.txt" 2>&1 ); then echo 'the tests of the example pass already; there is nothing to fix'; exit 1; fi

if [ "$MODE" = rehearsal ]; then
  # A bridge like the trial's: one worker called "hosted", no repository, so the job is text only.
  BRIDGE_HOME=$WORK/bridge; mkdir -m 700 "$BRIDGE_HOME"
  BRIDGE=(env -i PATH="$PATH" HOME="$BRIDGE_HOME" DALAN_HOME="$BRIDGE_HOME" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}" DALAN_PORT="$PORT"
    DALAN_LOOPBACK=1 DALAN_AUTH_MODE=builtin DALAN_MIN_FREE_BYTES=268435456)
  "${BRIDGE[@]}" "$DALAN" init --worker "$WORKER" --public-url "http://127.0.0.1:$PORT" > "$WORK/init.log"
  # Marked as a trial, so that it answers to the agent's name as a real trial does. Such a bridge stops when its
  # input closes, so the script holds a pipe open for it.
  : > "$BRIDGE_HOME/.dalan-trial"
  mkfifo "$WORK/stdin"; exec 9<> "$WORK/stdin"
  "${BRIDGE[@]}" DALAN_TRIAL_WORKER="$WORKER" node "$PACKAGE/src/server.mjs" < "$WORK/stdin" > "$WORK/bridge.log" 2>&1 &
  BRIDGE_PID=$!
  for _ in $(seq 120); do "${BRIDGE[@]}" "$DALAN" status > /dev/null 2>&1 && break; kill -0 "$BRIDGE_PID" || { echo "the bridge stopped; see $WORK/bridge.log"; exit 1; }; sleep .5; done
  "${BRIDGE[@]}" "$DALAN" connect start --worker "$WORKER" > /dev/null
  STANDIN_NAME=$STANDIN_NAME STANDIN_PICKUP=$STANDIN_PICKUP STANDIN_WORK=$STANDIN_WORK STANDIN_PROMPTED=$TAKE/typed STANDIN_SHOW=$TAKE/show \
    node "$HERE/standin.mjs" "$PACKAGE" "$BRIDGE_HOME/.config/dalan/env" "$PORT" "$WORK/code" > "$WORK/standin.log" 2>&1 &
  STANDIN_PID=$!
  for _ in $(seq 60); do [ -s "$WORK/code" ] && break; sleep .5; done
  [ -s "$WORK/code" ] || { echo "the stand-in did not ask to sign in; see $WORK/standin.log"; exit 1; }
  # Dalan lets a test stand in for the person who approves a sign-in, in a source checkout and on a throwaway home.
  # So this one command runs from the checkout (run `npm ci` in it once). It is never used for a real take.
  : > "$BRIDGE_HOME/.dalan-test-human"
  "${BRIDGE[@]}" node "$CHECKOUT/bin/dalan.mjs" connect approve "$(cat "$WORK/code")" --worker "$WORKER" --confirm-redirect http://127.0.0.1:43111/callback --json > "$WORK/approve.log"
  for _ in $(seq 60); do grep -q '^signed in' "$WORK/standin.log" && break; sleep .5; done
  grep -q '^signed in' "$WORK/standin.log" || { echo "the stand-in did not sign in; see $WORK/standin.log"; exit 1; }
  READ=("${BRIDGE[@]}" "$DALAN"); CAMERA=$WORK/browser
  node "$HERE/browser.mjs" open "$CAMERA" "file://$HERE/standin-page.html" --headless > /dev/null
else
  BRIDGE_HOME=$REAL_HOME; READ=(env DALAN_HOME="$REAL_HOME" "$DALAN"); CAMERA=$BROWSER_PROFILE
  trial=$("${READ[@]}" status --json | python3 -c 'import json,sys; print(json.load(sys.stdin).get("version", "unknown"))') ||
    { echo "no bridge answers in REAL_HOME=$REAL_HOME; is the trial running?"; exit 1; }
  ! old "$trial" || stop_old 'the running trial' "$trial"
fi

# Claude Code starts in an empty home folder with a neutral name. Only its sign-in comes from your own.
for name in $(env | grep -oE '^CLAUDE(CODE|_CODE_)[A-Z_]*' || true); do unset "$name"; done # when an agent runs this script
AS_YOU=(-e HOME="$YOU" -e TMPDIR="$YOU/tmp" -e XDG_DATA_HOME="$YOU/.local/share" -e npm_config_cache="$(npm config get cache)" -e npm_config_loglevel=warn)
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then ln -s "$CLAUDE_CONFIG_DIR" "$NEUTRAL/claude"; AS_YOU+=(-e CLAUDE_CONFIG_DIR="$NEUTRAL/claude")
else ln -s "$HOME/.claude" "$HOME/.claude.json" "$YOU/"; fi
python3 - "$DALAN" "$BRIDGE_HOME" > "$NEUTRAL/mcp.json" <<'PY'
import json, sys
dalan, home = sys.argv[1:]
print(json.dumps({'mcpServers': {'dalan': {'command': dalan, 'args': ['mcp'], 'env': {'DALAN_HOME': home}}}}))
PY
# A command that fails stays on screen in Claude Code, and `ls -l` prints the owner's name. Where bubblewrap works,
# the session knows this account only as "you". Where it does not, the check for private words below still voids.
SEALED=
printf 'you:x:%s:%s:you:%s:/bin/bash\n' "$(id -u)" "$(id -g)" "$YOU" > "$NEUTRAL/passwd"; printf 'you:x:%s:\n' "$(id -g)" > "$NEUTRAL/group"
if bwrap --dev-bind / / --ro-bind "$NEUTRAL/passwd" /etc/passwd true 2>/dev/null; then
  SEALED="bwrap --dev-bind / / --ro-bind '$NEUTRAL/passwd' /etc/passwd --ro-bind '$NEUTRAL/group' /etc/group --"
fi
# The person types only `claude`. The flags that keep their own settings and other servers out are in this file.
cat > "$NEUTRAL/bin/claude" <<EOF
#!/bin/sh
exec $SEALED '$(command -v claude)' --setting-sources project --settings '{"respondToBashCommands": false, "spinnerTipsEnabled": false}' \
  --strict-mcp-config --mcp-config '$NEUTRAL/mcp.json' --model '$MODEL' \
  --permission-mode acceptEdits --allowedTools Bash mcp__dalan --disallowedTools $HIDDEN_TOOLS \
  --append-system-prompt 'Do not call these tools in this session: $HIDDEN_TOOLS.' "\$@"
EOF
chmod +x "$NEUTRAL/bin/claude"
# Claude Code offers a plugin, over the picture, when it finds a language server. Keep their folders off the session's PATH.
for tool in node npm npx; do ln -s "$(command -v "$tool")" "$NEUTRAL/bin/$tool"; done
SESSION_PATH=$NEUTRAL/bin
IFS=: read -ra folders <<< "$PATH"
for folder in "${folders[@]}"; do [ -x "$folder/typescript-language-server" ] || SESSION_PATH+=:$folder; done
printf "PS1='example \$ '\nPATH='%s'\n" "$SESSION_PATH" > "$NEUTRAL/rc"
# Keep Claude Code's own extras off the screen: the account, promotions, the list of other sessions.
QUIET=(-e IS_DEMO=1 -e CLAUDE_CODE_DISABLE_AGENT_VIEW=1 -e CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1)
[ -z "$BACKGROUND_AFTER_MS" ] || QUIET+=(-e CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS="$BACKGROUND_AFTER_MS")
t -f /dev/null new-session -d -s asker -x "$COLUMNS_PANE" -y "$ROWS_PANE" -c "$PROJECT" "${AS_YOU[@]}" -e COLORTERM=truecolor -e DISABLE_AUTOUPDATER=1 \
  -e ENABLE_CLAUDEAI_MCP_SERVERS=false "${QUIET[@]}" "env -u DALAN_HOME -u TMUX PATH='$SESSION_PATH' bash --rcfile '$NEUTRAL/rc' -i"
t set -g status off; t set -g default-terminal tmux-256color; t set -ga terminal-overrides ',*:Tc'
sleep 1
t pipe-pane -t asker "python3 '$HERE/stamp.py' '$TAKE/left.jsonl'"
t send-keys -t asker clear Enter; sleep .5
t send-keys -t asker claude Enter
wait_for() { # pattern, seconds, what
  for _ in $(seq $(($2 * 4))); do screen | grep -qE "$1" && return 0; sleep .25; done
  echo "gave up waiting: $3"; screen | tail -20; exit 1
}
wait_for 'Claude Code v|trust this folder' 40 'Claude Code to start'
sleep 1.5 # the question takes keys a moment after it shows
if screen | grep -q 'trust this folder'; then t send-keys -t asker Down; sleep .5; t send-keys -t asker Enter; fi
wait_for 'Claude Code v' 40 'Claude Code to be ready'; sleep 2.5
if screen | grep -qE '/passes|usage credits|limit reached|hit your limit'; then echo 'void take: Claude Code opened with a message about this account'; exit 1; fi

mark() { python3 -c 'import time; print(time.time())' > "$TAKE/$1"; }
say() { printf '%s' "$1" | grep -o . | while IFS= read -r c; do t send-keys -t asker -l -- "$c"; sleep "$2"; done; sleep .6; t send-keys -t asker Enter; }
if [ -n "$BEFORE_COMMAND" ]; then say "$BEFORE_COMMAND" .02; wait_for '✖|fail' 30 'the failing tests'; sleep 1.5; fi

node "$HERE/browser.mjs" record "$CAMERA" "$TAKE" > "$WORK/camera.log" 2>&1 &
CAMERA_PID=$!
for _ in $(seq 40); do [ -s "$TAKE/right.jsonl" ] && break; sleep .25; done
[ -s "$TAKE/right.jsonl" ] || { echo "the browser gives no picture; see $WORK/camera.log"; exit 1; }
mark start; sleep 2.5
mark typing; say "$SENTENCE" .02; mark sent; echo 'the job is asked for'

state=
for _ in $(seq 180); do state=$(python3 "$HERE/records.py" find "$TAKE" "${READ[@]}"); [ -n "$state" ] && break; screen >> "$TAKE/screens.txt"; sleep 1; done
[ -n "$state" ] || { echo 'void take: Claude Code sent no job to Dalan'; screen | tail -20; exit 1; }
sleep 1
if [ "$TYPE_IN_BROWSER" = 1 ]; then
  printf '%s' "$MUSE_LINE" > "$TAKE/type"
  for _ in $(seq 40); do { [ -e "$TAKE/typed" ] || [ -e "$TAKE/not-typed" ]; } && break; sleep .5; done
fi
if [ ! -e "$TAKE/typed" ]; then
  [ "$MODE" = real ] || { echo "the line was not typed in the stand-in page"; exit 1; }
  printf '\a>>> NOW type this to Muse: %s\n>>> then press Enter here\n' "$MUSE_LINE"; read -r _
fi
mark said

# The job has finished and Claude Code has been quiet for a while.
quiet=0; last=
for _ in $(seq "$LIMIT"); do
  sleep 1
  screen >> "$TAKE/screens.txt"
  now=$(screen | md5sum)
  if [ "$now" = "$last" ]; then quiet=$((quiet + 1)); else quiet=0; last=$now; fi
  [ "$state" = finished ] || { state=$(python3 "$HERE/records.py" find "$TAKE" "${READ[@]}"); quiet=0; } # quiet counts from the finish
  [ "$state" = finished ] && [ "$quiet" -ge 8 ] && ! screen | grep -qE 'esc to interrupt|MCP task' && break
done
[ "$state" = finished ] || { echo "void take: the job did not finish within $LIMIT s (state: $state)"; exit 1; }
if [ -n "$AFTER_COMMAND" ]; then say "$AFTER_COMMAND" .05; sleep 4; fi
mark end
screen | tee "$TAKE/left.txt"; screen >> "$TAKE/screens.txt"
touch "$TAKE/stop"; wait "$CAMERA_PID"; CAMERA_PID=

python3 "$HERE/records.py" collect "$TAKE" "${READ[@]}"
# A take counts only if one job came back completed, the tests pass now and were not changed, and Claude Code did not
# hand the work to a helper of its own.
( cd "$PROJECT" && npm test > "$TAKE/test.txt" 2>&1 ) || { echo 'void take: the tests do not pass'; exit 1; }
diff -r "$EXAMPLE/test" "$PROJECT/test" > /dev/null || { echo 'void take: the tests were changed'; exit 1; }
python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r["outcome"]=="completed" and r["jobs_in_take"]==1 else "void take: not one completed job")' "$TAKE/record.json"
if grep -qE '● *(Agent|Task|Explore|general-purpose)\(' "$TAKE/screens.txt"; then echo 'void take: Claude Code started a helper of its own'; exit 1; fi
if [ "$MODE" = real ]; then
  python3 -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r["real"] else "void take: " + "; ".join(r["why_not_real"]))' "$TAKE/record.json"
fi
python3 "$HERE/stamp.py" --text "$TAKE" > "$TAKE/words.txt"; cat "$TAKE/screens.txt" "$TAKE/words-right.txt" >> "$TAKE/words.txt"
# A notice about the account spoils a real take. A rehearsal goes on and says so.
if grep -qiE 'weekly ?limit|session ?limit|usage ?limit|you.?ve ?used ?[0-9]+ ?%|usage ?credits' "$TAKE/words.txt"; then
  [ "$MODE" = rehearsal ] || { echo 'void take: a notice about this account was on the screen'; exit 1; }
  echo 'warning: a notice about this account is in the picture; a real take with it would be void'
fi
if grep -niE "$(id -un)|$(hostname)|$(basename "${CLAUDE_CONFIG_DIR:-no-such-name}")|/home/|/Users/|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}|https?://[^ ]+/mcp${PRIVATE_WORDS:+|$PRIVATE_WORDS}" "$TAKE/words.txt"; then
  echo 'void take: a private name, address or path was on a screen'; exit 1
fi

REFUSAL="refus|rejected|pinned GitHub|missing_inputs|Error:|first (try|attempt)|(could|did) ?(not|n.t) (send|queue)"
python3 "$HERE/cuts.py" "$TAKE"
cp "$HERE/render.html" "$TOOL/"
OUT=${OUT:-$WORK/out}; mkdir -p "$OUT"
NAME=$([ "$MODE" = real ] && echo muse || echo rehearsal-muse)
for shape in wide phone; do node "$HERE/render.mjs" "$TAKE" "$WORK/$shape" "$TOOL" "$shape"; done
# Claude Code may first try a job that changes files, be refused, and then ask in text. That is expected, but a line
# about it in the end frame would be the first thing a reader asks about.
if grep -niE "$REFUSAL" "$TAKE"/end-*.txt; then
  [ "$MODE" = rehearsal ] || { echo 'void take: a line about a refused job is in the end frame; record again'; exit 1; }
  echo 'warning: a line about a refused job is in the end frame; a real take with it would be void'
fi
for shape in wide phone; do
  file=$NAME; width=1600
  [ "$shape" = wide ] || { file=$NAME-phone; width=960; }
  ffmpeg -v error -y -framerate 10 -i "$WORK/$shape/%04d.png" -vf "scale=$width:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" "$OUT/$file.gif"
  ffmpeg -v error -y -framerate 10 -i "$WORK/$shape/%04d.png" -vf "scale=$width:-2" -c:v libx264 -pix_fmt yuv420p "$OUT/$file.mp4"
  # A sheet of eight moments and the end frame, to look at before anything is published.
  frames=$(find "$WORK/$shape" -name '*.png' | wc -l)
  ffmpeg -v error -y -i "$WORK/$shape/%04d.png" -vf "select='not(mod(n,$(((frames + 7) / 8))))',scale=720:-2,tile=2x4:padding=8" -frames:v 1 -fps_mode vfr "$OUT/$file-sheet.png"
  cp "$WORK/$shape/$(printf '%04d' $((frames - 1))).png" "$OUT/$file-end.png"
done
ls -l "$OUT"
echo "Look at every picture before you publish: $WORK/wide and $WORK/phone. Remove $WORK afterwards."
