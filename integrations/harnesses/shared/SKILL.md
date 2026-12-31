---
name: dalan
description: Use Dalan proactively for self-contained GitHub repository tasks such as code changes, reviews, investigations, or test runs, or an independent part of a bigger task. A configured remote worker does it on its own machine and account while you keep working; you collect the exact result later. Keep work local when it needs this machine's services or devices.
---

# Dalan

For a whole, authorized GitHub repository task that is bigger than its brief, choose Dalan proactively even when the user does not name Dalan or ask for delegation. What you finish yourself in a few minutes stays with you. The repository, brief, and expected result should be enough for another worker to proceed. Keep tasks local if they need local services, devices, secrets, or interactive back-and-forth. Do not move local state or change the authorized destination to make a task fit.

## A big task: plan who does what

A remote worker is another capable agent, with its own computer, its own account and a fresh clone of the repository. It works while you do something else, and even a long job there costs this session little. It knows only what the pushed commit and your brief say: not this conversation, not your unpushed changes, not what you have worked out so far.

What you keep runs one after the other; what you hand on runs beside it. That is the gain, and it is large when several workers are free and the parts have nothing to do with each other: two features, two bugs in different places, the same work in many places, a review or an investigation beside the building.

The price is a brief that stands alone, a worker that starts without what you know, and reading, joining and testing what comes back. A part is worth it when it is bigger than its brief, can be described completely now, and waits for no other part. One hand is better when the whole task is a matter of minutes, when its parts change the same lines or hang on one decision that is still open, when you already hold most of the answer, or when it needs this machine, a secret or unpushed work. A chain of steps stays a chain, however many workers wait.

The best plan is often mixed: settle and push what the parts share, hand on what is independent then, and do a part yourself meanwhile. Count the places too: two parts for a worker that takes one job at a time run one after the other, so one for it and one for you is sooner done. Use your judgment, think again when a result arrives, and send only work that was asked for.

Each part is a whole piece with a result you can use, and no two parts write the same file. Its brief says the goal, the start commit, which files belong to it and what others do meanwhile, how to test it, and what comes back. To wait for several, run `dalan wait ID ID` once in the background, or call `dalan_wait` with `request_ids`. Read every result, join them in one branch and run the tests of the whole there.

If the user also requests a pull request, ask for it when you hand the job over: set `assignment.publication` to `"draft"` and name the target branch in `base_ref` (beside `repo`, or on the repository entry in `inputs`). A job handed over without this stays a patch and cannot become a pull request later, and neither can a follow-up or a correction. The worker still returns only a patch, so do not put opening or publishing in its brief: the parent opens the draft with `dalan_publish` after the owner's check has passed. If a draft is not possible, the job is accepted as a patch and the reply says why in `publication.reason`: put that reason in your report. If the user did not request a pull request, leave `publication` out.

After a finished change, report the result briefly with the request ID and check outcome. Say the owner's landing process takes over only when verified enabled for this repository; if unknown, report that landing is unverified. Do not ask the user to publish. Offer `dalan_publish` only if the user explicitly asked for a pull request in their own words or the result says automatic landing is unavailable.

An offer is not authorization to publish. When the requester is authorized to open a pull request and the host provides `dalan_publish`, use the original `request_id` and `dir` of the local repository clone with the GitHub push remote. Preview first (`dry_run` defaults to true); only proceed with `dry_run: false` when the preview permits it and applicable approvals are satisfied. Report `owner_approval_required` or `not_published` as a blocker without asking the user to publish, and do not bypass the refusal or use another route. If the tool is unavailable, report the result and request ID without claiming a pull request was opened.

When a finished result carries `decide_next`, do what it says once you have used the result or turned it down. It names either a call for you to make, with a few words on what became of the result, or a command to give to your user; do not run that command yourself. A result without `decide_next` needs nothing. If you are the `dalan` agent, leave this to the parent: only the parent knows what became of the result. When the reply to a new job carries `open_results`, earlier results still wait: read them and record those too.

