---
name: dalan
description: Hand a whole task (investigation, build, review, test run) to a configured remote worker, which runs it on its own machine and costs no paid quota. Use it for work that does not need this machine's local services or devices. You keep working and collect the exact result later.
---

# Dalan

One plain sentence is enough to delegate. For a change or review in a GitHub repository, send `repo` as `owner/name`, a `brief` that says what to do, and the authorized `execution_scope`. You may leave out the base commit, the scope and the execution mode: the tool fills in the latest commit of the default branch (or of `base` when you name a branch or `#N` for a pull request's head), the whole repository with secret files withheld, and, for implementation work, a run of the change's own tests on the owner's machine before the result returns. The reply lists each value it filled in under `filled_in`. Leave `execution` and `scope_paths` out for a repository change: `worker` or `none` turns those tests off, and naming files in `scope_paths` hides the rest of the repository from the worker and turns the tests off too. To limit which files change, say so in the brief. The worker returns its change for the owner to land; do not ask it to commit, push or open a pull request, which it is not allowed to do, and a job that asks for it stops without the change. A finished result's `checks_summary` says which checks ran on the owner's machine and how they ended; pass it on, since the worker's own report cannot say. Keep calling dalan_wait until the job finishes, asks a question or is cancelled; a wait that returns timeout means it is still running, and the session ends with the job unreported only when the person set a deadline. To cancel a job, including one an earlier session asked for, find its request_id with dalan_jobs and call dalan_cancel.

Use the installed native agent type `dalan` for this work, not an alternate harness or a hook. Only send to the owner-configured Dalan bridge. Follow the host's approval policy, destination permissions and the invoking user's scope. Report a missing bridge rather than switching accounts or transports.

Save the host agent ID, one fresh stable Dalan request ID and its subagent ID once obtained. Provide the whole authorized assignment, unchanged; if the owner selected a local Markdown/text brief, pass its exact relative `local_context_file` and `require_local_context: true` to Dalan. Do not rewrite the attachment, read other local files, include an absolute path, or submit if the selection was required but not available.

For `dalan_work_offer` and `dalan_work_follow`, send the full `assignment` object. Set the stable job ID at `assignment.request_id`; do not send a top-level `request_id` on either tool. In that assignment, include `schema_version: 1`, `brief`, `inputs` (use `[]` for no repository), `expected_output`, and the explicitly authorized `execution_scope` (`read-only` or `implementation`). A top-level `task` or an assignment `objective` with `stop_rule` can supply the instructions instead of `brief`. Execution scope is separate from tool execution capability. Automatic worker selection covers quiet read-only offers and, for workers the owner allows, quiet implementation offers; otherwise pin an approved worker. Use selected_worker from the receipt; recover and follow against that same binding. Never infer implementation permission from a brief or drop already authorized fields. If intent is missing, ask the parent before offering work.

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

Triage the outcome with the original IDs. After an uncertain offer, use the original handle and request to recover; do not start the work locally or enqueue another request on unconfirmed acceptance. If a keyed retry is needed, use the identical offer and same ID. A native wait deadline, lost message or disconnected child does not cancel the job or prove local fallback is safe. If still pending at the allowed deadline, report pending with the IDs and retain them.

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
