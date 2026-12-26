# Steward: standing chores for finished work

If you run Dalan jobs every day, you do the same chores after each one: open a pull request for each finished patch, send a fix job when its checks fail, and record that a merged patch was useful. The steward is there to do these chores for you, every few minutes, from one policy file. It never merges, and it never touches a pull request that a person opened or pushed to.

## What it does

One pass (`dalan steward tick`) does three duties in order.

The publish duty follows every rule of [publishing](publish-pr.md#which-jobs-can-be-published), and asks for the same proof before each write. A job is published only when its requester asked for a branch or a draft, or when you turned on [drafts for jobs that ask for nothing](#drafts-for-jobs-that-ask-for-nothing).

The other two duties work only on pull requests that the steward itself published and recorded, and only while GitHub's own list of pushes shows that your publishing account made them. If a fact is missing or changed, it does nothing for that pull request and `dalan steward status` says why. It looks at such a pull request, and at a closed one, once a day. When GitHub did not answer, the pass ends with an error and asks again the next time. GitHub's lists can also be a little late after a push or a merge, so an answer that may only be late is asked for on each pass for an hour, then once a day.

After an update from a version before 0.9.133, the first passes also take up older pull requests that the steward recorded with their base branch: merged ones are recorded as used, and failing ones get a fix job. To keep it from doing so, switch the two duties off before you update (see [the policy file](#the-policy-file)).

1. **Publish.** The steward reads every job receipt in the bridge home that was written at or after `publish_since` minus 48 hours, asks the bridge which of them are finished, and fetches each finished job about once. For each finished implementation job you own that has a sealed patch, in a repository you marked `publish`, finished after `publish_since`, it runs the same step as `dalan materialize ID --standing-only` and opens a draft pull request. It needs the standing grant in `materialize.json`. A per-pull-request grant never publishes from the steward. It publishes each job once. The branch is named `dalan/v1/<hash>` for the commit it holds, and a rerun that makes a different commit gets a new name; it never replaces a branch. The standing grant allows the branch push only. A draft pull request is opened only when the grant carries `"draft": true`; without it the steward records the branch as published with no pull request and decides it by the branch (below).
2. **Repair** (only for repositories with a `repair` entry). Only for pull requests this steward recorded as published and whose local receipt and fresh GitHub publisher proof agree:
   - The exact publication receipt, repository, PR number, branch, original commit and current recorded head must agree. The GitHub branch activity must name the attested publisher's numeric account ID for the receipt commit and the newest head move, and the PR opener must be that numeric account. Missing or changed facts stop the work with a status reason.
   - If a fix job it sent has finished, it builds the fix as a commit in your clone (under `refs/dalan/fix-ready/<sha>`), checks with a read-only call that the remote branch is still where the fix was made, and records `fix_ready`: nothing is pushed. It tells you to read the fix with `dalan get ID` and apply it with `dalan apply ID`. If the branch moved, it records `fix_stale` and decides again on the next pass. Once you push to the pull request, the steward leaves it alone: it sends no more fix jobs for it, and you record yourself that the result was used.
   - If the branch conflicts with its base, it records `conflict` and stops with `needs_owner`. It sends no merge job and changes nothing: you resolve the conflict.
   - If checks are still running, it waits.
   - If checks failed, it drops the checks that also fail on the base branch (`blocked_by_default_branch`) and sends one fix job for the rest, at most one for each repository and pass. A job that could not be sent is tried again after an hour, so that the next pull request gets its turn. A check counts as the same failure only when its workflow and its job name both match; a cancelled check is not a failure, because a newer run replaced it. The brief carries the lines of the failed logs that name the error. The steward never sends a fix brief without failure evidence: if no failed check has a readable log, it sends nothing and tries again on the next pass, because logs often appear a minute later. After three passes with no evidence for the same head it stops with `needs_owner`.
   - If a fix job ends without a patch (cancelled, failed, or finished with nothing to apply), the pull request goes to `needs_owner` with `fix job <id> returned no patch`, and no new job is sent for that head. The same happens when a sealed patch cannot be applied (`patch_does_not_apply`, `patch_empty`). Any other error while building the fix is tried again, at most five times, and then the pull request goes to `needs_owner`. One bad fix never stops the steward's work on other pull requests.
   - After `max_fix_attempts` jobs for one pull request it stops with `needs_owner`.
3. **Decide.** When its recorded pull request is merged and the fresh publisher proof still holds, it records the merge and `applied` for the original patch job, once, with the note `merged in <url>`. If the bridge refuses for good, because the job has a newer revision or its use is recorded with another commit, the steward ends that step and does not ask again; any other refusal is an error of the pass and is tried again after an hour (on the next pass when the bridge did not answer). A pull request closed without a merge is only noted. A branch published with no pull request is decided the same way: it records `applied` when its changes are already on the base branch, and otherwise nothing; it only reads the remote.

Each fix job has a fixed request ID (`steward-fix-<owner>-<repo>-<hash8>-<pr>-<head12>`; the repository name is lowercased and clipped to fit the 128-character limit, and `<hash8>` is the first 8 hex digits of the SHA-256 of the exact `owner/repo`), and a retry sends the same bytes. Two repositories never share an ID, even when their clipped names match. A repeat pass cannot send a second job for the same head.

The steward never repairs or records use of a pull request discovered in a list. It reads only the exact PR in its own publication receipt, and asks for the whole proof immediately before each effect. A pull request with nothing to do costs one read for each pass. If the publisher is also the owner's account, an unrecorded change of head is how the steward distinguishes a person's later push. Missing or incomplete branch activity refuses automation rather than guessing.

### Drafts for jobs that ask for nothing

A job that says nothing about publication comes back as a patch, and someone has to apply it. With `auto_draft`, the steward opens a draft pull request for it instead. It is off until you write it, for each repository, in `steward.json` on this computer. No worker, job text or agent can turn it on.

- **Which jobs.** A code change that asks for no publication, is tested on your computer by your [owner check](check-setup.md) or comes from a [worker you trust](#workers-you-trust), starts from one public GitHub repository, and does not continue an earlier job. Its target branch must be one of `branches`; a job that names no branch gets the first one. The permission in `materialize.json`, the publisher login and the worker's publication grant must already cover the repository. `auto_draft` adds no permission.
- **The requester knows.** The answer to the hand-over says that a draft will be opened and against which branch (`automatic_draft`). To refuse it, send the job with `--publication patch_only`. A job handed over while the setting or the steward's timer was off stays a patch, also when you turn them on later.
- **What the public sees.** The changed files, the base and head commits, and the result of your check (for an untested change of a trusted worker, what that worker says it ran). The title is made from the file names. The job's title, brief, ID, report and notes are not shown, because nobody wrote them for the public. A patch with a secret, or with a path or the name of this computer, is not published.
- **What stays a patch.** A patch that changes anything under `.github` or an `action.yml` (also when the job asked for a draft by name), one whose check failed, and one whose worker opened a pull request itself. Also a change that the target branch or an open pull request already holds; Dalan looks at the 100 newest open pull requests. When GitHub does not say which are open, the job waits.
- **What runs on GitHub.** The branch is in your repository, not in a fork. As soon as it is pushed, before anyone reads the change, the workflows that run on `push` or `pull_request` run the code that the worker wrote, and they can get your repository's secrets. Refusing changes under `.github` does not prevent this: a test, a build script or `package.json` that a workflow runs is enough. [Check your workflows](#before-you-turn-it-on-check-your-workflows) before you turn the setting on. The same holds for a draft that a job asked for by name.
- **Not too many.** At most `max_open` of these drafts are open at one time (default 5). The next job waits until you merge or close one, and after 3 days it stays a patch. When GitHub does not say how many are open, none is opened.
- **To stop.** Take `auto_draft` out of `steward.json`. Dalan reads it again right before each write, so no further draft is opened. A job that waited stays a patch.
- **By hand.** `dalan materialize` and `dalan_publish` do not publish a job that asked for nothing (`publication_intent_not_declared`); only the steward does, because it counts these drafts.

### Workers you trust

Without more, only a result that passed your check on this computer becomes a draft. With `trusted_workers` you name the workers whose finished changes become a draft without that pass:

```json
"auto_draft": { "branches": ["main"], "max_open": 3, "trusted_workers": ["builder"] }
```

- **It replaces a check that did not run, not one that failed.** The job may be sent with any `--execution`. When your check did run, its result decides: a failed check means no draft, and while it runs the job waits.
- **The draft says so.** Its text and its commit say that Dalan did not test the change. The text also lists the commands that the worker says it ran, with their exit codes, as the worker's own word. Only a plain command is listed: a common build or test program with lowercase words, options without a value, and files, for example `npm test` or `node --test src/a.test.mjs`. Every other command is only counted, because it can hold a password or a private address.
- **The worker that finished the job counts,** not the one it was first sent to.
- **The worker opens the draft itself, if it can.** The job itself names the branch to push and the target of the draft, in every answer to the worker that holds it, and you write nothing for it. A job that asks for `draft` by name, against a branch of `branches`, means the same for a worker you trust. If its report names a pull request, Dalan opens none, also when somebody runs `dalan materialize` or `dalan_publish`: both refuse with `worker_opened_pull_request` and the link; otherwise its patch becomes a draft like any other, and you read why the worker opened none: it can start its report with `No PR: <reason>`. When you take the setting back, a draft that the job also asked for by name becomes an ordinary requested draft: it needs a passed check and takes no place of `max_open`. What the worker opens is its own act: the scan for secrets, `max_open` and the result of your check hold only for the drafts of Dalan. Name only workers that you would let push from your own computer. [Publish a pull request](publish-pr.md#a-pull-request-that-the-worker-opened) says how the link is checked.
- **Nothing else changes.** Each other rule above still holds: drafts only, `max_open`, no change under `.github`, the scan for secrets, the worker's publication grant (`dalan relationships publish`), and `patch_only` as the requester's refusal. A job sent before you named the worker keeps what it was sent with, unless it already waited for a draft.
- **To see it first,** run `dalan steward tick --dry-run`. For each job it says `would_publish`, or which rule keeps it a patch. It does not look at GitHub, so `max_open` and changes that are there already show only in a real pass.

Dalan 0.9.130 and earlier do not know `trusted_workers`. Take it out before you go back to one of them: they stop the steward until you do. Let the open jobs of these workers finish first: an earlier Dalan holds the place of such a job when its worker goes silent, until you free it.

### Before you turn it on: check your workflows

1. In `.github/workflows`, find each workflow that starts on `pull_request`, on `pull_request_target`, on `workflow_run`, or on a `push` that is not limited to other branches. A Dalan branch is named `dalan/v1/<hash>`.
2. For each one, write down its `permissions`, its secrets, and whether a release later reads a cache or a file that it makes. Without a `permissions` entry, the repository's default counts: `gh api repos/OWNER/REPO/actions/permissions/workflow`.
3. If one of them has more than read rights, take that away, or run it only after an approval, before you turn on `auto_draft`.

As an example, this is the answer for Dalan's own repository (25 December 2026). It holds no Actions secret, the default token can only read, and all runners belong to GitHub.

| Workflow | Starts for a Dalan draft | Rights | What hostile code could do there before anyone reads it |
|---|---|---|---|
| Tests | Always (`pull_request`) | Read the code | Use GitHub's Linux machines with internet access, for up to 6 hours each: two jobs have no shorter limit, and the patch can change how many test machines are planned. Change the tests, so that they pass. It cannot fill the cache that `main` reads: a pull request's cache stays with that pull request. |
| Public scan | Always (`pull_request`) | Read the code | The same on one machine, up to 10 minutes. The scan itself comes from the branch, so a pass proves nothing if the patch changes it. |
| Stranger walk | When the patch changes one of the files it lists, such as `package.json` or `src/setup.mjs` | Read the code | The same on Linux and Mac machines, up to 15 minutes each. One job also opens a public address through a relay on the internet, without an account of the owner. |
| README first command | When the patch changes `README.md` | Read the code | Run the first command block of the changed `README.md` on a Linux and a Mac machine, up to 5 minutes each. |
| Publish | No. A pull request starts it only when it changes `publish.yml`, and the steward publishes no change under `.github` | Publish to npm | Nothing. |
| Release | No. A person starts it, on `main` only | Read; it asks for a release login that can write | Nothing. It reads no cache and no file of another workflow. |

Two things follow:

- **A green check is not a review.** The tests and the scan run as the patch wrote them. Read changes to tests, scripts and `package.json` before you trust the result.
- **The steward publishes no change under `.github`,** also when a job asked for a draft or a branch by name. It tells you once, with the command to publish it by hand after your review. When you do that, the changed workflow runs as soon as the branch is on GitHub. A publisher login without the permission for workflows makes GitHub refuse a branch that adds or changes a workflow file.

### A result you already dealt with

The steward never publishes a result whose latest decision is `applied`, `useful_no_change`, `useful_negative`, `not_useful` or `stale`. This also holds for a job that asked for a draft by name. Dalan reads the decision again right before each write, so it counts at any moment:

- Before the branch is sent, the job stays a patch.
- Between the branch and the draft, no draft is opened. The steward deletes nothing on GitHub, so the branch stays there. The pass names it once, under `needs_owner`; delete the branch if you do not want it.

You can still publish by hand what a job asked for: `dalan materialize` or `dalan_publish` after a decision is your newer choice.

### After a stop

Dalan opens one draft for each result, also when the computer stops halfway: the next pass finishes what was not sent, within 15 minutes of its first step. After that it sends nothing more and lists the job for you. A job that was stopped before it sent anything starts again within an hour, when there is a free place. It never merges.

Dalan 0.9.125 and earlier do not know `auto_draft`. If you go back to one of them, take it out first: they stop the steward and refuse jobs that ask for a draft without naming a branch until you do.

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
| `pr_base` | Optional. For a job that names no target branch at submit, open its pull request against this branch and compare its checks against it. A job that names a target uses that target for both, whatever `pr_base` says. Without it, such a job is not published (`publication_binding_unavailable`): Dalan never uses the repository's default branch on its own. Publication refuses a job whose base commit is not on that branch. |
| `exclude` | Optional. Request-ID patterns the publish duty skips. Only `*` is a wildcard. A skipped job shows as `excluded` in the pass output and is not marked finished, so removing the pattern later publishes it. |
| `auto_draft` | Optional. `branches` (1 to 16 branch names) and `max_open` (1 to 50, default 5). Opens a draft for a job that asked for no publication, and for a trusted worker also when the job asked for `draft` against one of these branches; see [above](#drafts-for-jobs-that-ask-for-nothing). `trusted_workers` (1 to 16 worker names, default none) lets a result of these workers through without a passed check, and tells them to open the draft themselves; see [Workers you trust](#workers-you-trust). Needs `"publish": true`. |
| `repair` | Optional. `worker` and `execution` (`host`, `worker` or `none`) for fix jobs, and `max_fix_attempts` from 1 to 10. Without it, the steward does not repair that repository. |

To switch a duty off again, change this file; the next pass follows it, and no restart is needed:

- **No repairs:** delete the `repair` entry of the repository. A repair job that was already sent goes on; its result is not used.
- **No decisions:** write `"decide_merged": false`. Leaving the field out keeps them on.
- **No publishing:** write `"publish": false` and delete `auto_draft` if it is there. Pull requests that are open stay open. Without a `repair` entry this also stops the decisions: the steward then has no duty left in that repository.
- **Nothing at all for a repository:** delete its entry under `repos`. The file needs at least one entry; for the last one, switch the three duties off instead.

The steward refuses unknown keys, relative paths, a malformed repository name and out-of-range numbers. Each error names the field and the fix.

## Commands

```sh
dalan steward check [--json]            # validate the policy and show what the next pass would do; exit 0 when valid
dalan steward tick [--dry-run] [--json] # run one pass (a dry run only reads and prints what it would do)
dalan steward status [--json]           # last pass, record counts and the state of each open pull request
```

```sh
dalan steward adopt OWNER/REPO#N [--json]   # tell the steward that the head of this pull request is Dalan's
```

With no policy file, every command prints `no steward policy at <path>; nothing to do` and exits 0.

### Adopt a pull request you published by hand

A pull request published before the steward ran has a head commit the steward never pushed, so the steward leaves it alone. If you know nobody has pushed to it since, run `dalan steward adopt OWNER/REPO#N`. The steward records the pull request's current head as Dalan's and clears a `human_owned` mark that an earlier version left, but adoption alone does not establish the original publication or the GitHub publisher proof required for automatic repair. Adopt checks that:

- the repository is in the policy with a `repair` entry;
- the pull request is open and its branch is a Dalan branch (`dalan/<request id>` or `dalan/v1/<hash>`, found through the publication record);
- this bridge home holds the receipt for that request ID.

Adopt cannot bypass the recorded publication and GitHub activity checks. A later unrecorded push prevents automatic work.

A second pass while one is running exits with an error: `another steward pass is running`. `tick --dry-run`, `check` and `status` open the record read-only and write nothing.

### When something goes wrong

A pass that hits an error (a failed materialize or push, a bridge call that fails, a receipt the bridge cannot read) still finishes the rest of its work, then writes `last-pass.json` with `ok: false` and the errors, and `dalan steward tick` exits 1. The bridge reads that file and raises `ok: false` as `steward_failing`. A pass that never runs, or stops running, leaves the file old, and the bridge raises `steward_stale` once it is more than a few periods old. Both replace the old silent failure, where a missing `node` stopped the old loop for 20 ticks without telling anyone.

If the bridge answers for one receipt with an error of its own (it does not own it, say), the steward writes that job down as `ineligible` with `owner_state_error: <message>` under the current policy, reports it as a pass error the first time, shows it in `dalan steward status`, and does not ask about it again until you change the policy file.

To run it on a schedule, call `dalan steward tick` from a timer or cron entry every five minutes. A pass writes `steward/last-pass.json` in the bridge data folder (`ok`, counts, errors and `period_seconds: 300`), so a monitor can tell when the loop stopped. This version does not install a timer for you.

## What it never does

- It never merges, approves or reviews.
- It never changes a pull request that a person opened, or one that a person pushed to.
- It leaves its own pull request alone once a person has pointed it at another base branch.
- It never writes to a remote: no push of any kind, no merge, no rebase, no retarget, no delete. A fix or a conflict becomes a `fix_ready` or `conflict` record for you.
- It never publishes with a per-pull-request grant, and it uses no permission you could not use by hand with `dalan materialize`.
- It never writes code. Every change comes from a worker job.

## Reading the status

`dalan steward status` prints the last pass, one line per open pull request, and one line for each finished change of the last week that has no pull request, with the reason: the worker's own, or Dalan's, for example that its GitHub token may not write to the repository. `dalan get` and `dalan wait` say the same about one job (`no_pull_request` with `--json`). The states:

| State | Meaning | What to do |
|---|---|---|
| `fix_running` | A fix job is queued or running. | Wait. |
| `waiting_checks` | Checks are still running. | Wait. |
| `blocked_by_default_branch` | The failing checks also fail on the base branch. | Repair the base branch. |
| `fix_waiting` | Its checks fail, and another pull request of the repository got a fix job in this pass. One is sent for each repository and pass. | Wait. |
| `recorded_head_changed`, `publisher_push_identity_unverified` | Somebody pushed to the branch, you included. An earlier version called this `human_owned`. | It is yours now. |
| `recorded_pull_changed`, `recorded_pull_identity_unverified` | The pull request is not the one that was recorded, for example because it now goes to another base branch. | It is yours now. |
| `recorded_base_unknown` | It was recorded by a version that did not write the base branch down. | Look after it by hand. |
| `recorded_repair_unverified` | Its head is recorded as Dalan's, but not as a fix that the steward built (after `adopt`, for example). | Look after it by hand. |
| `publication_receipt_unverified`, `publication_receipt_ambiguous` | This computer's own record of the publication is missing, or two jobs claim the same pull request. | Look after it by hand. |
| `publication_receipt_incomplete` | This computer's own record of the publication has no full address, number, head or branch. The line may name the job instead of a pull request. | Look after it by hand. |
| `repository_not_in_settings` | Dalan published it, but `steward.json` does not name its repository (any more). | Add the repository again, or look after it by hand. |
| `publisher_identity_unverified` | `publisher.json` does not cover the repository, or another account opened the pull request. | Check `publisher.json`. |
| `branch_activity_unverified`, `branch_head_activity_changed`, `merge_commit_unverified` | GitHub's list of pushes, or the merge commit, is missing or does not fit yet. | Wait an hour; after that it is asked once a day. |
| `branch_activity_unordered`, `recorded_pull_state_unverified` | GitHub's answer contradicts itself. | Nothing; it is asked again once a day. |
| `publisher_proof_unreadable` | GitHub could not be asked. The pass also ends with the error. | Check `gh auth status`. |
| `needs_owner` | The attempt budget is spent, no log of a failed check could be read in three passes, a fix job ended without a patch, or a patch could not be applied. A publish that ended in a state the steward cannot resolve (a draft that GitHub did not confirm after the branch was pushed) also adds to the `needs_owner` count of the pass. | Look at it by hand. |
| `passing` | No failed checks and no conflict. Who pushed is looked at only before the steward acts. | Look at its commits, then merge it when you are ready. |

## Limits to know

- A job submitted more than 48 hours before `publish_since` is never looked at, even if it finishes later. Publish it by hand.
- A job that can never publish (not an implementation job, no patch, sent with `patch_only` or without a word about publication, a repository the policy does not publish, revised, cancelled, or finished before `publish_since`) is recorded once as `ineligible` and not fetched again. The record of a repository the policy did not publish is forgotten when you change the policy file.
- A pull request you published by hand before the steward existed has a head commit the steward did not push, so the steward leaves it alone. See [adopt](#adopt-a-pull-request-you-published-by-hand).
- The steward needs `gh` signed in as the user who runs Dalan, as `dalan materialize` does.
