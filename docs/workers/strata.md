# Strata worker profile

## What it is
Strata is a worker on another machine with its own Dalan sign-in. The scoped docs do not identify its client/installer.
## Unattended settings
Credential refresh and Events renewal are separate. If subscribed, the client renews before `refreshBefore`; a saved date or a timer exit of zero establishes neither authorization nor pickup.
unknown: actual issuer/client, renewal procedure, cadence and subscribe/poll mode; slot ceiling/free capacity, repo grants, capabilities, executor modes and remote resource limits.
## How a run starts
unknown: the start mechanism. Strata has no Events subscription and made no wake-signal polls from 2026-12-07 21:18 to 2026-12-08 06:00 UTC. Claims arrived in only 16 of the last 168 hours, so treat it as available only when its owner starts it.
## Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events; `dalan metrics` shows the same pickup figures per worker (`pickup24h/NAME`, `waited24h/NAME`).
- Peak of 8 jobs held at once.
- 102 claims of 71 jobs; 67 completed; 35 (34%) ended because the lease expired.
- Pickup from queued to first claim: p50 13 min, p90 72 min; 15% within the 180 s pickup budget.
- Repository workspaces are not allowed for this worker (`workspaceAllowed: false`).
## Who can change it
The account holder handles Strata sign-in and any owner-side approval; the authorized bridge operator manages Dalan profile, grants and limits. unknown: who owns the timer or remote worker service.
## How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). Require fresh authenticated `last_worker_call_at`/`last_list_pending_at` in `dalan status --json`, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). Investigate revoked/inactive connection, 401 or absent authenticated calls instead of trusting the timer.
## Known faults
Reported incident: six days of revoked sign-in while the daily renew timer read a saved date and exited zero. unknown: fix state; evidence is fresh authenticated work and a liveness warning when contact stops.
Source: [remote worker clients](../worker-clients.md#native-client-on-a-remote-https-bridge), [liveness](../connection-longevity.md), [operator duties](../operator-duties.md#status-and-availability).