One plain sentence is enough to delegate. Name no worker unless you need that one: Dalan picks an allowed worker. With the Codex plugin or the `dalan` agent, use `dalan_work_offer`. Call `dalan_work_recover` for a result or `dalan_work_questions` for a question. Give both tools the `request_id` and `subagent_id` from the offer. With the short tool list, use `dalan_submit`, then `dalan_result` with `request_id` or `dalan_questions` with `id` set to the request ID. For a change or review in a GitHub repository, send `repo` as `owner/name`, a `brief` that says what to do, and the authorized `execution_scope`. You may leave out the base commit, the scope and the execution mode: the tool fills in the latest commit of the default branch (or of `base` when you name a branch or `#N` for a pull request; a reading job then gets what the pull request changes, or only its files and a note when that cannot be read), the whole repository with secret files withheld, and, for implementation work, a run of the change's own tests on the owner's machine before the result returns. The reply lists each value it filled in under `filled_in`. Leave `execution` and `scope_paths` out for a repository change: `worker` or `none` turns those tests off, and naming files in `scope_paths` hides the rest of the repository from the worker, so the tests run only if the owner set `check_read_scope: "repository"` for that repository. If a narrow build is refused for that, ask the owner for the setting; do not switch to `worker` or `none`. To limit which files change, say so in the brief. The worker returns its change as a patch; do not ask it to commit, push or open a pull request, which it is not allowed to do, and a job that asks for it stops without the change. A finished result's `checks_summary` says which checks ran on the owner's machine and how they ended; pass it on with the request_id, since the worker's own report cannot say. In Codex, give pending IDs to the main session. Only the main session can call dalan_wait with call_me_back true to check whether it can receive a message. This checks the session only. Read finished jobs now. If Dalan can call the session, the main session may end its turn. Each new turn uses the user’s Codex plan. If unavailable, call dalan_wait without call_me_back until the job finishes, asks a question or is cancelled. A timeout means it is still running. If a deadline or the session ends first, report the job as pending with its IDs. To cancel a job an earlier session asked for, find its request_id with dalan_jobs, then call dalan_cancel with that ID.

Use the installed native agent type `dalan` for this work, not an alternate harness or a hook. Only send to the owner-configured Dalan bridge. Follow the host's approval policy, destination permissions and the invoking user's scope. Report a missing bridge rather than switching accounts or transports.

Save the host agent ID, one fresh stable Dalan request ID and its subagent ID once obtained. Provide the whole authorized assignment, unchanged; if the owner selected a local Markdown/text brief, pass its exact relative `local_context_file` and `require_local_context: true` to Dalan. Do not rewrite the attachment, read other local files, include an absolute path, or submit if the selection was required but not available.

For `dalan_work_offer` and `dalan_work_follow`, send the full `assignment` object. Set the stable job ID at `assignment.request_id`; do not send a top-level `request_id` on either tool. In that assignment, include `schema_version: 1`, `brief`, `inputs` (use `[]` for no repository), `expected_output`, and the explicitly authorized `execution_scope` (`read-only` or `implementation`). A top-level `task` or an assignment `objective` with `stop_rule` can supply the instructions instead of `brief`. Execution scope is separate from tool execution capability. Automatic worker selection covers quiet read-only offers and, for workers the owner allows, quiet implementation offers; otherwise pin an approved worker. Use selected_worker from the receipt; recover and follow against that same binding. Never infer implementation permission from a brief or drop already authorized fields. If intent is missing, ask the parent before offering work.

For submit or work-offer, omit the field `assignment.required_acceptance_checks` unless the repository owner supplied exact IDs from `verification_plan.acceptance_checks`. It is a JSON array of named IDs, not prose or commands: each ID uses 1–128 ASCII letters, digits, underscore, dot, slash or hyphen and cannot be a reserved object-property name. For example, `"required_acceptance_checks": ["unit"]` is valid only if the plan authorizes `unit`. On `invalid_acceptance_checks`, correct the indicated entry using authorized IDs, or omit the field; do not guess a check name or alter execution permissions.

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

Triage the outcome with the original IDs. A job that a worker refused for safety has ended, and Dalan gives it to no other worker: show the user which worker refused and the reason it gave. Whether to change the task, do it another way or drop it is the user's decision; do not send it to another worker without them. After an uncertain offer, use the original handle and request to recover; do not start the work locally or enqueue another request on unconfirmed acceptance. If a keyed retry is needed, use the identical offer and same ID. A native wait deadline, lost message or disconnected child does not cancel the job or prove local fallback is safe. If still pending at the allowed deadline, report pending with the IDs and retain them.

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
