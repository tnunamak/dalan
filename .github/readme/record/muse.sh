#!/bin/bash
# Record the terminal of the README picture, on a Dalan that Muse is already connected to: DALAN_HOME=... muse.sh
# One real run: the tests fail, Claude Code hands the job to Muse as text and puts the fix in, and the tests are run again.
# Muse's own window is photographed meanwhile (see README.md here). Then muse-draw.sh draws everything.
set -eu
umask 022
: "${DALAN_HOME:?the home of the Dalan that Muse is connected to}"; export DALAN_HOME
HERE=$(cd "$(dirname "$0")" && pwd); ASSETS=$(dirname "$HERE")
WORK=${WORK:-$HOME/.tmp/muse-film}; W=${W:-54}; H=${H:-20}; S=dalan-film-$$
t() { tmux -L "$S" "$@"; }
screen() { t capture-pane -p -t asker; }
wait_for() { for _ in $(seq $(($2 * 4))); do screen | grep -qE "$1" && return 0; sleep .25; done; echo "gave up waiting: $3"; screen; exit 1; }
type_in() { printf '%s' "$1" | grep -o . | while IFS= read -r c; do t send-keys -t asker -l -- "$c"; sleep 0.045; done; sleep .8; }
mark() { python3 -c 'import time; print(time.time())' > "$WORK/take/$1"; echo "$1 $(date +%T)"; }
YOU=/tmp/you # your home folder under a neutral name
for name in "$YOU" "$YOU-claude" /tmp/shop "$WORK/take"; do [ ! -e "$name" ] && [ ! -L "$name" ] || { echo "$name exists; move it away first"; exit 1; }; done
ln -s "$HOME" "$YOU"; AS_YOU=(-e HOME="$YOU")
if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then ln -s "$CLAUDE_CONFIG_DIR" "$YOU-claude"; AS_YOU+=(-e CLAUDE_CONFIG_DIR="$YOU-claude"); fi
finish() { t kill-session -t asker 2>/dev/null || true; sleep 3; rm -f /tmp/you /tmp/you-claude; }
trap finish EXIT
mkdir -p "$WORK/take"
SHOP=/tmp/shop; cp -r "$ASSETS/example" "$SHOP"; git -C "$SHOP" init -q -b main; git -C "$SHOP" add -A
git -C "$SHOP" -c user.name=you -c user.email=you@example.com commit -qm 'A small cart'
printf '{"mcpServers":{"dalan":{"command":"%s","args":["mcp"],"env":{"DALAN_HOME":"%s"}}}}' "$(command -v dalan)" "$DALAN_HOME" > "$WORK/mcp.json"

# The tests are run in a plain terminal, before and after. It is tall, so that the first lines stay on the screen.
run_tests() {
  t new-window -d -n "$1" "${AS_YOU[@]}" -e FORCE_COLOR=1 "bash --norc"; t resize-window -t "$1" -x "$W" -y 90
  t send-keys -t "$1" "cd $SHOP; PS1='~/shop \$ '; clear" Enter; sleep 1; t send-keys -t "$1" 'npm test' Enter; sleep 4
  t capture-pane -e -p -t "$1" > "$WORK/take/$1.ansi"
}
# The ANSI theme uses the 16 colours of the terminal, so one recording can be drawn dark and light.
printf '{"theme":"dark-ansi"}' > "$WORK/settings.json"
t new-session -d -s asker -x "$W" -y "$H" "${AS_YOU[@]}" -e FORCE_COLOR=1 -e DISABLE_AUTOUPDATER=1 "bash --norc"
t set -g status off; t set -g default-terminal tmux-256color
run_tests before
t send-keys -t asker "cd $SHOP; clear; claude --setting-sources project --settings '$WORK/settings.json' --strict-mcp-config --mcp-config '$WORK/mcp.json' --model '${MODEL:-sonnet}' --permission-mode acceptEdits --allowedTools Bash mcp__dalan" Enter
wait_for 'Claude Code|trust this folder' 40 'Claude Code to start'
for _ in $(seq 20); do
  screen | grep -q 'trust this folder' || break
  sleep .8; t send-keys -t asker Down; sleep .4
  if screen | grep -q '❯ Yes'; then t send-keys -t asker Enter; sleep .8; fi
done
wait_for 'Claude Code v' 40 'Claude Code to be ready'; sleep 2.5
t pipe-pane -t asker "python3 '$HERE/stamp.py' '$WORK/take/left.jsonl'"
t resize-window -t asker -x "$W" -y $((H + 1)); sleep .3; t resize-window -t asker -x "$W" -y "$H"; sleep 1 # Claude Code draws its whole screen again

mark start; type_in "${SENTENCE:-npm test fails. Have Muse fix it with Dalan. Send the files as text.}"; t send-keys -t asker Enter; mark sent
quiet=0; before=
for _ in $(seq "${LIMIT:-1500}"); do # Claude Code may wait in the background, so its last line alone does not count
  sleep 1; now=$(screen)
  if grep -q 'Math\.' "$SHOP/src/cart.js" && [ "$now" = "$before" ]; then quiet=$((quiet + 1)); else quiet=0; fi
  before=$now; [ "$quiet" -lt 6 ] || break
done
mark fixed; screen | tee "$WORK/take/left.txt"
run_tests after

( cd "$SHOP" && npm test > "$WORK/take/test.txt" 2>&1 ) || { echo 'void take: the tests do not pass'; exit 1; }
[ -z "$(git -C "$SHOP" status --short test)" ] || { echo 'void take: the tests were changed'; exit 1; }
if python3 "$HERE/stamp.py" --text "$WORK/take" | sed 's#@tnunamak/dalan##g' | grep -E "$(id -un)|$(hostname)|$(basename "${CLAUDE_CONFIG_DIR:-no-such-name}")|/home/|/Users/"; then
  echo 'void take: a private name or path was on a screen'; exit 1
fi
