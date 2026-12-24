#!/bin/bash
# Record Claude Code on the left and Muse's chat on the right. An agent runs this: the right half is a tab of the shared
# browser, which only the agent can drive. See CHECKLIST.md.
#   take.sh rehearsal FOLDER   a throwaway bridge, a stand-in worker and a stand-in page; every picture is marked
#   take.sh real FOLDER        your running trial (REAL_HOME) and the Muse chat
# Run it in the background with a FOLDER that does not exist yet. It says what it needs through `ask.py next FOLDER`.
set -eu
umask 022 # Dalan refuses to keep files below a folder that a group can write
HERE=$(cd "$(dirname "$0")" && pwd); CHECKOUT=$(cd "$HERE/../../.." && pwd)
EXAMPLE=$CHECKOUT/.github/readme/example # the project of the README's "Try it"
export MODE=${1:-}
WORK=${2:-}
case $MODE in rehearsal|real) ;; *) echo 'usage: take.sh rehearsal|real FOLDER'; exit 2;; esac
[ -n "$WORK" ] && [ ! -e "$WORK" ] || { echo 'usage: take.sh rehearsal|real FOLDER, with a FOLDER that does not exist yet'; exit 2; }
# An agent's own shell carries settings of its Dalan and its Claude Code. Neither may reach the take.
for name in $(env | grep -oE '^(DALAN_|T3CODE_|T3_|CLAUDE)[A-Z0-9_]*' || true); do case $name in DALAN_SPEC|CLAUDE_CONFIG_DIR) ;; *) unset "$name" ;; esac; done
. "$HERE/settings.sh"
old() { [ "$(printf '%s\n' "$NEED_VERSION" "$1" | sort -V | head -1)" != "$NEED_VERSION" ]; }
stop_old() { echo "stop: this recording needs Dalan $NEED_VERSION or later, and $1 is $2"; exit 1; }

mkdir -p "$WORK"; chmod 700 "$WORK" # raw pictures and logs: for this user only
WORK=$(cd "$WORK" && pwd); TAKE=$WORK/take; PORT=${PORT:-8971}; S=pair-$$
NEUTRAL=${NEUTRAL:-/tmp/pair}; YOU=$NEUTRAL/you; PROJECT=$NEUTRAL/example
TOOL=${TOOL:-$WORK/tool} # Dalan and the drawing libraries; set it to reuse them between takes
exec > >(tee "$WORK/log") 2>&1
tell() { python3 "$HERE/ask.py" say "$WORK" "$1"; }
ask() { python3 "$HERE/ask.py" ask "$WORK" "$1" "${2:-600}"; } # prints the agent's answer
t() { tmux -L "$S" "$@"; }
screen() { t capture-pane -p -t asker; }
BRIDGE_PID=; STANDIN_PID=; PAGE_PID=; MADE=; RECORDING=
finish() {
  status=$?
  local shells; shells=$(t list-panes -a -F '#{pane_pid}' 2>/dev/null) || true
  t kill-server 2>/dev/null || true
  for _ in $(seq 40); do kill -0 $shells 2>/dev/null || break; sleep .25; done
  [ -z "$STANDIN_PID" ] || kill "$STANDIN_PID" 2>/dev/null || true
  [ -z "$PAGE_PID" ] || kill "$PAGE_PID" 2>/dev/null || true
  [ -z "$BRIDGE_PID" ] || { kill "$BRIDGE_PID" 2>/dev/null; wait "$BRIDGE_PID" 2>/dev/null; } || true
  [ -z "$RECORDING" ] || tell "STOP THE RECORDING of the tab now (preview_recording_stop) and delete that video: the take ended before it was stopped."
  sleep 1; [ -z "$MADE" ] || mv "$NEUTRAL" "$WORK/neutral"
  tell "END: take.sh ended with status $status. $(grep -E '^(void take|stop|warning)' "$WORK/log" || true) The log is $WORK/log"
}
trap finish EXIT # from here on, the agent is always told how it ended
for need in tmux python3 ffmpeg ffprobe tesseract node claude npm; do command -v "$need" > /dev/null || { echo "missing: $need"; exit 1; }; done
[ ! -e "$NEUTRAL" ] || { echo "$NEUTRAL exists; move it away first"; exit 1; }
mkdir -p "$TAKE" "$TOOL"; chmod go-w "$WORK" "$TAKE" "$TOOL"; echo "working in $WORK"
mkdir -m 700 "$NEUTRAL"; MADE=1; mkdir -m 700 "$YOU" "$YOU/tmp" "$NEUTRAL/bin"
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
  mkdir "$WORK/page"; cp "$HERE/standin-page.html" "$WORK/page/index.html"; : > "$WORK/page/show"
  python3 -I -m http.server "$PAGE_PORT" --bind 127.0.0.1 --directory "$WORK/page" > "$WORK/page.log" 2>&1 &
  PAGE_PID=$!
  sleep 1; kill -0 "$PAGE_PID" 2>/dev/null || { echo "port $PAGE_PORT is taken; set PAGE_PORT"; exit 1; }
  STANDIN_NAME=$STANDIN_NAME STANDIN_PICKUP=$STANDIN_PICKUP STANDIN_WORK=$STANDIN_WORK STANDIN_PROMPTED=$WORK/muse-typed STANDIN_SHOW=$WORK/page/show \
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
  READ=("${BRIDGE[@]}" "$DALAN")
