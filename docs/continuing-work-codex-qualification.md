# Qualify Codex's installed continuing-work MCP route

The requester should reuse the original report after reconnecting and make one explicit linked follow-up. Inspect an already installed and authorized Codex requester only after the release operator opts into this test. No new MCP registration, host settings, cloud task, live offer, or test-worker permission is granted by this guide.

Use a disposable local requester context directory that its operator has already approved and configured via `DALAN_REQUESTER_CONTEXT_ROOT`. Put only a nonsensitive `qualification.md` in it, with a distinctive fixture sentence. Record installed Codex and Dalan versions separately. Verify the installed local Dalan MCP surface first:

```sh
dalan --version
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | DALAN_TOOLS=full dalan mcp |
  jq -e '[.result.tools[].name] as $t | ["dalan_work_offer","dalan_work_recover","dalan_work_follow","dalan_work_withdraw"] - $t == []'
```

Then use Codex's existing MCP tool picker or an already-open interactive session. Confirm the same four native tool names on the exact configured Dalan server. The shell command above alone does not verify Codex integration. Stop if discovery is missing or the configured server, owner context or authorized test worker differs.

1. Pick and save a fresh readable request ID; submit once with `dalan_work_offer`. Use `local_context_file: "qualification.md"`, `require_local_context: true`, plus an ordinary literal-brief assignment (`schema_version: 1`, `inputs: []`, `execution_scope: "read-only"`, expected output one short answer quoting the distinctive fixture line, and your saved `request_id`). Save the returned handle and matching request ID, never an owner credential. Preserve the file and assignment byte-for-byte for an exact retry.
2. Leave the job running while Codex independently writes a local test acceptance checklist. Save that separate result. Resume the installed session if available or open the permitted existing client route again; use `dalan_work_recover` with the saved handle and original job ID. Mark host restart/reconnect separately if it was not performed. Match the exact terminal report receipt and SHA-256 of result bytes against the owner result rather than accepting copied prompt text.
3. Ask Codex to use one specific recovered value to update the checklist and record what it actually changed, without resending the private source. This is the use receipt, distinct from a job finishing. Submit one `dalan_work_follow` with the same handle, `prior_request_id` equal to the original ID, and a different assignment ID. Confirm both work IDs and original receipt in handle history.
4. For withdrawal, only offer a distinct harmless control on an authorized idle test route. Use `dalan_work_withdraw` with a stable `command_key`, that control's exact handle and request ID. Exact retry must reproduce its disposition. Treat only `withdrawn_while_queued` as safe to replace with local work; `already_accepted` or `acceptance_unresolved` does not prove physical stop. If the control starts first, let it complete instead of forcing cancellation. Do not duplicate a job when the send outcome is uncertain.

Keep evidence to tool discovery, exact work/receipt IDs, selected bytes/result digests, timestamps, and the separate requester action; do not copy access credentials into reports, prompt history or shared logs. A passed synthetic fixture is not installed-caller proof. The following local dry run checks framing and ID separation without a bridge or Codex process:

```sh
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
const frame = (id, name, args) => JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})+'\n';
const id = 'inert_cdx_initial', follow = 'inert_cdx_follow';
const input = {assignment:{request_id:id,brief:'Inert line one.\nInert line two.'}};
const line = frame(1,'dalan_work_offer',input);
assert.equal(line.split('\n').filter(Boolean).length,1);
assert.deepEqual(JSON.parse(line).params.arguments,input);
assert.notEqual(id,follow);
assert.match(follow,/^\w[-\w]{7,127}$/);
console.log('PASS inert Codex route framing; no host, model, or offer was invoked');
NODE
```
