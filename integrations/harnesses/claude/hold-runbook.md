# Measure a native Claude Code background hold

This is an operator-only acceptance check. It uses the packaged native
`dalan:dalan` child and an isolated bridge, with no connected worker and no
production profile. Do not start Claude or change the owner's account just to
run the offline fixture. Do not use this to imply native MCP Tasks wake.

In a socket-enabled test environment with an explicitly approved Claude
test profile, set `REPO` to the exact checkout. Run the following from your
operator shell. Keep its PID and clean up only that process and scratch home.

```sh
scratch=$(mktemp -d /tmp/dalan-claude-hold.XXXXXX)
chmod 700 "$scratch"
export DALAN_HOME="$scratch/bridge" DALAN_NO_FOLLOW=1
port=18799                    # choose an unused loopback port
bin="$REPO/bin/dalan.mjs"
node "$bin" init --legacy --public-url "http://127.0.0.1:$port"
env -i PATH="$PATH" HOME="$DALAN_HOME" DALAN_LOOPBACK=1 \
  DALAN_AUTH_MODE=builtin DALAN_PORT="$port" \
  node "$REPO/src/server.mjs" >"$scratch/bridge.log" 2>&1 &
bridge_pid=$!
trap 'kill "$bridge_pid" 2>/dev/null || :; wait "$bridge_pid" 2>/dev/null || :' EXIT
node "$bin" paths --json      # config and data must both point into $scratch
node "$bin" status --json     # stop if the isolated queued count is not zero
node "$REPO/integrations/harnesses/generate-claude.mjs" "$scratch/plugin" 120
```

Only in the copied `$scratch/plugin/.mcp.json`, pin command to the verified
absolute Dalan binary and set the server environment to the exact
`DALAN_HOME` above, with `DALAN_NO_FOLLOW=1`. Do not add a second MCP
server or edit installed settings. Start the owner's approved test client
from an otherwise empty scratch project with `--plugin-dir "$scratch/plugin"`;
confirm the picker shows `dalan:dalan`. Leave connector enrollment off.

Ask the parent to launch that native child once and offer one explicit
repository-free, read-only work order using execution none and the fixture
default worker, omitting the worker field. This scratch-only legacy profile can
queue the read-only offer without an approved hosted connector; it is not a
qualification for named-profile worker selection. Before the hold, retain the original request and durable subagent IDs
from the observed offer; verify one queued job in this scratch bridge. If no
authorized offer is accepted or the child cannot see the tools, stop and record
that as the first failure rather than switching destinations or making a
substitute job. Let the child wait on the same ID (120-second slices of the
released wrapper). Keep the parent available for independent work. Use a
prearranged 30-minute host observation window and record the parent's actual
native timeout, interruption or completion; do not mark a wall-clock timer as
a host-emitted result. A timed-out wait does not cancel the job.

Record sanitized metadata only: native launch with distinct parent/child IDs,
offer receipt with request/subagent IDs, wait starts/returns with original ID
and measured monotonic milliseconds, parent native terminal observation,
and separately observed usage/turns. A tool return or wait is not a new model
turn. Mark counter availability explicitly; never infer zero from lack of
telemetry. `hold-observation.mjs` reduces the documented event shapes shown in
the short fixture. Do not give it prompts, tool output, credentials or raw
transcripts. Re-read the original job after the terminal event to confirm it
was neither cancelled nor replaced. This queued/no-worker check can establish
wait economics and deadline behavior only; native exact result delivery and
same-handle SendMessage need a separate approved run with a real synthetic
finish.

Offline: `node --test integrations/harnesses/claude-contract.test.mjs`.
