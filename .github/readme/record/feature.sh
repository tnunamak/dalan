#!/bin/bash
# Record one normal request to Claude Code that goes to local and remote subagents: DALAN_HOME=... REPO=OWNER/NAME feature.sh "REQUEST"
# It needs a Dalan with a remote worker that takes jobs by itself and may use REPO. Nothing in the request names Dalan or an agent.
set -eu
umask 022
: "${DALAN_HOME:?the home of the Dalan that the remote worker is connected to}" "${REPO:?a public repository the worker may use}"; export DALAN_HOME
SENTENCE=${1:?the request}
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../.." && pwd)
WORK=${WORK:-$HOME/.tmp/feature-film}; W=${W:-56}; H=${H:-22}; S=dalan-film-$$
if grep -qiE 'dalan|muse|chatgpt|duet|remote' <<< "$SENTENCE"; then echo 'the request must not name Dalan or an agent'; exit 1; fi
t() { tmux -L "$S" "$@"; }
screen() { t capture-pane -p -t asker; }
mark() { python3 -c 'import time; print(time.time())' > "$WORK/take/$1"; echo "$1 $(date +%T)"; }
wait_for() { for _ in $(seq $(($2 * 4))); do screen | grep -qE "$1" && return 0; sleep .25; done; echo "gave up waiting: $3"; screen; exit 1; }
YOU=/tmp/you; SHOP=/tmp/$(basename "$REPO") # neutral names, because the agents show paths
for name in "$YOU" "$YOU-claude" /tmp/work "$SHOP" "$WORK/take"; do [ ! -e "$name" ] && [ ! -L "$name" ] || { echo "$name exists; move it away first"; exit 1; }; done
ln -s "$HOME" "$YOU"; mkdir -p /tmp/work; AS_YOU=(-e HOME="$YOU" -e TMPDIR=/tmp/work -e TMP=/tmp/work -e TEMP=/tmp/work -e CLAUDE_CODE_TMPDIR=/tmp/work)
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then ln -s "$CLAUDE_CONFIG_DIR" "$YOU-claude"; AS_YOU+=(-e CLAUDE_CONFIG_DIR="$YOU-claude"); fi
finish() { t kill-session -t asker 2>/dev/null || true; sleep 3; rm -f /tmp/you /tmp/you-claude; rm -rf /tmp/work; }
trap finish EXIT
mkdir -p "$WORK/take"; git clone -q "https://github.com/$REPO" "$SHOP"
( cd "$SHOP" && if [ -f package.json ]; then npm install --silent --no-audit --no-fund; fi )
printf '{"theme":"dark-ansi"}' > "$WORK/settings.json" # the 16 colours of the terminal, so one take can be drawn dark and light
t new-session -d -s asker -x "$W" -y "$H" "${AS_YOU[@]}" -e DISABLE_AUTOUPDATER=1 -e ENABLE_CLAUDEAI_MCP_SERVERS=false "bash --norc"
t set -g status off; t set -g default-terminal tmux-256color
t send-keys -t asker "cd $SHOP; clear; claude --no-chrome --setting-sources project --settings '$WORK/settings.json' --plugin-dir '$ROOT/integrations/harnesses/claude' --permission-mode acceptEdits --allowedTools Bash Agent mcp__plugin_dalan_dalan --disallowedTools mcp__plugin_dalan_dalan__dalan_inbox" Enter
wait_for 'Claude Code|trust this folder' 40 'Claude Code to start'
for _ in $(seq 20); do
  screen | grep -q 'trust this folder' || break
  sleep .8; t send-keys -t asker Down; sleep .4
  if screen | grep -q '❯ Yes'; then t send-keys -t asker Enter; sleep .8; fi
done
wait_for 'Claude Code v' 40 'Claude Code to be ready'; sleep 2.5
t pipe-pane -t asker "python3 '$HERE/stamp.py' '$WORK/take/left.jsonl'"
t resize-window -t asker -x "$W" -y $((H + 1)); sleep .3; t resize-window -t asker -x "$W" -y "$H"; sleep 1 # Claude Code draws its whole screen again
mark start; printf '%s' "$SENTENCE" | grep -o . | while IFS= read -r c; do t send-keys -t asker -l -- "$c"; sleep 0.045; done
sleep .8; t send-keys -t asker Enter; mark sent
quiet=0; before=; out=; idle=; back=
for _ in $(seq "${LIMIT:-1500}"); do # over when nothing has moved for 20 s; a running agent keeps its clock moving
  sleep 1; now=$(screen)
  if [ -z "$out" ]; then if grep -q '◯ dalan:dalan' <<< "$now"; then mark out; out=1; fi
  elif [ -z "$back" ] && ! grep -q 'dalan:dalan .* tokens' <<< "$now"; then mark back; back=1
  elif [ -z "$idle" ] && [ -z "$back" ] && grep -q 'Waiting for .* background' <<< "$now"; then mark idle; idle=1; fi
  if [ "$now" = "$before" ]; then quiet=$((quiet + 1)); else quiet=0; fi
  before=$now; [ "$quiet" -lt 20 ] || break
done
mark end; [ -n "$back" ] || { echo 'void take: no work went to a remote subagent, or it did not come back'; exit 1; }
screen | tee "$WORK/take/left.txt"
[ -n "$(git -C "$SHOP" status --short)" ] || { echo 'void take: nothing was changed'; exit 1; }
( cd "$SHOP" && npm test > "$WORK/take/test.txt" 2>&1 ) || { echo 'void take: the tests do not pass'; exit 1; }
if python3 "$HERE/stamp.py" --text "$WORK/take" | sed 's#@tnunamak/dalan##g' | grep -E "$(id -un)|$(hostname)|$(basename "${CLAUDE_CONFIG_DIR:-no-such-name}")|/home/|/Users/"; then
  echo 'void take: a private name or path was on a screen'; exit 1
fi
# The last picture: a plain terminal in the same folder, with the changed files and the end of the tests.
t new-session -d -s after -x "$W" -y "$H" "${AS_YOU[@]}" -e PS1="~/$(basename "$SHOP") \$ " -c "$SHOP" "bash --norc"; sleep 1
t send-keys -t after clear Enter; sleep .5; t send-keys -t after "git add . && git status --short" Enter; sleep 1
t send-keys -t after "npm test --silent | tail -n 6" Enter
for _ in $(seq 60); do sleep 1; t capture-pane -p -t after | grep -q 'passing' && break; done; sleep 1
t capture-pane -pe -t after > "$WORK/take/after.ansi"; t kill-session -t after; cat "$WORK/take/after.ansi"
if grep -E "$(id -un)|$(hostname)|/home/|/Users/" "$WORK/take/after.ansi"; then echo 'void take: a private name or path was in the last picture'; exit 1; fi
# The other workers of this Dalan are nobody's business either. SHOW names the one that may be seen.
others=$(dalan worker list --json | python3 -c 'import json,re,sys; print("|".join(re.escape(w["worker"]) for w in json.load(sys.stdin)["workers"] if w["worker"] != sys.argv[1]))' "${SHOW:-}")
if [ -n "$others" ] && python3 "$HERE/stamp.py" --text "$WORK/take" | grep -iwE "$others"; then echo 'void take: another worker was on a screen'; exit 1; fi
echo "Look at the take before you draw it: did a dalan:dalan agent and a local one run side by side, and did the remote change come back? $WORK/take"
