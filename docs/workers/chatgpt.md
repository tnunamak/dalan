# ChatGPT worker profile

## What it is
This worker runs in ChatGPT. The [manual onboarding](../chatgpt-worker-onboarding.md) proves one text job, not unattended service.
## Unattended settings
The client refreshes OAuth and, if subscribed, independently renews Events before `refreshBefore`. The documented smoke uses read-only scope, executor `none`, no repo or T3 grant.
unknown: deployed wake mode/cadence and unattended startup support; slot ceiling/free capacity, repo grants, capabilities, other executor modes and provider limits.
## Who can change it
The account holder handles the worker's ChatGPT sign-in and vendor settings; the authorized bridge operator controls the Dalan profile, connection approval, grants and configured limits.
## How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). In `dalan status --json`, require fresh `last_worker_call_at`/`last_list_pending_at` at intended cadence, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). A 401 or `connection_inactive` fails sign-in; event 2xx alone is not pickup.
## Known faults
unknown: independently verified unattended round trip after the requester stopped. Treat a manual smoke, event 2xx or queue labels as evidence of only the step they observed.
Source: [onboarding](../chatgpt-worker-onboarding.md), [liveness](../connection-longevity.md), [operations](../operations.md#use).
