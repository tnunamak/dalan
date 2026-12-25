# Qualify the existing interactive Claude Code requester

A requester can leave a remote job running, do something useful locally, then reopen the original result and send a linked follow-up without starting a duplicate. Run this only on the release operator's explicitly authorized interactive installation and an approved test worker. This is an opt-in test, not a new MCP setup, deployment or provider wake.

1. Record the installed requester version and Dalan version, the local MCP route name, and whether its existing configuration points to the approved Dalan home. Confirm without submitting:

   ```sh
   dalan --version
   printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | DALAN_TOOLS=full dalan mcp |
     jq -e '[.result.tools[].name] as $t | ["dalan_work_offer","dalan_work_recover","dalan_work_follow"] - $t == []'
   ```

   In the already-open Claude Code session, confirm the same tools are actually discoverable on the existing server. A local CLI list is not evidence that the requester can invoke it. Stop if the server differs or the tools are absent. Do not add a server, change a config, or use an alternate credential.
2. Use one nonsensitive Markdown file named `qualification.md` in the requester process's operator-configured `DALAN_REQUESTER_CONTEXT_ROOT`. Put one inert observation and an unmistakable sentence to quote in it. Identify the file's SHA-256 locally and keep the exact file unchanged for retry. Do not include its absolute path in the prompt or record.
3. In the interactive session, invoke `dalan_work_offer` once with `local_context_file: "qualification.md"`, `require_local_context: true`, and an ordinary repo-less read-only assignment with a fresh `request_id` (save it before sending), `schema_version: 1`, `inputs: []`, `execution_scope: "read-only"`, a literal brief asking for a one-sentence summary and the exact fixture sentence, and `expected_output: "one summary and one exact quotation"`. Keep the returned `subagent_id` and matching `request_id`. A queued offer or free lane is not a worker start.
4. While it is pending, ask the same requester to prepare a local acceptance checklist and record that independent output and its timestamp. No second offer. Reopen/reconnect via the installed host's normal supported UI (do not assume a host restart capability). Then call `dalan_work_recover` with both IDs. Record original report receipt, exact result SHA-256 and relevant artifact IDs, not private content. Check the quoted fixture sentence and compare the exact report receipt and digest to the original owner-side observation. If a first reply was lost, recover under the original ID; never mint another ID to replay an uncertain offer.
5. Have the requester explicitly use the recovered answer to fill the checklist, noting the specific useful detail and marking any mismatch. Then `dalan_work_follow` on the same `subagent_id` with `prior_request_id` set to the original job, a distinct new assignment ID, and a literal brief asking for one revision using that detail. Confirm original and follow-up IDs in `dalan_work_recover` history. This checks requester use separately from transport, polling/reconnect, and worker result quality.

Capture outcome per step as passed, refused, or not observed; record the exact installed versions and IDs. Keep an owner-socket test, real interactive result consumption and native host resume as different evidence. Stop on unexpectedly missing permissions or an unconfirmed operation. Never attach unpublished source or use standing publication in this exercise.

Before that human-approved test, this dry run checks framing without a connection:

```sh
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
const line=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})+'\n';
assert.equal(line.split('\n').filter(Boolean).length,1);
assert.equal(JSON.parse(line).method,'tools/list');
console.log('PASS inert discovery framing; no Claude process or bridge contacted');
NODE
```
