# Muse as a worker

Muse, Meta's hosted agent, can claim Dalan jobs through a remote MCP server. It needs a Muse account with remote MCP connections and a bridge with a public HTTPS address.

## Connect

1. On the bridge computer: `dalan connect start --worker muse`. If you did not install with `--worker muse`, run `dalan worker add muse` first and restart the service as it prints; `connect start` refuses a name that is not a configured worker.
2. In Muse, add a remote MCP server with the full private connector URL and start its sign-in. Muse's callback is `https://agent.meta.ai/api/hatch/oauth/callback`.
3. On the bridge computer, compare the code with `dalan connect pending`, then `dalan connect approve CODE --worker muse`.
4. Submit a job with `--worker muse`, and ask Muse to claim and finish that request ID.

Full walk-through, from Codex CLI as the requester: [Codex CLI to Muse](../codex-to-muse.md).

## What to expect

- To take work without a person, Muse needs a wake hook on its side that checks the worker's signal URL (`dalan connect signal-token --worker muse`) and starts a run when work is waiting. See [waking a worker](../pull-workers.md).
- A Muse run ends after about 10 minutes. Size jobs to finish, or save progress, within about 6 minutes of the run's start.

## Field notes from one bridge

The rest of this page records how this worker behaved on one long-running bridge, for operators sizing work. Your numbers will differ.

### What it is
Muse is a hosted worker at muse.ai, connected via remote HTTPS MCP. A queued job alone does not launch it.
### Unattended settings
Approved OAuth uses `dalan.read` and `dalan.work`; the client refreshes credentials and separately renews Events before `refreshBefore` if subscribed. Documented text smoke: read-only, executor `none`, no repo grant.
unknown: repo grants, capabilities, other executor modes and vendor limits. Wake mode and measured capacity are below.
### How a run starts
A signal hook on Muse's side polls this worker's wake signal (`dalan connect signal-token --worker muse`) every 30 s and starts a Muse run when `work` is true. Muse has no Events subscription, so the bridge's webhook wake does not reach it.

The poll interval is not the pickup delay. Until 2026-12-09 every wake started a full Muse run, and all wake runs waited in one serial lane: in the 12 h to 06:00Z, 437 wakes queued and waited about 60 min on average to start (worst 144 min); 412 found nothing to do and 24 hit the 10-minute cap. The real delay was between the wake and the run start, which the 30 s poll did not show.

Since 2026-12-09 about 06:45Z the Muse side runs like this:
- At most one wake waits in each of the two lanes, whose polls are offset by 15 s; a wake on lane 2 can still start before one on lane 1.
- A wake run lists ready work about every 30 s and claims what is ready. It stops claiming at 6 min 30 s and ends before 8 min.
- Each claimed job runs in its own parallel Muse worker, which is a child of the wake run. Those workers do not reliably outlive the wake run.

Sizing rule that follows: finish the job or save its progress and hand on by about 6 minutes from the start of the wake run, not from the claim; a job claimed near the 6 min 30 s cutoff has under 90 s left. Send long jobs to another worker.

The per-run log and the rollbacks are on Muse's side; the account holder manages them.
### Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events; `dalan metrics` shows the same pickup figures per worker (`pickup24h/NAME`, `waited24h/NAME`).
- Peak of 8 jobs held at once.
- 5,600 claims of 4,661 jobs; 4,577 completed and 870 blocked reports.
- Pickup from queued to first claim: p50 4.5 min, p90 30 min; 38% within the 180 s pickup budget.
- 994 claims (17.8%) ended because the lease expired. A Muse run has a 10-minute turn cap, so a job that needs longer must be resumed by a later run.
- After the 2026-12-09 wake change, the first five jobs queued 06:46-06:59Z were claimed 7 to 44 s after they were queued (bridge lifecycle events). Before it, in the 12 h to 06:00Z, 32% were claimed within 2 minutes and 24% waited over 10 minutes.
### Who can change it
The account holder handles the Muse account sign-in and vendor trigger. The authorized bridge operator manages Dalan profile, approved connection, grants and limits; bridge configuration cannot enable vendor wake.
### How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). In `dalan status --json`, look for recent `last_worker_call_at`/`last_list_pending_at`, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). Poll-only needs fresh authenticated pulls; subscribed mode also needs an unexpired subscription and actual wake/pickup.
### Known limit
Dalan cannot start Muse by queueing work alone. A run needs a verified path from an event to a Muse run: Muse subscribes with `events/subscribe` for `assignment.available` on the approved connection, serves a verified HTTPS callback that returns 2xx and the exact challenge, checks signed events, drops duplicate event IDs, starts a fresh poll and claim, and renews before `refreshBefore`. Bridge configuration cannot supply the callback or the vendor start hook, and a 2xx reply proves only transport, not pickup. Muse uses the signal-hook path instead (see How a run starts); the Events path is not configured. Source: src/server.mjs (events/subscribe), docs/codex-to-muse.md, docs/pull-workers.md.
### Known faults
Reported incident: no Muse subscription, claims only on polls. Fixed by the signal hook measured above; check observed polls in the request log, not merely whether the bridge sent an event.
Source: [Muse setup](../codex-to-muse.md), [acceptance sheet](../trials/muse.md), [liveness](../connection-longevity.md).
