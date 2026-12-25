# Steward: the owner's standing duties, run by Dalan

Status: built, 2026-12-14 (engine only). User guide: [steward](../features/steward.md).

## Problem

An owner who runs work every day repeats the same chores after each job: publish the finished patch, send a fix job when a pull request fails CI, and record that a merged patch was useful. Owner scripts do this with private markers and fail without telling anyone.

## What the steward is

A deterministic, level-triggered reconciler. `dalan steward tick` reads one policy file and the observed state (bridge jobs, GitHub pull requests and checks) and takes the actions that move the observed state toward the declared state. It writes no code: it submits worker jobs, applies their sealed patches and records results. It calls only core operations, so it cannot do anything the owner could not do by hand with the same grants.

| Layer | Owns | Lives in |
|---|---|---|
| Core | `materialize` (now with `prBase`), job submit, `decide`, sealed-patch preparation checks. | `src/patch-apply.mjs`, bridge |
| Configuration | Repos, clones, repair worker, attempt budget, `pr_base`, `exclude`, `auto_draft`. | `steward.json` (policy), `materialize.json` (grant, unchanged) |
| Orchestration | Duty order, durable record, last-pass summary. | `src/steward.mjs`, `src/steward-record.mjs`, `src/steward-cli.mjs` |

The pass is pure over an injected `ops` object (`scanReceipts`, `statuses`, `getJob`, `owns`, `listPulls`, `getPull`, `baseFailures`, `failureBrief`, `materialize`, `buildFix`, `requestIdForBranch`, `baseTip`, `submit`, `decide`). A dry run calls only read operations. Tests use a fake `ops` and real SQLite; one test uses real git against a bare remote.

## Modules

- `steward-policy.mjs`: strict policy loader (the `materialize.json` file rules) returning a normalized object and `policy_sha256`.
- `steward-record.mjs`: `steward.sqlite` (tables `actions`, `pushed`), the exclusive `pass.lock`, and `last-pass.json` (atomic write).
- `steward-github.mjs`: `gh` reads: pull requests with checks, default-branch failures, log excerpts (at most 25 matching lines per check and 7000 characters, absolute paths stripped, secrets redacted: `NAME=value` and `"name": "value"` pairs with a secret-like name, `Authorization: <scheme> <value>`, `Bearer <value>` and URL userinfo like `https://user:pass@`).
- `steward-receipts.mjs`: the receipt-directory scan and the batched `/owner-states` read.
- `steward-git.mjs`: `applySealedPatchToBranch`, a compare-and-set push of a sealed patch.
- `steward.mjs`: the three duties.
- `steward-cli.mjs`, `bin/dot-worker.mjs`: `tick`, `check`, `status`. Submit goes through the same code path as `dalan submit --file`.

## Duties

### Publish

Discovery covers the whole receipt directory, because the newest-80 window of `recent-jobs` misses a job that finishes after 80 newer submissions. One pass reads the directory names, keeps receipts whose mtime (set at submit) is at or after `publish_since` minus 48 hours, and skips the receipt files of jobs the record has settled (a receipt file is named by the hash of its request ID, so this needs no file read). It reads the header of the rest, asks `/owner-states` for their status (500 per call; a batch the bridge refuses is halved to find the one unreadable receipt), and calls `getJob` only for finished jobs. A finished job that can never publish gets an `ineligible:<id>` note (reason: not implementation, no patch, repository not published, revised, cancelled, finished before `publish_since`), as does a steward fix or merge job or a cancelled one. The note for an unpublished repository is bound to the policy digest and forgotten when the policy changes. A job held back by `exclude` is not fetched again while its pattern stays.

Owned finished implementation jobs with a sealed patch, in a repository with `publish: true`, finished at or after `publish_since`, not `steward-fix-*`, and not matching `exclude`. Calls `materialize` standing-only with the policy's `pr_base`. It publishes on the new branch name `dalan/v1/<hash>` (see [Publish a pull request](../features/publish-pr.md)); a repository whose owner has not set `draft: true` on the standing grant gets the branch only, and the steward records it as published with no pull request.

Outcomes are recorded under the key `publish:<id>`:

- Published: `done` with URL, branch and head.
- A refusal that can change (`no_standing_grant`, `no_work_grant`, `per_pr_approval_required`, `base_not_on_pr_base`, `base_commit_unavailable`, transport errors): `retry`. A waiting refusal resets the attempt count; only errors and passes that died mid-attempt use it. It is tried again at once when the policy or grant file changed, and otherwise after an hour. Transport errors become terminal after five attempts.
- A refusal that cannot change (`relationship_ended`, `patch_outside_scope`, `report_not_completed`, `content_unqualified`, a patch that cannot be prepared): `terminal`.
- `draft_unconfirmed`, or an error after the branch was pushed, with no recorded candidate: `terminal` and counted as `needs_owner`.
- A pass that stopped after the candidate was recorded (`publication_prepared:<id>`): the next pass enters `materialize` again with the same candidate, within the publication record's 15 minutes. That record says what was sent; a step that may have been sent is looked up and never sent again. Another candidate is refused. After the bound: `terminal`, `needs_owner`.
- `exclude` matches write an informational `excluded:<id>` row and leave the publish key empty, so removing the pattern publishes the job.

