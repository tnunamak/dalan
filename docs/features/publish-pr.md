# Publish a pull request

Dalan can open a finished patch as a draft on GitHub. It commits at the job's pinned base in a temporary worktree, pushes a new branch `dalan/v1/HASH` (named for the commit it holds), and opens a draft when your grant says so. It never merges, replaces an existing branch, or records an owner decision.

## What you need once

- A clone of the repository with a matching GitHub push remote.
- A GitHub login of its own for Dalan, not yours. See "Publisher login" below.

## Publish one job

### 1. Preview the patch and decision

```sh
dalan materialize REQUEST_ID --dir ~/code/REPO --dry-run
```

This reads the finished result and verifies the sealed patch to list its files. It does not change your checkout, push a branch, open a draft, or record a review decision. Check the repository, base commit, files, and decision reason before continuing.

### 2. Check both publication grants

- **Owner policy.** In the bridge's config folder, `materialize.json` must cover the repository. A minimal example is `{"mode":"standing","grant":["repo:OWNER/REPO"],"draft":true,"audience":"public","policy_revision":"2026-12-22-1"}`. `policy_revision` is required: a short id you choose (letters, digits, `.`, `_`, `-`, at most 64) for the policy as you reviewed it. Change it whenever you change the grant. Dalan records the revision, with a digest of the grant it covers, in the publication record when the branch is reserved, and stops before the next write if the revision is not the same any more (an edit that keeps the id still changes the digest). A grant without it is refused as `materialize_grant_invalid`. The field also keeps a release older than 0.9.83, which reads only a two-key grant, from reading this file as permission to push. The policy must be a regular file owned by the current user, with mode 0600 and no symlink. An existing policy can cover an exact repository or an owner with `org:OWNER`. `"audience":"public"` says that the permission is for a public repository. It is required: a permission that you gave while a repository was private must not cover it after it became public. A repository that is not public is refused. `standing` permits every job that qualifies. `per_pr` asks for your approval of each job, and this version cannot prove such an approval, so with `per_pr` nothing is published (`per_pr_unproved`).
- **Work relationship grant.** The active relationship attached to this job must also grant publication for the repository. `dalan relationships list` shows relationships; see [relationship setup](../relationships.md) and use the grant controls only if you mean to change that relationship's access. A repository read grant does not grant publication.

If either publication grant is missing, stop. `--approve` does not create a policy, grant publication to a relationship, or reopen an ended relationship.

### 3. Publish

```sh
dalan materialize REQUEST_ID --dir ~/code/REPO
```

When the preview reports `standing_grant`, publication does not need `--approve`. Use `--standing-only` to publish only when standing permission already covers a successful, current result. Do not combine it with `--approve`. The preview does not reserve authority: Dalan checks the result and both grants again before the push and before opening the draft. A pushed branch is not confirmation that the draft was opened.

## Which jobs can be published

A job can become a branch or a draft only when all of this is true. The bridge reads it from its own records and your files when you hand the job over, when publishing starts, and again right before each write to GitHub. Nothing in a request can replace one of these facts.

- The requester asked for it at hand-over (`publication` with a target branch), for one GitHub repository at one commit.
- You permit it for that repository in `materialize.json`, and the work relationship grants it too.
- The job started from that repository alone. A job with an inline diff, an attached file or an uncommitted snapshot, and a job that follows, corrects or replaces another one, stays a patch: it can hold text that was never public (`content_origin_not_public`).
- The result is complete and current: not cancelled, replaced or corrected (`result_not_current`).
- The steward also needs a result that nobody dealt with yet: not applied, declined or filed as stale (`result_already_decided`). When you publish by hand, that is your newer choice.
- Exactly this patch passed the check that you approved.
- It goes to the repository, branch and commit that the job named (`destination_not_input`).
- The patch, the title and the text hold no known secret, and the patch does not add your home folder or the name of your computer (`private_content`).

When a job that asks for a draft cannot have one, a coding agent's job is accepted as a patch, and the answer says why (`publication.reason`). `dalan submit` refuses it (`publication_route_unqualified`), so that you choose.

