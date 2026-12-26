# Pull workers: how a worker without push finds work

Most cloud agents cannot receive a push from your bridge. They act only when something starts a run: a schedule, a hook, or a person. This page shows how to wake such a worker, the "pull worker", and what each run must do. The patterns do not depend on the vendor.

Worker support depends on the client and its scheduling features. See [Workers](workers/README.md).

Start a new [ChatGPT worker](chatgpt-worker-onboarding.md) or [Claude worker](claude-worker-onboarding.md) with a manual, repository-free, execution-none smoke. These recipes do not establish background-worker availability. Leave schedules and hooks off until that first job works. For Muse, Dalan then prints one text to paste, which asks it to look for jobs every 15 minutes; this has worked on one account ([Muse](workers/muse.md#let-muse-check-by-itself)). The other patterns below are optional.

## What one run does

Each run checks the worker's MCP connector. The bridge stores the job, progress and owner notes. An independent run needs no earlier grant, but a run that reconnects with a still-valid grant must retain its acquisition ID, claimant and claim ID. A new run cannot use an active grant merely because `get` shows it.

1. Call `list_pending`. For a saved continuation, read any `attention` notes with `get` and continue under the saved grant. For new work, act only when the listing accepts claims and shows claimable work. If neither needs work, stop. An empty run costs one tool call.
2. For ordinary queued work, prefer `claim({ next: 1, claimant, acquisition_id })` when you can start one job and the bridge and client advertise `next`. Let the bridge choose from its current queue. Use a stable `claimant` and a fresh random `acquisition_id` for each new acquisition. On a transport failure with an unknown outcome, retry the exact same call with that ID and the same arguments. Retain each returned grant and epoch for continuation.
   - After a successful claim, start the granted work. If the reply's `next_action` offers more claims and you can start more compatible jobs now, make a fresh acquisition before the first job finishes. Claim at most the number offered and only as many jobs as you can start.
   - If the reply grants nothing, call `list_pending` again promptly. Stop when claims are unavailable or no eligible work is ready. If you try a new acquisition from the fresh listing, use a fresh ID.
   - Keep the existing acquisition routes for named jobs, resume, and policy work. Use `request_id` for ordinary work on a client that does not advertise `next`. A live competing named claim returns `claim_busy`. If the client shows a generic error, keep the actual reason unknown. Refresh `list_pending` before continuing and use only grants returned by a successful claim.
   - The default lease is 60 minutes. You can request `lease_ms` from 1 ms up to the owner-configured maximum. The grant records that duration and returns `lease_expires_at`. Matching live retries keep the stored duration. Expired idle own claims can rotate as described below.
3. Read the job with `get`. Do the work. For repository jobs, use `list_files`, `read_file`, `apply_patch` and `workspace_result`.
4. Call `progress` while you work. For ordinary claims, use the granted deadline and send a short `progress` note with the current claim ID before it expires. On catalogs that advertise `claim_id` on `get`, a read with that live claim ID records liveness but does not extend the deadline. Successful scoped work can renew an ordinary claim; a plain progress note can renew only after recent successful work. A request-only read cannot prove the current epoch after a reacquisition. Native protocol leases have a fixed deadline: activity and repeated `claim` do not slide it. Use explicit `renew_claim` with the current grant, command key and revision before expiry.
5. When your worker catalog exposes `ask_question`, use it with the current claim and a stable `question_id`. If the reply is lost, send the same call again: the same ID with the same text gets the same answer, and another text is refused. The requester replies with `dalan answer` or `dalan_answer`; for a parked ordinary question, the worker consumes the answer only under a new valid claim. An eligible subscription can get an answer wake; a wake is only a hint to read the job, not proof a worker started. For a legacy `QUESTION:` progress note without an ID, the requester may leave an owner note with `dalan note` or `dalan_note`. The worker sees unread owner notes under `attention` and the text in `get`. A parked ordinary question ends the grant at once; stop work and release that claim. The job must wait for both the answer and verified stop of the old run. A legacy progress note does not pause the lease, stop compute, or renew authority on answer. Continue only with a still-valid grant.
6. Call `finish` with the report. If `finish` returns work that is already claimed for you, start it using the supplied grant. On a wake or a hint about more queued work, start a new cycle at `list_pending`. For builds, inspect `workspace_result` first. The bridge computes the patch from the workspace changes.

**Stopping.** A cancel ends the worker's grant at once, but it cannot interrupt what the worker is doing on its own machine. The worker learns of it from a later call to the bridge: `get` then shows `cancellation_requested: true`. Call `get` at least as often as the person expects to see the work stop, and before a step that is hard to undo. Then stop.

**Waiting for an answer.** A job whose question has no answer yet also reads `queued`, but it is not ready to run: it is not offered to any worker, and a `claim` is refused with `job_parked`. The sender's `dalan get` shows `waiting_for_question` with the question ID and `expires_at`. An app that shows job states should show such a job as waiting.

Messages that the owner sends with `dalan tell` show up in `list_pending`; read them, then call `ack_message`.

For repository work, pin a full published commit SHA and include the authorized paths the worker will read or edit. A worker can use the bridge workspace for those files when its own checkout or reviewed GitHub reads are unavailable. Use the returned scope and check the available workspace paths before relying on an import, test fixture, or companion file. Ask for a corrected assignment if a required path is missing.

Each progress note retains up to 4,096 UTF-8 bytes. If a tool reply marks `note_truncated`, keep later notes shorter and put detailed test evidence in the final result or a sealed artifact.

Finish the assignment through the original requester’s route. A separate message to a T3 thread needs its own thread authorization and delivery confirmation. Report a cancelled or unavailable send as undelivered. If a direct T3 send is unavailable, put the update in `progress` on its original job. Use an operator-registered relay only if discovery shows that grant. A cancelled relay with no delivery attempts did not dispatch a message.

Put this loop in the worker's standing instructions, for example in its scheduled task prompt. The bridge also returns short guidance in each `get` response. A hosted chat worker acts only when it gets a message, so standing instructions alone do not make it loop. Give it a recurring trigger or a ping per queued job; see [Hosted chats act only when messaged](claude-worker-onboarding.md#hosted-chats-act-only-when-messaged). For an already authorized recurring worker, run `dalan worker prompt NAME` and paste its output into the worker's standing instructions. Use `--json` for a structured response. The optional worker profile setting `max_concurrent` (an integer from 1 to 8, default 1) changes only the prompt's concurrency ceiling. It does not grant capacity, permissions, or create a schedule. Dalan assumes that a worker can act outside Dalan with its own credentials, such as its own GitHub access. If yours cannot, set `unmediated_effects` to `false` in its record: a job it goes quiet on then returns to the queue without the note that the old run may still push. See **Expiry and stop proof** in [operations](operations.md#claims-and-leases).

### Claim several ready assignments in one call

The opt-in `batch-claim-v1` catalog accepts `list_pending({ free_slots })` and `claim({ next, claimant, acquisition_id, lease_ms? })`. Reserve free slots in your executor before polling. Pass zero if none are free. Claim only slots you reserved for this cycle and reuse the same acquisition ID on a transport retry. On denial, release that local reservation. The bridge reports whether the offer came from declared slots or service capacity advice. If this run can start several jobs, use the returned claim command before opening an individual assignment. If it can start one, declare one free slot. Each returned grant has its own ID and epoch.

A worker that can send timed heartbeats may pass `heartbeat_ms` and `run_timeout_ms` together on claim. Read the effective heartbeat interval and deadlines from the returned claim. Use authorized substantive activity with the current claim ID within that interval; a `get` only observes liveness. A renewal cannot extend the wall-clock run deadline. For confirmed capacity pressure at finish, send `capacity_feedback: capacity_rate_limited` with the retry delay if known, or `capacity_unavailable` for exhausted executor capacity.

The bridge offers eligible queued assignments in order up to the current grant capacity. A prior skip is diagnostic on the current batch route. Owners can opt into a ceiling on simultaneous unstarted ordinary claims through `max_unstarted_claims` in `limits.json` (0, the default, leaves this additional ceiling off), or for one worker through `worker_max_unstarted_claims`, a map from worker name to the ceiling (0 to 8), which replaces `max_unstarted_claims` for that worker. For a worker with a `worker_start_window_ms` entry in `limits.json`, that value is its start window: after claiming a job, the worker has that long to show work on it. Work names the claim: a progress note, a question, a checkpoint, a running check or lent command, or a workspace call made after the window. One workspace call inside the window does not count, because it is how a worker opens a job, even one it then leaves. While the worker holds a claim past its window with no work, the bridge refuses its next claim with `unstarted_claim_limit`. If the worker is meanwhile busy on another of its claims, the bridge hands the unworked claim back to the queue at the next sweep, with the reason `unworked:`. A hand-back does not wait for the silence limit and does not count toward `max_claim_expiries_per_job`. A worker that runs several jobs at once must post progress on each. A worker without a `worker_start_window_ms` entry is not under this rule; `worker_post_start_hold_ms` (grace after a bridge restart) does not set a start window. Native protocol jobs and policy work use their existing acquisition paths. Repeating the same batch arguments returns the original sealed slot outcomes, including an empty batch or grants that have since ended. Current grants are separate from that receipt. For more work, call `list_pending` again and use a fresh acquisition ID.

A batch slot applies to the queue entry it actually selected. If the job leaves the queue and returns while the claim is being prepared, that old slot reports `queue_entry_changed`; a fresh acquisition can select the job in its current queue order. Other slots and exact replays still work as before.

For ordinary batch claims the bridge stops checking candidates once it has enough ready rows for that batch, in the same reservation and queue order. An ineligible head does not stop the search, and a no-work receipt means the relevant ready search ran out of rows. This does not promise a queue-wide scan cost or a timed fairness bound.

Before starting each later slot, the bridge rechecks the original worker-run deadline and current admission room. An expired deadline or a filled allowance can end that slot without starting its preflight. Already-issued receipts stay as recorded; an expired grant is not returned as live.

A revoked worker connection cannot prepare further slots or receive a batch reply. An operator pause prevents fresh slots from preparing but leaves exact held receipts replayable; a pending owner withdrawal invalidates the affected queue entry without blocking other jobs.

Bridge-selected batches and automatic handoffs do not mark an earlier job as skipped by the worker. An explicit claim for a later job can still count as a pass-over under legacy queue rules.

When that ceiling is on, free lanes and claimable lanes can differ: the worker may have room for running jobs but have no allowance to take another job before starting one it already holds. The batch offer reports `unstarted_claim_limit` when that is the blocker. A job counts as started once its worker reports real progress on it, asks a question, saves a checkpoint or works in its workspace. Reading the queue, an empty note or the automatic note of a dispatcher does not count. An existing grant and its exact replay are still usable.

When a worker opens a job with `get` and holds other jobs over the same connection that nobody touched for 5 minutes, the reply names them in `also_held`, and `guidance` says to go on with them or release them. A job with a running check or a stated end time is not named.

Operators can set a per-worker ceiling in `limits.json` with `worker_max_claims`, for example `{"worker_max_claims":{"hosted_worker":3}}`. This is a hard live-grant limit across principals for that worker, not an additional slot budget. An offer may be lower because the worker declares fewer slots, other limits apply, or work is not ready. Unconfigured workers keep their existing capacity.

For a worker whose runs are short, set the longest job it is given in `limits.json` with `worker_longest_stated_minutes`, for example `{"worker_longest_stated_minutes":{"hosted_worker":5}}` (1 to 1440). It applies when a job is sent, and only to jobs whose sender states a time with `--minutes`; see [Submit options](usage.md#submit-options). A worker without an entry has no longest time.

When a job goes to Muse and states no time, the reply to the sender advises to give a job of more than about ten minutes to another worker, or to split it. This advice is out of date: it came from one bridge whose own instructions told Muse to stop early. You can ignore it; the job is sent either way.

To estimate a ceiling, group completed claim-to-completion intervals into clock hours and add their overlap within each hour. Compare hours with enough eligible queued demand to exercise capacity (for example, 30 minutes). Exclude abandoned and cancelled claims; use rounded-up p90 only for a sufficient sample, and retain the existing configured capacity for sparse samples. This estimates concurrency observed completing, not a safe maximum or proof of idle time. Verify throughput and tail pickup after a change before expanding it.

Older profiles and single-request calls are unchanged. Only enable the opt-in catalog after coordinating the deployment pin and refreshing the connector's tool schema. Until both advertise `next`, continue using `request_id`.

## Ways to start a run

| Pattern | How it works | Latency | Cost when idle | Use when |
|---|---|---|---|---|
| Native schedule | The vendor runs the worker on a timer, and every run does the loop above. | Up to one interval | One empty run per interval, from your plan allowance | The vendor has schedules and you can accept the delay |
| Signal hook | A small script on a timer polls the bridge's wake signal. It starts a worker run only when work is waiting. | One hook interval plus the vendor's start time | One HTTP request per interval, with no model run | The vendor runs hooks or scripts without connector credentials |
| Manual | A person tells the worker "check the bridge". | Whenever someone does it | None | Trials and recovery |

**After a reboot or login, nothing here restarts by itself.** Dalan starts the bridge service but starts no worker, and it supplies no scheduler, hook installer or `wake` command. Native schedules and hooks live in the vendor's tool, and Dalan does not support them across a reboot. The supported journey is manual: check the bridge, prompt the worker, check the result (see [After a reboot](service-setup.md#after-a-reboot)).

Use more than one. A signal hook gives speed, and a slow native schedule (for example every 15 minutes) catches anything the hook misses. Two runs that wake at once do no harm: `claim` is atomic, so only one of them gets the job.

## The wake signal

The wake signal is a public URL that answers one bit: is a job waiting for this worker? It needs built-in auth mode. In oauth and legacy modes the route does not exist.

Create the URL on the bridge host:

```sh
dalan connect signal-token --worker NAME          # save this worker's URL privately; print the file path
dalan connect signal-token --worker NAME --rotate  # replace it; the old URL answers 404 at once
```

Each worker has its own URL. A hook with one worker's URL cannot see other workers' queues.

The answer contains a `work` boolean and a `ready_queued` count for that worker. It contains no job IDs or titles. A wrong token gets `404`, the same as any unknown path. Each accepted poll reads the current queue. A worker with a configured polling route can receive work without registering a push subscription.

On the bridge computer, run `dalan connect signal-token --worker NAME` once. Transfer the private file it names to the worker host over a trusted channel and keep it mode 0600. The hook needs only that file, not Dalan's owner socket or connector credentials.

On the worker host, set `SIGNAL_FILE` to that file's absolute path and replace `wake` with your worker client's supported start command. Run this hook at the [poll interval below](#poll-interval-and-url-secrecy). Do not echo the URL or enable shell tracing.

```sh
SIGNAL_FILE=/absolute/path/to/private-signal-url
SIGNAL_URL=$(cat "$SIGNAL_FILE") || exit 1
curl -fsS "$SIGNAL_URL" | grep -q '"work":true' && wake
```

`wake` is not a Dalan command. It stands for the vendor's way to start a worker run. Use a vendor schedule or your own script only if you accept that it is outside Dalan's supported path, and give it only the signal URL, not the connector credentials. The bridge service (see [service setup](service-setup.md)) keeps the queue available; it does not wake workers. The run that the hook starts authenticates through the connector as usual.

### Resume wake (idle own claims)

A vendor run can stop in the middle of a job. Resume wake exposes an expired own claim for recovery; it does not allow another run to take over during the prior lease.

- **Signal.** `work` is also `true` when the worker holds an active claim, whose lease has expired, with no claim activity for `DALAN_RESUME_IDLE_MS` (default `120000`, 2 minutes). Claim activity is `progress`, any workspace tool, `finish`, or a repeated `claim`. A read-only `get` does not count. The answer is still one bit, cached 10 seconds, per worker.
- **`list_pending`.** For the calling worker only, the list starts with one entry per expired idle own claim: `{kind:'assignment', request_id, resume:true, idle_seconds, previous_epoch, note}`. The note tells the run to read progress and owner notes with `get`, then call `claim(request_id, claimant, acquisition_id)`. Generate one random `acquisition_id` per independent run and reuse it for retries. Keep it in private saved run state, with the claimant and claim ID, across reconnects of that still-valid run, and never print it in diagnostics or examples.
- **`claim` rotates the epoch after expiry.** A new epoch requires the prior lease deadline to pass and all old host checks to have verified stop receipts. Sending, uncertain and terminal-unknown job deliveries hold regrant until positive reconciliation. A same-worker, same-subject, same-claimant retry with the matching acquisition ID retains the live grant (`duplicate:true`); omitted IDs match an unkeyed claim. Exact retries are recognized before rotation, but in built-in mode a retry must come from the live connection that holds the grant; it does not re-run destination or repository policy. A different run uses a new acquisition ID and waits for expiry; it cannot reuse a grant obtained from `get`. A new epoch moves the worktree and sealed uploads, retires queued old-generation questions and fences the old `claim_id`. Unsealed uploads remain bound to the old epoch. See the [protocol truth table](../PROTOCOL.md#claims-and-worker-tools).
- **Record.** Lifecycle gets a `claimed` event with reason `resume` (it does not count toward claims per hour), and the progress history gets a `[bridge] run resumed: epoch N stopped after Ss ...` line.
- **Switch.** `DALAN_RESUME_IDLE_MS=0` turns all of it off: the signal, the `list_pending` entries and the rotation. Exact acquisition identity checks still apply: omission matches only a stored NULL, and a different live acquisition is refused. The switch never permits early regrant. Set it in the bridge service environment and restart.
- **Progress nudge (opt in per worker).** In `workers.json` set `"guidance": "resume"` for the worker. `claim` and `get` then add acquisition and progress guidance. The progress interval is half the idle threshold, rounded down to a multiple of 30 seconds, with a minimum of 30 seconds. Thresholds of `120000`, `240000`, and `45000` ms produce intervals of 1 minute, 2 minutes, and 30 seconds. For the default threshold the text is: "Generate one random acquisition_id per run and pass it on every claim call, including retries. Post progress at least every 1 minute with what is done and what remains, so a resumed run can continue; if your run may end, post progress first." With the switch at 0, guidance uses the default threshold. The only valid guidance value is `"resume"`.
- **Next job in the `finish` reply (opt in per worker).** In `workers.json` set `"finish_handoff": true` (or `{"wait_ms": 20000, "max_jobs": 6, "idle_lease_ms": 60000}`; `wait_ms` 0 to 45000, `max_jobs` 1 to 8, default 1; `idle_lease_ms` 1000 to 120000, default 120000; `only_when_empty` true hands a job only when nothing is queued at the finish, so queued work is listed for the worker to claim and a handed job is never left untouched beside it; default false) for the worker. After `finish` stores the report, the reply carries `next_job`, the normal `claim` result for the oldest queued job, claimed for this worker. With `max_jobs` above 1 the reply also carries `next_jobs`, every job handed over (`next_job` is the first): one `finish` refills every lane it frees, up to `max_jobs`, the free lanes and the queued jobs, so a worker that runs several jobs at once keeps its width instead of shrinking to one job per finish. The extra claims are keyed `handoff-<claim_id>-n<n>`, so a repeated `finish` returns the same jobs and takes no more. The claim starts on an idle lease (`idle_lease_ms`, default 2 minutes): a job that the worker never touches returns to the queue when it ends, so a session that ended after `finish` does not hold a lane. The first call on the claim (a `get` counts) moves it to the 10-minute working lease; any later tool call on the claim renews it. The bridge makes that claim with the same checks as a worker's own `claim`: repository policy, scope, pause, capacity and the live-connection fence. It keys the claim to the finished claim (`acquisition_id` `handoff-<claim_id>`), so a repeated `finish` returns the same `next_job` and two finishes never get the same job. With nothing queued, `finish` waits up to `wait_ms`, polling twice a second, and returns `queue_empty: true`; it stops at once if the bridge is paused or the client disconnects. If a claim fails, the reply keeps the old `next_queued` hint. A worker that does not opt in gets no claim and no wait. Choose `wait_ms` below the host's tool-call timeout: ChatGPT documents none, and users report about 60 seconds. The log line `finish_handoff` records `claimed`, `empty` or `none` with the wait.

  **Handoffs across turns:** Choose `"finish_handoff": {"lease": "working"}` for a worker that always ends its turn after finishing and can reliably recover the returned claim on its next turn. The handed job immediately gets that worker's normal working lease (10 minutes when not configured, subject to the bridge-wide lease cap). The default `"lease": "idle"` releases untouched jobs faster and is better for same-turn workers. Do not set `idle_lease_ms` with `"lease": "working"`. A longer untouched claim holds one lane for longer when the worker does not return; choose it only for a worker that really resumes its handoffs.
- **Measure.** `dalan metrics --json` has `resume_wake.by_worker.<worker>`: `resumed`, `lease_expiry_retries`, and `time_to_finish_resumed` against `time_to_finish_lease_expiry` (first queued event to completed, p50/p90). `resume_wake.duplicate_epoch_claims` must be 0. The text form prints `resumed=` and `duplicate_epochs=`. Falsifier: resumed jobs do not finish sooner than lease-expiry jobs.

Maintainer check: from a source checkout installed with `npm ci`, run `node scripts/resume-wake-test.mjs`. The npm package does not include this script.

### Poll interval and URL secrecy

- Poll every 60 seconds. The bridge's rate limit (below) allows that interval.
- Anyone with the URL can learn whether work is waiting, and nothing more. Store it like a password; if it leaks, run `--rotate` and update the hook.
- The bridge limits each source address to about one request every 5 seconds (burst 3), and the whole bridge to 30 per minute. Excess requests get `429` with `Retry-After`. Behind a tunnel, every caller shares one bucket, so keep to the intervals above.

## Jobs the worker never takes

An unclaimed job stays queued unless a cancellation rule applies. **Preparation expiry applies to every worker:** when the sweep runs, an expired requester deadline cancels queued work with reason `expired`. A learned `queue_p90` deadline can be refreshed up to twice if history supplies a fresh window and at least 15 minutes remain before the 12-hour cap from creation. Otherwise the queued job is cancelled. Claimed jobs and jobs without a deadline are exempt. Learned defaults are suppressed for background submissions and while paused; for `dot`, an owner-confirmed usage break also suppresses them. Explicit deadlines still apply, and pause or break time does not extend them. The maintenance sweep runs while delivery is paused. See [preparation expiry](operations.md#usage-breaks-and-usage-estimates).

**Skip expiry is separate and default-worker only:** a queued default-worker job is cancelled with reason `skipped_by_worker` once its skip marker is at least 6 hours old and it has been passed over at least 3 times (set the hours with `DALAN_SKIP_EXPIRE_HOURS`). Other workers are exempt from skip expiry, not from preparation expiry. The 2-hour re-wake window only moves older jobs to stale backoff; it does not cancel them. The requester can inspect the state with `dalan get` or cancel with `dalan cancel REQUEST_ID`.

## Vendor notes

Scheduling and hook support vary by product, account and workspace policy. Check the vendor's current documentation and the controls available in the intended account before choosing a pattern. Dalan supplies neither a scheduler nor a worker-start command; the vendor's own schedule does the work. Until that account's scheduled or hook-driven path has completed a real job, use the manual pattern above.

| App | By itself, after one pasted text | Shortest interval | An empty check | Asks a person first |
|---|---|---|---|---|
| Muse | Yes on one account (its plan was not recorded): `dalan worker prompt NAME --for muse` | Not published; 15 minutes works | Uses some allowance; amount not published | Did not on that account; Meta says it can |
| ChatGPT scheduled task | No: a write can pause the task until you approve it | 1 hour on paid plans, 1 day on Free | Can use your plan allowance | Yes by default, for each new chat |
| ChatGPT worker that subscribed to Dalan's event | Works on one account; not tested on a new one | No interval | None | Not known for a new account |

Vendor facts read on 2026-12-23 from the pages linked in the [Muse](workers/muse.md) and [ChatGPT](workers/chatgpt.md) guides.

More detail: the "Wake signal for hook-driven workers" section of [portable-auth-profile.md](portable-auth-profile.md) and the hook-driven worker example in [scripts/live-trial/README.md](https://github.com/tnunamak/dalan/blob/main/scripts/live-trial/README.md).
