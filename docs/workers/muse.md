# Muse worker profile

## What it is
Muse is a hosted worker at muse.ai, connected via remote HTTPS MCP. A queued job alone does not launch it.
## Unattended settings
Approved OAuth uses `dalan.read` and `dalan.work`; the client refreshes credentials and separately renews Events before `refreshBefore` if subscribed. Documented text smoke: read-only, executor `none`, no repo grant.
unknown: current poll cadence or independent subscribed wake; slot ceiling/free capacity, repo grants, capabilities, other executor modes and vendor limits.
## Who can change it
The account holder handles the Muse account sign-in and vendor trigger. The authorized bridge operator manages Dalan profile, approved connection, grants and limits; bridge configuration cannot enable vendor wake.
## How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). In `dalan status --json`, look for recent `last_worker_call_at`/`last_list_pending_at`, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). Poll-only needs fresh authenticated pulls; subscribed mode also needs an unexpired subscription and actual wake/pickup.
## Known limit
Dalan cannot start Muse by queueing work alone. A run needs a verified path from an event to a Muse run: Muse subscribes with `events/subscribe` for `assignment.available` on the approved connection, serves a verified HTTPS callback that returns 2xx and the exact challenge, checks signed events, drops duplicate event IDs, starts a fresh poll and claim, and renews before `refreshBefore`. Bridge configuration cannot supply the callback or the vendor start hook, and a 2xx reply proves only transport, not pickup. Nothing here is configured or verified; if Muse has no inbound webhook or start hook, only coarse scheduled polls remain and a pickup under 60 s cannot be promised. Source: src/server.mjs (events/subscribe), docs/codex-to-muse.md, docs/pull-workers.md.
## Known faults
Reported incident: no Muse subscription, claims only on polls. unknown: fix state; check observed wake mode, not merely whether the bridge sent an event.
Source: [Muse setup](../codex-to-muse.md), [acceptance sheet](../trials/muse.md), [liveness](../connection-longevity.md).
