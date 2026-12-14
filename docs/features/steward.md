# Steward: standing chores for finished work

If you run Dalan jobs every day, you do the same chores after each one: open a pull request for each finished patch, send a fix job when its checks fail, and record that a merged patch was useful. The steward does these chores for you, every few minutes, from one policy file. It never merges, and it never touches a pull request that a person opened or pushed to.

## What it does

One pass (`dalan steward tick`) does three duties in order.

1. **Publish.** For each finished implementation job you own that has a sealed patch, in a repository you marked `publish`, finished after `publish_since`, it runs the same step as `dalan materialize ID --standing-only` and opens a draft pull request. It needs the standing grant in `materialize.json`. A per-pull-request grant never publishes from the steward. It publishes each job once.
2. **Repair** (only for repositories with a `repair` entry). For pull requests whose branch is `dalan/<id>` and whose job this computer owns or published:
   - If the branch head is a commit the steward did not push, a person worked on it. The steward records `human_owned` and stops for that pull request.
   - If a fix job it sent has finished, it applies the sealed patch to the branch with a compare-and-set push (`--force-with-lease`). If the branch moved, it records `fix_stale` and decides again on the next pass.
   - If checks are still running, it waits.
   - If checks failed, it drops the checks that also fail on the base branch (`blocked_by_default_branch`) and sends one fix job for the rest.
   - If the branch conflicts with its base, it sends one merge job.
   - After `max_fix_attempts` jobs for one pull request it stops with `needs_owner`.
3. **Decide.** When a pull request it published or fixed is merged, it records `applied` for the patch job and for each fix job it applied, with the note `merged in <url>`. A pull request closed without a merge records `not_useful` with the note `pull request #N closed without merge`, for the patch and for each fix it applied. If you reopen it and merge it later, `applied` is recorded as well.

Each fix job has a fixed request ID (`steward-fix-<pr>-<head7>` or `steward-merge-<pr>-<head7>`), and a retry sends the same bytes. A repeat pass cannot send a second job for the same head.

## The policy file

Put it at `~/.config/dot-bridge/steward.json` (next to `materialize.json`). It follows the same rules: a regular file you own, mode 0600, not a symlink, at most 16 KiB.

```json
{
  "schema_version": 1,
  "publish_since": "2026-12-14T00:00:00Z",
  "repos": {
    "OWNER/REPO": {
      "clone": "/home/me/code/REPO",
      "publish": true,
      "decide_merged": true,
      "pr_base": "ship",
      "exclude": ["draft-notes-*"],
      "repair": { "worker": "builder", "execution": "host", "max_fix_attempts": 3 }
    }
  }
}
```

| Field | Meaning |
|---|---|
| `publish_since` | Jobs finished before this time are never published. |
| `clone` | Absolute path of your clone. It needs a GitHub push remote for this repository. |
| `publish` | Publish finished patches for this repository. |
| `decide_merged` | Record `applied` after a merge. Default `true`. |
| `pr_base` | Optional. Open pull requests against this branch instead of the repository's default branch, and compare checks against it. Publication refuses a job whose base commit is not on that branch. |
| `exclude` | Optional. Request-ID patterns the publish duty skips. Only `*` is a wildcard. A skipped job shows as `excluded` in the pass output and is not marked finished, so removing the pattern later publishes it. |
| `repair` | Optional. `worker` and `execution` (`host`, `worker` or `none`) for fix jobs, and `max_fix_attempts` from 1 to 10. Without it, the steward does not repair that repository. |

The steward refuses unknown keys, relative paths, a malformed repository name and out-of-range numbers. Each error names the field and the fix.

## Commands

```sh
dalan steward check [--json]            # validate the policy and show what the next pass would do; exit 0 when valid
dalan steward tick [--dry-run] [--json] # run one pass (a dry run only reads and prints what it would do)
dalan steward status [--json]           # last pass, record counts and the state of each open pull request
```

With no policy file, every command prints `no steward policy at <path>; nothing to do` and exits 0.

A second pass while one is running exits with an error: `another steward pass is running`.

To run it on a schedule, call `dalan steward tick` from a timer or cron entry every five minutes. A pass writes `steward/last-pass.json` in the bridge data folder (`ok`, counts, errors and `period_seconds: 300`), so a monitor can tell when the loop stopped. This version does not install a timer for you.

## What it never does

- It never merges, approves or reviews.
- It never changes a pull request that a person opened, or one that a person pushed to.
- It never forces a push: the branch must still be at the commit the fix was made against.
- It never publishes with a per-pull-request grant, and it uses no permission you could not use by hand with `dalan materialize`.
- It never writes code. Every change comes from a worker job.

## Reading the status

`dalan steward status` prints the last pass and one line per open pull request. The states:

| State | Meaning | What to do |
|---|---|---|
| `fix_running` | A fix job is queued or running. | Wait. |
| `waiting_checks` | Checks are still running. | Wait. |
| `blocked_by_default_branch` | The failing checks also fail on the base branch. | Repair the base branch. |
| `human_owned` | A person pushed to the branch. | It is yours now. |
| `needs_owner` | The attempt budget is spent. A publish that ended in a state the steward cannot resolve (a draft that GitHub did not confirm after the branch was pushed) also adds to the `needs_owner` count of the pass. | Look at it by hand. |
| `passing` | No failed checks and no conflict. | Merge it when you are ready. |

## Limits to know

- The steward sees your newest 80 job receipts. A finished patch older than that is not published; publish it by hand.
- A pull request you published by hand before the steward existed has a head commit the steward did not push, so it is treated as `human_owned`.
- A conflict job produces a patch with a single parent. The worker's brief asks it to include the base branch's changes so the result merges cleanly.
- The steward needs `gh` signed in as the user who runs Dalan, as `dalan materialize` does.