#### Drafts by the owner's setting

A job that declares no publication can still get a draft, when `steward.json` has `auto_draft` for its repository.

1. **Decided at admission** (`src/store.mjs#ownerSettingDraft`). Every condition of a draft must hold already, and the timer must be on, because the answer to the hand-over tells the requester. Any doubt admits the job as a patch, never refuses it. The choice is frozen as `owner_setting_draft`, beside the declared intent and not as one: an older version reads a job that declared nothing.
2. **Read again at every write.** `src/publication-proof.mjs#issuePublicationProof` reads the setting through the Store at reserve and at check.
3. **No private word.** `src/patch-apply.mjs#materialize` builds the title, body and commit message from the patch, the commits and the check result alone. The branch name is a hash.
4. **`max_open`** counts the recorded drafts of this kind, each read by its number, and those under way: 30 minutes from the last start, after which GitHub is asked. A job that was stopped before it sent anything asks for a place again before it resumes. `spec/tla/StewardPlaces.tla` checks the count. An unknown answer opens none. A daily limit was considered and dropped: it lets drafts pile up unread, and stops work on a day when each one is merged.
5. **One draft for each result** is checked in `spec/tla/StewardPublication.tla`.

#### The requester's decision

`issuePublicationProof` also reads the latest decision, in the transaction of each reserve and check. So a start, a resume and the step from the branch to the draft share one rule: after a decision other than `accepted`, nothing is published on its own (`result_already_decided`). The steward marks each of its questions and writes `automatic`; the mark can only add this refusal. A job of the owner's setting is for the steward only: without the mark the proof answers `publication_intent_not_declared`.

A person's `dalan materialize` or an agent's `dalan_publish` is not marked, on purpose. It names one job after the decision, so it is the newer choice, and it is in use: apply a result, try it, then publish it. A job of the owner's setting is refused there, because the steward alone counts those drafts.

A patch that changes anything under `.github` is refused in the steward's own program (`github_files_changed`), whoever asked for the draft.

A decision between the branch and the draft ends the publication. The branch stays, because the steward has no right to delete on GitHub, and the owner is told once.

Commits onto an existing branch were dropped: the result would no longer be the exact commit that the owner's check ran on. Work is joined by drafts against the joining branch (`branches`).

### Repair

For each pull request whose head is a Dalan branch: the legacy `dalan/<id>` name, or `dalan/v1/<hash>`, whose job is found through the publication record, never by parsing the name. The job must be owned (a receipt exists) or published by the steward. The steward writes nothing to a remote branch, pull request or ref: no push of any kind, no merge, no rebase, no retarget, no delete. Per pass and pull request, in order:

1. Human stop. The head SHA must be in the record's `pushed` table. Otherwise `human_owned`, once. SHAs are written before the push, so a crash cannot make the steward's own commit look like a person's.
2. Finished fix jobs (`apply:<fixId>`). A job for the current head that was cancelled, failed or has no patch, or a patch that does not apply (`patch_does_not_apply`, `patch_empty`), is `terminal` with a JSON reason, and the pull request is `needs_owner` on every later pass. A fix for an older head is `fix_stale`. Otherwise the steward builds the fix commit in a temporary index (no checkout) with the branch head as its parent and the job's report time as the commit date, so a retry builds the same SHA. It reads the remote tip with `ls-remote` only; a moved tip is `fix_stale`. The commit stays in the owner's clone under `refs/dalan/fix-ready/<sha>`, nothing is pushed, and the record gets a terminal `fix_ready` row. The owner reads it with `dalan get ID` and applies it with `dalan apply ID`. The commit passes the same file-mode and secret scans as publication.
3. A running fix job: wait. A conflicting pull request is a recorded `conflict` (a `conflict:` row keyed by pull request and head) and `needs_owner`; the steward submits no merge job and builds no commit. Pending checks: wait.
4. Failed checks (a cancelled check is not a failed one; base failures match on workflow and job): drop those that also fail on the base branch (`pr_base` when set, else the default branch). Submit one fix job for the rest, but only when at least one failed check has a real log excerpt (not one of the stand-ins "no log is available", "the log could not be read", "the log has no error lines"). Otherwise the `fix_job` row stays in `retry` with reason `no_failure_evidence` and is retried on the next pass; at the third pass for the same head it becomes `terminal` and the pull request is `needs_owner`. Such rows carry no payload and do not count against `max_fix_attempts`. Merge jobs are exempt.
5. A conflicting pull request is handled in step 3; the owner resolves it. The steward has no merge job.
6. The budget is the count of fix jobs for the pull request. At `max_fix_attempts`, `needs_owner`.

The exact submit payload is stored with the intent row and resent byte for byte on retry. Fix patch scope is the whole repository (`scope_paths: ["."]`).

### Decide

