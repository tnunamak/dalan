#!/bin/bash
# The right window of the Muse recording: what Dalan reports about one job, again and again: muse-view.sh SINCE
# It waits for the first job about the example that was sent after SINCE (UTC), then repeats `dalan get`.
since=$1; id=; last=; tput civis
echo '$ dalan get JOB   (repeated)'; echo; echo 'No job yet.'
while :; do
  [ -n "$id" ] || id=$(dalan jobs --json --worker muse --since "$since" --limit 50 2>/dev/null | python3 -c '
import json, sys
def walk(x):
    if isinstance(x, dict):
        if x.get("created_at") and "applyCoupon" in json.dumps(x): yield x
        for v in x.values(): yield from walk(v)
    elif isinstance(x, list):
        for v in x: yield from walk(v)
print(next((j["request_id"] for j in walk(json.load(sys.stdin))), ""))')
  if [ -n "$id" ]; then
    # Left out: other jobs of this Dalan, the folder it is installed in, and how long it keeps a result.
    now=$(script -qec "dalan get $id --peek" /dev/null | tr -d '\r' | grep -vE '^(worker activity|Opened in a new|Work started: unknown|The result is kept|Next:|Full record|Use:|Result kept until)' | cat -s)
    case "$now" in "Job $id"*) ;; *) now=$last;; esac # a busy Dalan did not answer in time; ask again
    if [ "$now" != "$last" ]; then last=$now; clear; printf '$ dalan get %s\n\n%s\n' "$id" "$now" | fold -s -w "$(tput cols)" | head -n $(($(tput lines) - 1)); fi
  fi
  sleep 2
done
