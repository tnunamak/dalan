# A finished job says who checked its change: the owner's host, the repository's CI, or nobody (design, 12-14)

## Problem
A requester cannot tell whether a finished job's change was checked. In the 7 days to 12-14, all 3,837 delegated results were `not_run`; 68% because `owner_plan_not_recorded`. The bridge's own verifier needs an owner verification plan frozen at submit, and almost no job has one. The second verifier, `src/integrator.mjs`, has no caller. `dalan get` does not show verification at all, and a published draft pull request lists "Worker-reported exit codes" with no trust label (`src/patch-apply.mjs#materialize`). Most repositories already have the check the owner trusts: their own CI on pull requests. Dalan never reads it.

## Decision
Read the forge's checks for the exact commit Dalan published, on demand, on the requester's machine. Show one answer for every finished job, with a trust label that only the code reading that source can set.

1. When `dalan materialize` (CLI, ACP adapter, or an MCP publish that calls it) confirms a draft pull request, it appends one line to `materialize-audit.jsonl` next to the owner's `materialize.json`: job, repository, sealed patch digest, branch, pull request URL and the head SHA it verified on the forge. This is the publication binding. The line format matches the audit log of PR 945, so the two converge on one file.
2. `dalan get` (and so `dalan_result`) and `dalan wait` (and so `dalan_wait`) add `verification_evidence` to a finished job. For a published job they read `GET repos/OWNER/REPO/commits/SHA/check-runs` and `.../commits/SHA/status` with the requester's `gh`, for the recorded head SHA only. A run whose `head_sha` differs is ignored.
3. The answer has one label:
   - `bridge_verified`: the bridge ran the owner's frozen plan on the sealed candidate (`delegated_result.verification` passed or failed; issuer `bridge_finish`).
   - `forge_ci`: the forge's check runs and commit statuses on the published head SHA (passed, failed or pending), with the pull request URL and each check's name, conclusion and link.
   - `not_run`: nothing independent checked it. Each reason comes with its fix, for example `owner_plan_not_recorded` ("publish it so the repository's CI checks it: `dalan materialize ID --dir CHECKOUT`; or `dalan checks enable OWNER/REPO` and a `verification_plan`"), `not_published`, `forge_ci_none`, `forge_ci_unreadable`.
   - `worker_attested`: the worker's own exit codes. Always a separate entry, never the answer to "was it checked".
4. A forge result is never stored as `bridge_verified`; bridge evidence keeps coming only from `src/delegated-result-fields.mjs#deriveResultFields`. If both exist, both are shown; the answer prefers `bridge_verified`.
5. The draft pull request body now says "Worker-reported exit codes (worker_attested, not checked by Dalan)" and states Dalan's own verification at publication, so a reviewer on the forge sees the same labels.

## Prior art
- GitHub Copilot cloud agent and OpenAI Codex cloud deliver a branch or draft pull request; the repository's CI on that pull request is the check a reviewer trusts. Copilot's runs need "Approve and run workflows" because a bot pushed them. Dalan pushes with the owner's own credentials, so workflows run as for any owner branch.
- Cursor cloud agents wait "until every check on the commit has completed, then deliver one commit-wide result", and stop following when someone pushes a new commit. Devin reads checks and statuses through its GitHub App. Jules fixes failed checks on its own pull requests. (divan: `agent-harnesses/hosted-coding-agents-bridge-to-local-orchestrators-...`.)
- SLSA Verification Summary Attestations name a verifier separate from the producer. Here the worker produces, and the owner's host or the forge verifies; the label names which one.

## Expect it to work because
- The binding is exact. `materialize` already refuses success unless the forge's pull request head and the remote branch both equal the commit it prepared from the pinned base and the sealed patch, and returns that SHA. Recording it there and querying check runs by that SHA cannot pick up another commit's results: GitHub keys check runs and statuses by commit SHA, and the reader drops any run whose `head_sha` differs. A later push to the branch, or a republish with a new head, does not change what the recorded SHA's checks say; the newest record for the same job and patch digest wins.
- Labels cannot mix by construction: each label is set by one function that reads one source (the bridge record, the forge reply for the bound SHA, the worker's run list). Forge text such as a check named "bridge_verified" is data inside a `forge_ci` entry.
- It adds no trust: the read uses the same `gh` credentials that published the draft, and a failed read is a typed `not_run` reason with a fix, never a pass.
- The likeliest wrong assumption is that owner CI runs on a Dalan draft. It runs when the workflow triggers on `pull_request` or on pushes to any branch; a repository with no such workflow gets `forge_ci_none` after 10 minutes, with the fix to add one or use owner host checks.

## Not built
- No new forge: GitHub only. Other hosts already refuse publication.
- No daemon and no background follow. `dalan wait` returns at finish, before a draft exists; the forge answer appears on the next `dalan get` or `dalan_result`. A bounded follow (wait for every check on the commit, then one result) is the next step if requesters ask for it.
- No write to the bridge store. Forge observations live on the forge and in the reader's output, so fleet statistics still count these jobs as `not_run`. Recording them needs an owner-authenticated, SHA-bound write path in the bridge.
- No re-verification of a moved base, and no caller for `src/integrator.mjs`.
- `dalan checks enable` (PR 946) turns on owner host checks but does not write a `verification_plan`, so on its own it does not make `bridge_verified` fire; the fix text says both steps.
- A job published from another machine has no local record and shows `not_published`.