Dalan publishes with `dalan materialize`, with `dalan_publish`, and with the [steward](steward.md), if you turned it on. The editor adapter publishes nothing in this version: it does not ask for this proof yet.

If you withdraw the permission between the branch and the draft, the branch stays on GitHub and no draft is opened. A withdrawal that arrives after the last check, in the moment before GitHub acts, can be too late for that one write.

The brief, the answers to a worker's questions and later notes are your requester's own text. A worker reads them and could repeat them in the change, so do not put private text there when a job asks to be published.

## What is bound, and the audit line

- **Caller.** `dalan materialize` and `dalan_publish` read the job with the owner receipt this bridge home saved when the job was submitted. A caller with only a request ID, or from another home, is refused with `unknown_request`.
- **Patch.** Only the sealed patch is published: its SHA-256 must match the report, and the result is checked again before the push and before the draft opens.
- **Publisher login.** Every publication (`dalan materialize`, `dalan_publish`) uses one dedicated GitHub login and nothing else: not the owner's own gh login, not an ssh key, not a token in the environment. It lives in the `publisher-gh` folder next to `materialize.json` (a gh config folder: folder mode 0700, `hosts.yml` mode 0600 holding the token itself; sign in with `GH_CONFIG_DIR=<folder> gh auth login --insecure-storage --with-token`, because without `--insecure-storage` gh keeps the token in the system keyring, outside the folder), and `publisher.json` beside it attests it: the service, the account, the credential's identity (a SHA-256 prefix, never the token) and generation, the repositories it covers, the reserved namespace, and how it is held. Every one of `schema`, `service`, `custody`, `principal`, `credential_kind`, `credential_id`, `generation`, `repositories`, `permissions` and `reserved_namespace` is required; `commit_email` is the one optional field; any other key is refused. Without it, when the folder is not owner-only, or when `hosts.yml` holds no token, publication is refused `publisher_credential_missing`; a repository `publisher.json` does not name is refused `publisher_credential_scope`. Lent commands run with that folder covered by an empty one (bwrap), and owner host checks never mount it.
- **Destination.** The draft is always a draft, on a new `dalan/v1/HASH` branch of the job's repository (a branch published under the old name `dalan/REQUEST_ID` is still recognized). The checkout must have one remote whose push URL is that repository; the push itself always goes to `https://github.com/OWNER/REPO.git` with the publisher login, whatever URL rewriting the owner's git config does. Uncommitted files in the clone are never used: the commit is built from the job's pinned base in a private index.
- **Moved base.** Before it publishes, Dalan compares the job's base with the current tip of the target branch. If the base is an older commit of that branch, Dalan still publishes the original verified commit, unchanged: it is never rebased. The pull request body adds a receipt: "Base advanced since verification: this is the original verified commit, made on SHA; BRANCH was at SHA, N commits later, when it was published. It was not rebased, and nothing checked it against the current base." The publication record keeps both commits. A base that is not on the branch (for example after a force-push) is refused. `steward.json` takes `base_advance` per repository, and the bridge reads it once, when the job is admitted, and freezes it with the job: editing `steward.json` later changes jobs admitted afterwards, never one already admitted, and a job admitted before this was frozen publishes as `refuse`. The choices are `allow_same_ref` (the default, as above), `archive_only` (the branch only, never a draft, recorded stale; a request that needs a draft stops with `base_moved_archive_only`) or `refuse` (stops with `base_moved_refused`, nothing pushed).
- **The branch the pull request goes to.** It is the branch that the requester named when the job was sent: `dalan submit --base BRANCH`, or `base_ref` in the MCP tools (a branch name given as the base counts too). The bridge freezes it with the job, and only that branch is published to. The submit receipt and `dalan jobs` show it (`target_branch`). A job that asks for `branch` or `draft` and names no branch is refused when it is sent. A branch without a pull request needs it too, because the base commit is checked against it. Dalan never uses the repository's default branch on its own. `--base` of `dalan materialize` cannot send a job to another branch (`destination_not_input`), and `pr_base` in `steward.json` is not a target for publishing in this version. The job's base commit must still be part of the branch, or the job is refused (`base_not_on_pr_base`).
- **The requester says what to publish.** At submit, the requester states what Dalan may do with the checked patch: `dalan submit --publication patch_only|branch|draft`, or `publication` in the assignment. The bridge freezes it with the job, plan or no plan, so it cannot change later. `patch_only` is never pushed, `branch` pushes a branch and opens no pull request, and `draft` needs a draft pull request (refused as `draft_not_allowed` or `draft_route_unfenced` when none can open). A job that stated nothing is not published (`publication_intent_not_declared`), unless the owner turned on [`auto_draft`](steward.md#drafts-for-jobs-that-ask-for-nothing) for the repository and the answer to the hand-over said so (`automatic_draft`). A job whose repository has no owner check plan still keeps what it declared, but has no check receipt, so its publication is refused as `check_receipt_absent`. The editor adapter (ACP) asks for a patch only. The owner can still publish less with `--branch-only`.
- **Checks before publishing.** A job is published only when its own owner host checks passed (`dalan checks enable OWNER/REPO`). Without a passed check the result is `check_receipt_absent`; a failed check is `check_failed`. Nothing is pushed in either case. The one exception is a draft that the steward opens for a [worker you trust](steward.md#workers-you-trust): there a check that did not run is no obstacle, and the draft says that Dalan did not test it. The repository's CI on the pull request is a second check on top.
- **Drafts.** `"draft": true` in the grant asks for draft pull requests. A draft opens only on a fenced route: the one owner service, publishing to github.com with one gh login, the publisher login. When the publisher folder holds more than one github.com login, Dalan publishes the branch only and says `draft_route_unfenced`; a request that needs a draft is refused with `draft_route_unfenced` before any write. Sign the publisher folder out of the other accounts to fix it.
- **Drafts are off by default.** A standing grant allows the branch push only. A draft pull request needs `"draft": true` on the grant; a missing field is false. Without it Dalan publishes the branch and no pull request. A full grant: `{"mode":"standing","grant":["repo:OWNER/REPO"],"draft":true,"audience":"public","policy_revision":"2026-12-22-1"}`.
- **No worker text in the pull request.** The title is the assignment's title, at most 120 characters, scanned for secrets; a title that names a local path, a private address or this computer is replaced by `Dalan patch REQUEST_ID`. The body holds only facts: the job id, the result digest, the base and head commits, the verification state and the line `dalan get REQUEST_ID`. Nothing the worker wrote. The one exception is the list of commands in the untested draft of a [worker you trust](steward.md#workers-you-trust).
- **The binding of each publication.** When the branch is reserved, the publication record keeps, outside the branch name's hash, what the publication was read against: the forge (github.com), the repository and its owner by GitHub's numeric IDs (read once with the publisher login; a rename keeps them, a repository deleted and created again does not), the full base ref and the original base commit, the policy revision, the frozen `base_advance`, the route qualification state and receipt, the publisher principal and credential id, the digest of the commit that leaves and the version of the text scan. Reserving the same publication again (the draft after the branch, or a run after a crash) refuses with `binding_changed` if the repository or owner ID, base, policy revision, `base_advance` or publisher principal is not the stored one, and a pull request is adopted only if the stored principal opened it.
- **Once per job.** A second call finds the same branch and draft and returns the same URL. The one exception is the owner's explicit `dalan materialize REQUEST_ID --dir DIR --new-operation`, which starts a separate publication of the same job on its own branch, linked to the earlier one, once every earlier publication is settled. Dalan only reads the earlier ones: it never closes the earlier draft or deletes the earlier branch, so both stay on GitHub until you remove them.
- **Audit.** Each published job adds one line to `materialize-audit.jsonl`, next to `materialize.json`, with the time, request ID, repository, patch digest, branch, generation, head commit and draft URL. The generation counts the published branches of one job.

## From an agent with no terminal

The MCP tool `dalan_publish` takes `request_id`, `dir` (the absolute path of the local clone) and `dry_run`. It runs the same code as `dalan materialize`. `dry_run` defaults to `true`: the first call previews and changes nothing. With `dry_run` set to `false` it publishes only when a standing grant in `materialize.json` covers the repository, and it returns the draft pull request URL. The call gives up after 90 seconds; a draft may still have been opened, so look for the `dalan/v1/…` branch or draft on GitHub before calling again. It never passes `--approve`. With a `per_pr` policy nothing is published in this version. A refusal comes back as `not_published` with the reason, what it means and the fix.

## A pull request that the worker opened

A worker that you [trust in a repository](steward.md#workers-you-trust) is told to push its branch and open the draft itself, with its own access to GitHub, as an agent on your own computer does. There is nothing to set for a single job. If the worker cannot do it, it hands in the patch and Dalan opens the draft.

Some hosted agents keep a rule of their own, from you or from their provider, that they never push. Dalan cannot lift it. Tell the agent once, in its own app, that it may push new branches and open draft pull requests in your repositories, and ask it to remember that.

The worker's link is only its word, so `dalan get REQUEST_ID` and `dalan_result` ask GitHub about it, with your `gh` login:

- **It holds exactly this result** when the pull request is in the job's repository, against the job's target branch, built on the commit the job started from, and its files are the ones of the sealed patch. Its checks are then shown as the checks of this result.
- **Do not take it as this result** when one of these is wrong. The line names the first one, and no checks are shown. A commit added to the pull request later has the same effect.
- **Not checked** when GitHub did not answer.

Dalan stores none of this, never merges the pull request, and does not count it as its own publication.

## If it refuses

| Reason | What to check |
|---|---|
| `publisher_credential_missing` | No dedicated publisher login is installed in single custody: the `publisher-gh` folder (mode 0700, `hosts.yml` 0600) and `publisher.json` next to `materialize.json`. |
| `publisher_attestation_invalid` | `publisher.json` is there but does not hold every required field (an older file lacks `custody`, `credential_kind` or `permissions`, say). The refusal names the first field that fails, never its value. Add or correct that field. |
| `publisher_credential_scope` | The publisher login does not cover this repository: add it to the token and to `repositories` in `publisher.json`. |
| `no_standing_grant` | The owner policy is absent or does not cover the repository. This reason also applies in per-job mode. |
| `permission_audience_unstated` | The policy does not say `"audience":"public"`. Add it if you mean to publish to this public repository. |
| `draft_not_allowed` | The policy does not have `"draft":true`. |
| `per_pr_unproved` | The policy is `per_pr`, and this version cannot prove an approval of one job. Apply the patch yourself, or use `standing`. |
| `content_origin_not_public` | The job received content other than one GitHub repository, which may be private. Review the patch and apply it yourself. |
| `result_not_current` | The job was cancelled, replaced or corrected, or did not complete. |
| `destination_not_input` | The destination is not the repository, branch and commit that the job worked on. |
| `no_work_grant` | The job has no active relationship grant covering this repository. |
| `relationship_ended` | The relationship attached to this job ended. A new connection does not restore publication authority for this result. |
| `materialize_grant_unsafe` | The policy must be a regular, non-symlink file that the current user owns, with mode 0600. |
| `materialize_grant_invalid` | The policy must contain a supported mode, valid repository or organization grant entries and a `policy_revision`. |
| `per_pr_approval_required` | The policy asks for approval of each job. See `per_pr_unproved`. |
| `attachment_standing_publication_forbidden` | The job came through an attachment, which cannot publish on a standing grant. Review it, then approve it or apply it. |
| `attachment_lineage_unverified` | The attachment the job came through could not be verified. Apply the patch yourself with `dalan apply`. |
| `patch_outside_scope` | The patch changes files outside what the job was allowed to change. It is kept, not pushed. Review it and use `dalan apply`. |
| `private_content` | A line or file name that the patch adds holds the home folder or the name of the computer that publishes. Nothing is pushed. Take it out with `dalan apply`, or send the work back. |
| `report_not_completed` | The worker did not report a completed result. This holds with `--approve` too: no owner rule publishes any other outcome. Read it with `dalan result REQUEST_ID`. |
| `check_receipt_absent`, `check_failed` | No passed owner host check is recorded for this result, or it failed. See *Checks before publishing*. |
| `publication_intent_not_declared` | The requester did not say at submit what to do with the patch. See *The requester says what to publish*. Apply it yourself, or submit the work again with `--publication branch` or `--publication draft`. |
| `worker_opened_pull_request` | The worker already opened a pull request for this change, so Dalan opens no second one. The answer carries its link. Review that one. |
| `automatic_draft_off` | The requester asked for no publication, and the owner's `auto_draft` setting no longer opens a draft for this job. Apply it yourself with `dalan apply`. |
| `result_already_decided` | The result was already applied, declined or filed as stale, so the steward does not publish it. To publish it all the same, run `dalan materialize REQUEST_ID --dir DIR` yourself. |
| `already_on_target`, `already_in_pull_request` | The target branch, or an open pull request, already holds this change, so the steward opens no draft for it. |
| `open_pulls_unread` | The steward could not read the open pull requests. It tries again within an hour. |
| `github_files_changed` | The patch changes files under `.github` or an `action.yml`, which decide what runs on GitHub. The steward never publishes such a patch, also when the job asked for a draft or a branch. Review it. Then publish it with `dalan materialize REQUEST_ID --dir DIR`, if the job asked for that, or apply it with `dalan apply`. |
| `publication_not_requested` | The requester asked for the patch only (`--publication patch_only`). Apply it yourself with `dalan apply`. |
| `draft_not_requested` | `--require-draft` was given for a job whose requester asked for a branch only. Publish the branch with `--branch-only`. |
| `publication_binding_unavailable` | The job named no target branch when it was sent, so it cannot be published. Send it again with one (CLI `dalan submit --base BRANCH`, MCP `base_ref`), or apply the patch yourself. |
| `earlier_publication_differs` | An earlier publication of this job holds another commit on the same base (for example after the publisher's commit email changed), so no second branch is started. To publish a separate branch on purpose, run `dalan materialize REQUEST_ID --dir DIR --new-operation`. Only `dalan materialize` takes `--new-operation`: `dalan_publish` and the steward cannot start a second publication. |
| `earlier_publication_unresolved` | An earlier publication of this job is not settled. The refusal names its number N; its operation ID is `REQUEST_ID~N`. Read it with `dalan publication show REQUEST_ID~N`, then settle it with `dalan publication resolve REQUEST_ID~N accept_observed\|proved_nonapplication\|abandon_with_tombstone --reason TEXT` (choose `accept_observed` when the branch or draft GitHub shows is the one Dalan sent, `proved_nonapplication` after `dalan publication nonapplication REQUEST_ID~N branch\|draft --evidence TEXT` when GitHub reported the stage never happened, and `abandon_with_tombstone` to stop checking and keep the branch name reserved). After that, `dalan materialize REQUEST_ID --dir DIR --new-operation` publishes the job again as a new linked publication on its own branch; only the `dalan materialize` CLI does this. |

Every refusal before a write has the same three facts, also in `--json`: `outcome` is `refused_before_write`, `refusal` names the cause, and `patch_available` is `true` (apply it with `dalan apply`). The CLI prints the same meaning and fix after `Not published:`. These failures happen before anything is pushed, and each message names its fix:

| Code | What to do |
|---|---|
| `gh_missing` | Install the GitHub CLI (https://cli.github.com), then sign the publisher login in: `GH_CONFIG_DIR=<publisher-gh folder> gh auth login --insecure-storage --with-token < TOKEN_FILE`. |
| `gh_not_signed_in` | Sign the publisher login in again: `GH_CONFIG_DIR=<publisher-gh folder> gh auth login --insecure-storage --with-token < TOKEN_FILE`. |
| `no_push_remote` | The clone has no single GitHub push URL for the job's repository. The message lists the remotes found. Run `git -C DIR remote set-url --push origin git@github.com:OWNER/REPO.git`, or `git -C DIR remote add origin ...` when there is no remote. An ssh alias such as `git@ALIAS:OWNER/REPO.git` is accepted when `ssh -G ALIAS` resolves to github.com. |
| `push_remote_ambiguous` | More than one remote matches. Remove all but one. |
| `forge_unsupported` | A remote points at a host other than github.com (`refusal`: `unsupported_host`). Dalan publishes to GitHub only. Run `dalan apply REQUEST_ID --dir DIR` and push it yourself. |
| `unsupported_fork` | The clone pushes to another owner's copy of the repository. Dalan publishes only to the repository the job was for, never to a fork. Apply the patch and push it to the fork yourself. |
| `unsupported_object_format` | The repository uses SHA-256 object names. Dalan publishes SHA-1 repositories only. Apply the patch and push it yourself. |
| `draft_not_allowed`, `draft_route_unfenced` | `--require-draft` was given and no draft can open: the grant has no `"draft": true`, or the route is not fenced. Publish the branch only with `--branch-only`. |
| `protected_namespace` | A branch rule (a ruleset) applies to the `dalan/` branch namespace, so nothing is pushed. Dalan reads the rules for the exact branch name before the first write and again before each later one. A protected branch is only ever the comparison target, never where Dalan pushes. Ask the repository admin to exempt `dalan/**`, or apply the patch yourself. Dalan also reads the repository's classic branch-protection patterns and matches `dalan/v1/...` against them. Those reads need administration read; the publisher token (contents and pull requests only) usually has none, and GitHub then answers 403. A 403 means "cannot read", not "protected": publication goes on and a protection Dalan cannot see still fails at the push. |
| `namespace_unavailable` | Dalan could not read the repository's visibility, the branch rules or the publisher login, so it writes nothing. Check the publisher login can read the repository, then publish again. |
| `visibility_changed` | The repository changed between public and private after Dalan first read it. Before the push this refuses with nothing written; after the push the branch stays and the draft is not opened. |
| `publisher_identity_mismatch` | The login the `publisher-gh` folder is signed in as is not the account `publisher.json` names. Fix the sign-in or `publisher.json`. |
| `git_identity_missing` | `publisher.json` holds no usable commit identity. Every publication commit is authored and committed as the publisher login: name = `principal`, email = the optional `commit_email` field, else `PRINCIPAL@users.noreply.github.com`. The checkout's own `user.name` and `user.email` are never used. Fix `principal` (a GitHub login) or `commit_email` (one plain address). |

A pull request is adopted only if the publisher login opened it. When a create fails or its reply is lost, Dalan reads every pull request for the branch, open or not, and adopts one only when the publisher login opened it and its repository, base and head commit match exactly. Any other pull request is named and left alone (`attribution`), and Dalan never sends a second create. The visibility it read is kept in `materialize-audit.jsonl`. `dalan get` compares the published branch with its head at publication and prints `Published head: still ...`, `stale` or `unknown`; a draft link is never shown as verified or mergeable.

The commit itself is checked in the private index before the push. A patch that leaves the base unchanged ends as `no_change`, with no push and no pull request. A symlink, a submodule commit, an unusual file mode or a Git LFS pointer stays a patch, with `refusal` set to `unsupported_entry:symlink`, `unsupported_entry:gitlink`, `unsupported_entry:mode` or `unsupported_entry:lfs`.

When a `git` or `gh` step fails after these checks, the error ends with the last 600 characters of its own message, with secrets removed.

For local files, use `dalan apply REQUEST_ID --dir PATH`. It records `applied` once the local write is confirmed. To record your review without changing files, use `dalan decide REQUEST_ID accepted`. Neither command publishes.

See [usage](../usage.md) for other options.
