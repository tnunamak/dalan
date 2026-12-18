# Retry-stable T3 job results

JOB-RESULT delivery derives receiver IDs from `sha256(JSON.stringify([job_id, effect_id]))`. The job ID is the immutable request ID and the effect ID is the durable T3 outbox event ID. Epoch is not an input. The bridge sends both a deterministic command ID and message ID through `orchestration.dispatchCommand`; receiver command receipts therefore remain stable across fresh T3 auth and WebSocket sessions.

The adapter uses the `t3 auth session issue/revoke` commands, the local T3 runtime descriptor, the authenticated `/api/auth/websocket-ticket` endpoint, and the T3 orchestration WebSocket RPC. It imports no private `@bvdm/t3code-cli` modules. Tokens and tickets stay in memory and are not included in errors or output. The RPC request matches the installed CLI transport: `{_tag:"Request",id,tag:"orchestration.dispatchCommand",payload,headers:[]}` and the response is its matching `Exit` message. T3 requires protocol 2 and a loopback origin.

The bridge uses its supported T3 transport and the matching local `t3` auth command. Set `DALAN_T3_COMMAND` to that executable when it is not on the service's PATH. Set `T3CODE_HOME` for a non-default profile; the transport looks for a local runtime descriptor in `userdata` or `dev`.

By default, result delivery selects `steer_active` for the latest active run; if no active run exists, it selects `queue_after_active` when a queued run exists and `start_immediately` otherwise. The ordinary delivery path verifies the stored thread and environment binding before dispatch. The pinned receiver implementation does not reject a same-key payload mismatch, so the bridge relies on the immutable job/effect body staying unchanged.

## Acknowledge a result as its requester

After the result notice reaches your T3 thread, use the event ID in its `[dot-bridge event …]` marker. Fetch the exact report with `dalan get REQUEST_ID --json` and take the receipt ID from `report.receipt_id`. Use the bridge home that submitted the job.

```sh
dalan acknowledge-result REQUEST_ID --event EVENT_ID --receipt REPORT_RECEIPT_ID --json
```

The command returns the acknowledgment and its timestamp. If the reply is interrupted, repeat the same command with the same IDs. With `dalan get`, you can see the original event, delivery attempt, transport delivery, and requester acknowledgment separately.

## Focused mock check

From a source checkout installed with `npm ci`, run `node scripts/t3-result-delivery-test.mjs`; the npm package does not include this test script. The mock persists a receiver receipt, message, run and effect, drops the first response, then accepts a retry from a second transport session. It verifies one persisted effect and stable IDs, but it does not prove behavior against a real receiver.

## Owner-run live proof

Use a source checkout and an explicitly prepared empty scratch thread in the same running T3 profile as the supplied receiver database. The harness does not create a thread or start a provider. By default it opens only the supplied SQLite database read-only, verifies the explicit project and exact workspace root, checks the scratch thread is empty (or has the one exact deferred result on `--resume`), and prints the plan. A preview does not resolve a CLI, issue auth, or prove acceptance. Execution uses the supported local protocol and an explicitly named, matching `t3` auth executable.

Each of two result sends uses the real `dispatchT3Result` path, which creates a fresh auth and WebSocket session. Before and after each send, the harness opens the supplied database read-only and checks command receipt, stable message, thread run, and outbox counts. It requires one persisted receipt, message, and held run after the first send; no `provider-turn.start` outbox effect or running/starting run before or after either send; and identical scoped counts after the retry. The scratch thread is left held for owner review. The harness does not archive it or release the run.

```sh
T3CODE_HOME=/absolute/path/to/profile node scripts/t3-result-live-proof.mjs \
  --project-id PROJECT_ID \
  --environment-id ENVIRONMENT_ID \
  --database /absolute/path/to/statev2.sqlite \
  --thread-id SCRATCH_THREAD_ID \
  --repo-root /absolute/path/to/repository

T3CODE_HOME=/absolute/path/to/profile node scripts/t3-result-live-proof.mjs \
  --project-id PROJECT_ID \
  --environment-id ENVIRONMENT_ID \
  --database /absolute/path/to/statev2.sqlite \
  --thread-id SCRATCH_THREAD_ID \
  --repo-root /absolute/path/to/repository \
  --t3-command /absolute/path/to/t3 \
  --execute
```

The explicit `--t3-command` path prevents CLI fallback to `npx` or external network access. On failure, the script prints the current phase and scratch thread ID without printing credentials. Leave that thread held and inspect only its scoped receiver rows before any cleanup or release. This proof does not simulate a dropped response or restart the receiver. Receiver acceptance is not provider execution, a Codex idle wake, or proof of either route's installed qualification.

The running T3 server and auth command must match versions. A desktop server may differ from the standalone command on PATH; supply a matching local command wrapper when necessary. The proof reads the actual durable `orchestration_command_receipts` store (thread binding is its `aggregate_id`), alongside the V2 message/run/effect projections. Add `--resume` to the same scratch ID only after verifying that exactly one accepted effect with the same deterministic proof identity exists; the harness then proves replay without creating new messages or runs. It still requires zero provider-start effects.
