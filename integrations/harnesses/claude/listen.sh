#!/bin/sh
# Keep the read end open across probes and bridge restarts. The hook alone holds fd 4,
# so a probe closing without writing cannot make read see an early end of file.
[ -z "${DALAN_WORKER_RUN:-}${T3CODE_THREAD_ID:-}" ] || exit 0
pipe=$(dalan listen --claude-hook "$$" 2>/dev/null) || exit 0
[ -p "$pipe" ] || exit 0
exec 3< "$pipe"
exec 4> "$pipe"
if IFS= read -r line <&3 && [ -n "$line" ]; then
  printf '%s\n' "$line" >&2
  exit 2
fi
exit 0