A merged pull request whose patch job is `done` or that has applied fix jobs records `applied` once per job (`decide:<jobId>`) when `decide_merged` is true. A pull request closed without a merge records `applied` under the same key only when the base already holds its changes: `git merge-tree` of the base tip and the pull request head (fetched from `refs/pull/<n>/head` if the branch is gone) yields the base tree unchanged. That test holds however the changes arrived (squashed, folded into another pull request, cherry-picked). Otherwise nothing is recorded, never `not_useful`: a closed pull request may have been folded into a landing branch that has not merged yet, and a wrong `not_useful` is worse than none; the bridge's 7-day sweep marks unsettled work stale. The base tip is read once per pass for each base branch (one remote read); a pull request is merged against it again only when the base tip or its head changed since its last "not on the base" answer (an `onbase:` row keyed by repository and pull request number), and a "cannot tell" answer is not stored, so it is asked again. The check repeats until every job of the pull request is decided or it leaves the 200 most recently closed. A base that later changes one of the same lines again makes the test false (known limit).

A branch the steward published with no pull request (the grant had no `draft: true`) is decided the same way by the branch: when its changes are already on the base (`git merge-tree` of the base tip and the branch head, fetched read-only from `refs/heads/<branch>`), the patch job records `applied`; otherwise nothing is recorded. It uses the same once-per-pass base read and the same `onbase:` memo, and never writes to the remote.

### Adopt

`dalan steward adopt` with a pull request (its repository and number) records the pull request's current head in `pushed` and deletes the `human_owned` row, after checking the repository has `repair`, the branch is a Dalan branch whose job this home holds the receipt for, the pull request is open. It takes the pass lock. It is the only way to clear `human_owned`.

## Record and idempotency

Request IDs are `steward-<kind>-<owner>-<repo>-<hash8>-<pr>-<head12>`, the repository lowercased and clipped so the whole ID stays within 128 characters; `<hash8>` is the first 8 hex digits of the SHA-256 of the exact `owner/repo`, so two repositories whose clipped names match still get different IDs; the job is found again from its key by the same function. Pull requests are listed as all open (limit 1000), 200 closed and 200 merged; a repository with more than that is not fully seen (known limit). Commit statuses (as opposed to check runs) are not matched against the base branch (known limit). A row left in `intent` counts the next attempt as well, so a pass that keeps dying reaches the same caps as a loop of errors. Notes that depend on the policy (`repository_not_published`, `finished_before_publish_since`, `owner_state_error`) are valid only under the policy digest they were made under; an `excluded` note names its repository and holds only while that repository lists the pattern.

One row per effect in `actions(key, object, action, input_sha, state, detail, payload, attempts, ...)` with `state` in `intent`, `done`, `retry`, `terminal`. The intent row is written before the effect and settled after, so a crash leaves an `intent` that the next pass resolves from remote state. SQLite runs with WAL and `synchronous=FULL`. `pass.lock` is an exclusive SQLite lock. A dry run opens the record read-only or in memory and writes nothing. A read-only open refuses a symlinked steward directory or record file, as the write path does, and treats a record file with no tables as empty.

## Changes to core

- `materialize` takes `prBase` (CLI `--base BRANCH`). It is the `gh pr create --base` target and the post-create check target. It fetches the pinned base commit if it is missing, then `refs/heads/<prBase>` into a private ref (never FETCH_HEAD), then deletes that ref with the same hardened git (hooks and fsmonitor off, no inherited `GIT_DIR`/`GIT_WORK_TREE`); a delete that fails is reported in the result's `warnings` and in the publish action text. The steward passes `quietFetch`, so its base-commit fetch also skips FETCH_HEAD (the manual path is unchanged). It refuses a job whose base commit is not an ancestor, with `base_not_on_pr_base`. A base commit or base branch that cannot be fetched, or a comparison git could not make, is `base_commit_unavailable` (retryable).
- `patch-apply.mjs` exports its publication checks for reuse by fix patches, and `recent-requester-jobs.mjs` exports its receipt header reader.
- `applySealedPatchToBranch` takes `treeBase` (the commit the patch applies to) and `parents`; a fix uses the branch head for both.

## Not built in this version

- `dalan service steward on|off` (timer units). The bridge-side `steward_stale` and `steward_failing` alerts read the last-pass file and are not part of this change.
- A fix-patch scope check against the original job's writable scope.
- A "work plan" duty that submits new work.

## What it does not do

It does not merge, approve or review. It does not generate work. It does not re-wake workers. It does not touch a pull request that a person opened or pushed to. "Never merges ... to recover" is read as banning merge commits and pull request merges, and the steward also never pushes a fix commit to a branch, so a fix or a conflict ends as a `fix_ready` or `conflict` record for the owner.

A moved base is handled before the first push, by publication: when the target branch moved past the job's base, `dalan materialize` publishes the original verified commit with a "base advanced since verification" receipt and never rebases it (v3:479; the owner policy `base_advance` is `allow_same_ref`, the default, `archive_only` or `refuse`). The steward's repair duty reacts to the pull request's own CI.
