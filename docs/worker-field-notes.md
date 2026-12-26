# Field notes on hosted workers

For operators who size work. How three hosted workers behaved on one long-running bridge; your numbers will differ. To connect one, see [Workers](workers/README.md).

## ChatGPT

### What it is
This worker runs in ChatGPT. The [manual onboarding](chatgpt-worker-onboarding.md) proves one text job, not unattended service.
### Unattended settings
The client refreshes OAuth and, if subscribed, independently renews Events before `refreshBefore`. The documented smoke uses read-only scope, executor `none`, no repo or T3 grant.
unknown: repo grants, capabilities, other executor modes and provider limits. Wake mode and measured capacity are below.
### How a run starts
The bridge sends an OpenAI MCP Events webhook (`assignment.available`) to this worker's subscription when a job is queued, and re-sends it at most every 90 s while work waits, backing off to every 20 min once a job has waited 2 h. A new job always gets its own prompt wake; the back-off applies only to jobs that already waited 2 h. `finish_handoff` (`max_jobs` 8, `on_poll`) hands the next queued jobs in the `finish` reply, so a busy worker refills its lanes without a new wake. Pull stays the authority: a wake only starts a run that calls `list_pending` and `claim`.
### Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events; `dalan metrics` shows the same pickup figures per worker (`pickup24h/NAME`, `waited24h/NAME`).
- Peak of 8 jobs held at once.
- 11,261 claims of 10,294 jobs; 10,226 completed and 3,439 blocked reports.
- Pickup from queued to first claim: p50 38 s, p90 13 min; 76% within the 180 s pickup budget.
- 980 claims (8.7%) ended because the lease expired and the job went back to the queue.
- ChatGPT ends a held tool call after about 60 s (error 424). A `finish` that waits for the bridge's automatic test run can outlast that. The test run continues; the worker should call `finish` again, and the next `finish` uses that run's result instead of starting another.
### Who can change it
The account holder handles the worker's ChatGPT sign-in and vendor settings; the authorized bridge operator controls the Dalan profile, connection approval, grants and configured limits.
### How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). In `dalan status --json`, require fresh `last_worker_call_at`/`last_list_pending_at` at intended cadence, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). A 401 or `connection_inactive` fails sign-in; event 2xx alone is not pickup.
### Known faults
unknown: independently verified unattended round trip after the requester stopped. Treat a manual smoke, event 2xx or queue labels as evidence of only the step they observed.
Source: [onboarding](chatgpt-worker-onboarding.md), [liveness](connection-longevity.md), [operations](operations.md#use).

## Claude

### What it is
A claude.ai chat connected to the bridge as a remote MCP custom connector (see [Claude worker onboarding](claude-worker-onboarding.md)). In the week measured below, it worked only while a person kept a chat open and asked it to take work.
### How a run starts
A person opens the chat and asks it to call `list_pending` and `claim`. Push delivery and scheduled wake are not available, so the bridge cannot start it. Queued work for this worker waits until someone opens a chat.
### Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events.
- One job at a time (`finish_handoff.max_jobs` 1).
- 14 jobs claimed across both profiles, all completed; no lease expiries.
- Pickup from queued to first claim: p50 6 to 90 min, depending on when a chat was opened; 11% to 20% within the 180 s pickup budget.
- claude.ai ends a held tool call after about 240 s.
- The chat uses the account holder's Claude plan quota. Route work here only when the owner asks for it.
### Who can change it
The account holder controls the claude.ai connector and when a chat is open; the bridge operator manages the Dalan profile, grants and limits.
### How to check
`dalan status --json` shows `last_worker_call_at` for the profile; a stale value means no chat is open. Do not count on this worker for unattended work.
Source: [Claude worker onboarding](claude-worker-onboarding.md), [pull workers](pull-workers.md).

## Muse

### What it is
Muse is a hosted worker at muse.ai, connected via remote HTTPS MCP. A queued job alone does not launch it.
### Unattended settings
Approved OAuth uses `dalan.read` and `dalan.work`; the client refreshes credentials and separately renews Events before `refreshBefore` if subscribed. Documented text smoke: read-only, executor `none`, no repo grant.
unknown: repo grants, capabilities, other executor modes and vendor limits. Wake mode and measured capacity are below.
### How a run starts
A signal hook on Muse's side polls this worker's wake signal (`dalan connect signal-token --worker muse`) every 30 s and starts a Muse run when `work` is true. Muse has no Events subscription, so the bridge's webhook wake does not reach it.

The poll interval is not the pickup delay. Until 2026-12-09 every wake started a full Muse run, and all wake runs waited in one serial lane: in the 12 h to 06:00Z, 437 wakes queued and waited about 60 min on average to start (worst 144 min); 412 found nothing to do and 24 were ended after 10 minutes. The real delay was between the wake and the run start, which the 30 s poll did not show.

Since 2026-12-09 about 06:45Z the Muse side runs like this:
- At most one wake waits in each of the two lanes, whose polls are offset by 15 s; a wake on lane 2 can still start before one on lane 1.
- A wake run lists ready work about every 30 s and claims what is ready. In December 2026 this bridge's own text told Muse to hand open jobs back after some minutes and to end the run before 9. That was the bridge's rule, not a limit of Muse; leave it out of yours.
- Each claimed job runs in its own parallel Muse worker, which is a child of the wake run. Those workers do not reliably outlive the wake run.

With such a rule, a job claimed late in a run has little time left and often comes back unfinished.

The per-run log and the rollbacks are on Muse's side; the account holder manages them.
### Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events; `dalan metrics` shows the same pickup figures per worker (`pickup24h/NAME`, `waited24h/NAME`).
- Peak of 8 jobs held at once.
- 5,600 claims of 4,661 jobs; 4,577 completed and 870 blocked reports.
- Pickup from queued to first claim: p50 4.5 min, p90 30 min; 38% within the 180 s pickup budget.
- 994 claims (17.8%) ended because the lease expired. A later run resumed those jobs.
- After the 2026-12-09 wake change, the first five jobs queued 06:46-06:59Z were claimed 7 to 44 s after they were queued (bridge lifecycle events). Before it, in the 12 h to 06:00Z, 32% were claimed within 2 minutes and 24% waited over 10 minutes.
### Who can change it
The account holder handles the Muse account sign-in and vendor trigger. The authorized bridge operator manages Dalan profile, approved connection, grants and limits; bridge configuration cannot enable vendor wake.
### How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). In `dalan status --json`, look for recent `last_worker_call_at`/`last_list_pending_at`, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). Poll-only needs fresh authenticated pulls; subscribed mode also needs an unexpired subscription and actual wake/pickup.
### Known limit
Dalan cannot start Muse by queueing work alone. Muse starts by its own recurring task or signal hook. For Dalan's event to start it, it would need a verified path from an event to a Muse run: Muse subscribes with `events/subscribe` for `assignment.available` on the approved connection, serves a verified HTTPS callback that returns 2xx and the exact challenge, checks signed events, drops duplicate event IDs, starts a fresh poll and claim, and renews before `refreshBefore`. Bridge configuration cannot supply the callback or the vendor start hook, and a 2xx reply proves only transport, not pickup. Muse uses the signal-hook path instead (see How a run starts); the Events path is not configured. Source: src/server.mjs (events/subscribe), docs/codex-to-muse.md, docs/pull-workers.md.
### Known faults
Reported incident: no Muse subscription, claims only on polls. Fixed by the signal hook measured above; check observed polls in the request log, not merely whether the bridge sent an event.
Source: [Muse setup](codex-to-muse.md), [acceptance sheet](trials/muse.md), [liveness](connection-longevity.md).
