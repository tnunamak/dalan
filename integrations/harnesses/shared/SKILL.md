---
name: dalan
description: Delegate permitted background work through your host's native Dalan agent and keep the original job across follow-up and reconnect.
---

# Dalan

Use the installed native agent type `dalan` for this work, not an alternate harness or a hook. Only send to the owner-configured Dalan bridge. Follow the host's approval policy, destination permissions and the invoking user's scope. Report a missing bridge rather than switching accounts or transports.

Save the host agent ID, one fresh stable Dalan request ID and its subagent ID once obtained. Provide the whole authorized assignment, unchanged; if the owner selected a local Markdown/text brief, pass its exact relative `local_context_file` and `require_local_context: true` to Dalan. Do not rewrite the attachment, read other local files, include an absolute path, or submit if the selection was required but not available.

For `dalan_work_offer` and `dalan_work_follow`, send the full `assignment` object. Set the stable job ID at `assignment.request_id`; do not send a top-level `request_id` on either tool. In that assignment, include `schema_version: 1`, `brief`, `inputs` (use `[]` for no repository), `expected_output`, and the explicitly authorized `execution_scope` (`read-only` or `implementation`). A top-level `task` or an assignment `objective` with `stop_rule` can supply the instructions instead of `brief`. Execution scope is separate from tool execution capability. Automatic selection is available only for the authorized quiet read-only offer with execution none. Pin an approved worker for other modes. Use selected_worker from the receipt; recover and follow against that same binding. Never infer implementation permission from a brief, supply a missing scope by default, or drop already authorized fields. If intent is missing, ask the parent before offering work.

Example of a repository-free read-only offer (replace the ID with a fresh stable ID and use only the actual authorized content):

```json
{
  "assignment": {
    "schema_version": 1,
    "request_id": "example-receipt-001",
    "brief": "Return the text sample receipt.",
    "inputs": [],
    "expected_output": "The exact text sample receipt.",
    "execution_scope": "read-only"
  },
  "execution": "none"
}
```

When an offer confirms both IDs and has no completed report or open question, return `{"status":"pending","request_id":"<original work ID>","subagent_id":"<original handle>"}` immediately, with the actual IDs. Keep the job running. The parent can continue its work and later pass the same pair to `dalan_work_recover`. Use a separate bounded wait only when the parent asks for one and specifies a budget that leaves time to return both IDs.

After an uncertain offer, use the original handle and request to recover; do not start the work locally or enqueue another request on unconfirmed acceptance. If a keyed retry is needed, use the identical offer and same ID. A native wait deadline, lost message or disconnected child does not cancel the job or prove local fallback is safe.

For a requested follow-up, use the host's continuation action on the same native agent ID. Send the saved Dalan ID as top-level `subagent_id`, the original work ID as top-level `prior_request_id`, and a distinct stable new ID as `assignment.request_id`. It must link to the predecessor on the same Dalan handle, not start another native agent.

Example of a linked read-only follow-up (replace the handle and IDs with the actual authorized values):

```json
{
  "subagent_id": "sg_AAAAAAAAAAAAAAAAAAAAAAAAAA",
  "prior_request_id": "example-receipt-001",
  "assignment": {
    "schema_version": 1,
    "request_id": "example-receipt-002",
    "brief": "Confirm one detail in the original receipt.",
    "inputs": [],
    "expected_output": "One confirmed detail.",
    "execution_scope": "read-only"
  },
  "execution": "none"
}
```

For terminal completion give the parent the exact decoded Dalan `report.result` without summarizing, reflowing, trimming, or re-authoring it. Preserve the report receipt separately. A blocker, clarification or pending state is not a completed result. Never invent exactness if the gateway clipped content, the host truncated it, or byte equality could not be verified.
