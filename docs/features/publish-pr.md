# Publish a pull request

Dalan can open a finished patch as a draft on GitHub. It commits at the job's pinned base in a temporary worktree, pushes a new branch `dalan/REQUEST_ID`, and opens a draft. It never merges, replaces an existing branch, or records an owner decision.

## What you need once

- A clone of the repository with a matching GitHub push remote.
- The GitHub CLI already authenticated as the user running Dalan on the bridge computer.

## Publish one job

### 1. Preview the patch and decision

```sh
dalan materialize REQUEST_ID --dir ~/code/REPO --dry-run
```

This reads the finished result and verifies the sealed patch to list its files. It does not change your checkout, push a branch, open a draft, or record a review decision. Check the repository, base commit, files, and decision reason before continuing.

### 2. Check both publication grants

- **Owner policy.** In the bridge's config folder, `materialize.json` must cover the repository. A minimal example is `{"mode":"per_pr","grant":["repo:OWNER/REPO"]}`. The policy must be a regular file owned by the current user, with mode 0600 and no symlink. An existing policy can cover an exact repository or an owner with `org:OWNER`. `per_pr` requires approval for each job; `standing` does not.
- **Work relationship grant.** The active relationship attached to this job must also grant publication for the repository. `dalan relationships list` shows relationships; see [relationship setup](../relationships.md) and use the grant controls only if you mean to change that relationship's access. A repository read grant does not grant publication.

If either publication grant is missing, stop. `--approve` does not create a policy, grant publication to a relationship, or reopen an ended relationship.

### 3. Approve this job when the policy asks

When the preview reports `per_pr_approval_required` and you approve this patch, run:

```sh
dalan materialize REQUEST_ID --dir ~/code/REPO --approve
```

When the preview reports `standing_grant`, publication does not need `--approve`. Use `--standing-only` to publish only when standing permission already covers a successful, current result. Do not combine it with `--approve`. The preview does not reserve authority: Dalan checks the result and both grants again before the push and before opening the draft. A pushed branch is not confirmation that the draft was opened.

## If it refuses

| Reason | What to check |
|---|---|
| `no_standing_grant` | The owner policy is absent or does not cover the repository. This reason also applies in per-job mode. |
| `no_work_grant` | The job has no active relationship grant covering this repository. |
| `relationship_ended` | The relationship attached to this job ended. A new connection does not restore publication authority for this result. |
| `materialize_grant_unsafe` | The policy must be a regular, non-symlink file that the current user owns, with mode 0600. |
| `materialize_grant_invalid` | The policy must contain a supported mode and valid repository or organization grant entries. |

For local files, use `dalan apply REQUEST_ID --dir PATH`. It records `applied` once the local write is confirmed. To record your review without changing files, use `dalan decide REQUEST_ID accepted`. Neither command publishes.

See [usage](../usage.md) for other options.