else
  BRIDGE_HOME=$REAL_HOME; READ=(env DALAN_HOME="$REAL_HOME" "$DALAN")
  trial=$("${READ[@]}" status --json | python3 -c 'import json,sys; print(json.load(sys.stdin).get("version", "unknown"))') ||
    { echo "no bridge answers in REAL_HOME=$REAL_HOME; is the trial running?"; exit 1; }
  ! old "$trial" || stop_old 'the running trial' "$trial"
fi

# Claude Code starts in an empty home folder with a neutral name. Only its sign-in comes from your own.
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

# The tab of the shared browser, first without a recording: nothing private may be in it.
if [ "$MODE" = rehearsal ]; then
  where="Open http://localhost:$PAGE_PORT/ in a new tab of the shared browser (profile default)."
else
  where="Show a new Muse chat ($MUSE_URL) in a tab of the shared browser (profile default), with only the connector Dalan Trial on for this chat if it lets you choose (leave every other connector as it is). Close the sidebar."
fi
for _ in 1 2 3 4 5; do
  read -r shot url <<< "$(ask "$where Resize it to freeform $RIGHT_SIZE. Then preview_snapshot with save=true, and LOOK at the picture: no other chat title, name, photo or address. Answer: <screenshotPath> <tab URL>")"
  python3 "$HERE/frames.py" words "$shot" > "$TAKE/words-page.txt" || { echo "stop: cannot read the screenshot $shot"; exit 1; }
  found=$(grep -niE "$(id -un)|$(hostname)|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}${PRIVATE_WORDS:+|$PRIVATE_WORDS}" "$TAKE/words-page.txt" || true)
  [ -n "$found" ] || break
  tell "NOT CLEAN, these words would void a take: $found. Close the sidebar, or set RIGHT_CROP."
done
[ -z "$found" ] || { echo 'void take: the browser tab still shows a private word'; exit 1; }
page_url=$url

if [ -n "$BEFORE_COMMAND" ]; then say "$BEFORE_COMMAND" .02; wait_for '✖|fail' 30 'the failing tests'; sleep 1.5; fi
RECORDING=1 # set before the question: an answer that never comes may still have started it
started_at=$(ask 'Start the recording of that tab (preview_recording_start). Answer: <startedAt>')
mark start; screen >> "$TAKE/screens.txt" # also what was on the screen before the start
sleep 2.5
mark typing; say "$SENTENCE" .02; mark sent; echo 'the job is asked for'

state=
for _ in $(seq 180); do state=$(python3 "$HERE/records.py" find "$TAKE" "${READ[@]}"); [ -n "$state" ] && break; screen >> "$TAKE/screens.txt"; sleep 1; done
[ -n "$state" ] || { echo 'void take: Claude Code sent no job to Dalan'; screen | tail -20; exit 1; }
sleep 1
ask "NOW type this into the chat of that tab and press Enter (preview_act type, then press Enter): $MUSE_LINE  -- then answer: typed" 120 > /dev/null
: > "$WORK/muse-typed"
mark said

# The job has finished and Claude Code has been quiet for a while.
quiet=0; last=
for _ in $(seq "$LIMIT"); do
  sleep 1
  screen >> "$TAKE/screens.txt"
  now=$(screen | md5sum)
  if [ "$now" = "$last" ]; then quiet=$((quiet + 1)); else quiet=0; last=$now; mark answered; fi # the last change is when the answer was there
  [ "$state" = finished ] || { state=$(python3 "$HERE/records.py" find "$TAKE" "${READ[@]}"); quiet=0; } # quiet counts from the finish
  [ "$state" = finished ] && [ "$quiet" -ge 8 ] && ! screen | grep -qE 'esc to interrupt|MCP task' && break
done
[ "$state" = finished ] || { echo "void take: the job did not finish within $LIMIT s (state: $state)"; exit 1; }
if [ -n "$AFTER_COMMAND" ]; then say "$AFTER_COMMAND" .05; sleep 4; fi
mark end
screen | tee "$TAKE/left.txt"; screen >> "$TAKE/screens.txt"
read -r video url <<< "$(ask 'Stop the recording (preview_recording_stop) and read the tab URL (preview_status). Answer: <video path> <URL>')"
printf '%s\n' "$video" > "$WORK/video"; RECORDING=
python3 -c 'import json,sys,urllib.parse as u; print(json.dumps(sorted({"%s://%s" % u.urlsplit(x)[:2] for x in sys.argv[1:]})))' "$page_url" "$url" > "$TAKE/pages.json"
python3 "$HERE/frames.py" take "$TAKE" "$video" "$started_at"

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
# The folder of an account can carry its name. The plain `.claude` names nobody, and as a pattern it is in every picture.
account=$(basename "${CLAUDE_CONFIG_DIR:-no-such-name}"); [ "$account" != .claude ] || account=no-such-name
if grep -niE "$(id -un)|$(hostname)|${account//./\\.}|/home/|/Users/|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}|https?://[^ ]+/mcp|trycloudflare${PRIVATE_WORDS:+|$PRIVATE_WORDS}" "$TAKE/words.txt"; then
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
echo "Look at every picture before you publish: $WORK/wide and $WORK/phone. Remove $WORK and $video afterwards."
tell "DONE: the pictures are in $OUT. LOOK at both end frames and both sheets."
