#!/bin/bash
# Record the README film with Muse, on a Dalan that Muse is already connected to: DALAN_HOME=... muse.sh
# One real run: Claude Code hands the failing test to Muse as text. The right window repeats what Dalan reports about the job.
# With NOTE=rehearsal it stops after the run and draws no pictures.
set -eu
umask 022
: "${DALAN_HOME:?the home of the Dalan that Muse is connected to}"; export DALAN_HOME
HERE=$(cd "$(dirname "$0")" && pwd); ASSETS=$(dirname "$HERE")
WORK=${WORK:-/tmp/muse-film}; W=${W:-54}; H=${H:-22}; S=dalan-film-$$
export AGENT=Muse
t() { tmux -L "$S" "$@"; }
screen() { t capture-pane -p -t "$1"; }
wait_for() { for _ in $(seq $(($3 * 4))); do screen "$1" | grep -qE "$2" && return 0; sleep .25; done; echo "gave up waiting: $4"; screen "$1" | tail -20; exit 1; }
YOU=/tmp/you # your home folder under a neutral name
for name in "$YOU" "$YOU-claude" /tmp/shop; do [ ! -e "$name" ] && [ ! -L "$name" ] || { echo "$name exists; move it away first"; exit 1; }; done
ln -s "$HOME" "$YOU"; AS_YOU=(-e HOME="$YOU")
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then ln -s "$CLAUDE_CONFIG_DIR" "$YOU-claude"; AS_YOU+=(-e CLAUDE_CONFIG_DIR="$YOU-claude"); fi
finish() { t kill-server 2>/dev/null || true; sleep 3; rm -f /tmp/you /tmp/you-claude; }
trap finish EXIT
mkdir -p "$WORK/take" "$WORK/tool"
SHOP=/tmp/shop; cp -r "$ASSETS/example" "$SHOP"; git -C "$SHOP" init -q -b main; git -C "$SHOP" add -A
git -C "$SHOP" -c user.name=you -c user.email=you@example.com commit -qm 'A small cart'
printf '{"mcpServers":{"dalan":{"command":"%s","args":["mcp"],"env":{"DALAN_HOME":"%s"}}}}' "$(command -v dalan)" "$DALAN_HOME" > "$WORK/mcp.json"

t new-session -d -s asker -x "$W" -y "$H" "${AS_YOU[@]}" -e COLORTERM=truecolor -e DISABLE_AUTOUPDATER=1 "bash --norc"
t set -g status off; t set -g default-terminal tmux-256color; t set -ga terminal-overrides ',*:Tc'
t new-session -d -s helper -x "$W" -y "$H" -e DALAN_HOME="$DALAN_HOME" "bash --norc"
t pipe-pane -t asker "python3 '$HERE/stamp.py' '$WORK/take/left.jsonl'"
t send-keys -t asker "cd $SHOP; clear; claude --setting-sources project --strict-mcp-config --mcp-config '$WORK/mcp.json' --model '${MODEL:-sonnet}' --permission-mode acceptEdits --allowedTools Bash mcp__dalan" Enter
wait_for asker 'Claude Code|trust this folder' 40 'Claude Code to start'
for _ in $(seq 20); do
  screen asker | grep -q 'trust this folder' || break
  sleep .8; t send-keys -t asker Down; sleep .4
  if screen asker | grep -q '❯ Yes'; then t send-keys -t asker Enter; sleep .8; fi
done
wait_for asker 'Claude Code v' 40 'Claude Code to be ready'; sleep 2.5
t send-keys -t helper "clear; exec bash '$HERE/muse-view.sh' $(date -u +%Y-%m-%dT%H:%M:%SZ)" Enter
wait_for helper 'No job yet' 10 'the right window'
screen helper | python3 "$HERE/stamp.py" "$WORK/take/right.jsonl" --screen
t pipe-pane -t helper "python3 '$HERE/stamp.py' '$WORK/take/right-live.jsonl'"

mark() { python3 -c 'import time; print(time.time())' > "$WORK/take/$1"; }
mark start; sleep .5
printf '%s' "${SENTENCE:-npm test fails. Have Muse fix it with Dalan: send it the files as text. Put its fix in and run the tests. Answer in one line.}" | grep -o . |
  while IFS= read -r c; do t send-keys -t asker -l -- "$c"; sleep 0.045; done
sleep .8; t send-keys -t asker Enter; mark sent; echo 'the job is asked for'
for _ in $(seq "${LIMIT:-1500}"); do sleep 1; now=$(screen asker); case "$now" in *'still'*'running'*) ;; *'· done '*) break;; esac; done # Claude Code may wait in the background
sleep 4; mark end
screen asker | tee "$WORK/take/left.txt"; echo =====; screen helper | tee "$WORK/take/right.txt"
cat "$WORK/take/right-live.jsonl" >> "$WORK/take/right.jsonl"

( cd "$SHOP" && npm test > "$WORK/take/test.txt" 2>&1 ) || { echo 'void take: the tests do not pass'; exit 1; }
[ -z "$(git -C "$SHOP" status --short test)" ] || { echo 'void take: the tests were changed'; exit 1; }
grep -q 'Outcome: completed' "$WORK/take/right.txt" || { echo 'void take: Muse did not finish the job'; exit 1; }
if python3 "$HERE/stamp.py" --text "$WORK/take" | sed 's#@tnunamak/dalan##g' | grep -E "$(id -un)|$(hostname)|$(basename "${CLAUDE_CONFIG_DIR:-no-such-name}")|/home/|/Users/"; then
  echo 'void take: a private name or path was on a screen'; exit 1
fi
[ "${NOTE:-}" != rehearsal ] || exit 0
bash "$HERE/muse-draw.sh" "$WORK"
