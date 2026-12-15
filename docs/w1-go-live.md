# W1 go-live runbook: route widths

The release that carries W1-03 (v3 line 104; Amendment 6, route-width record) starts at most one new job per worker poll
for any worker without an owner route-width record. Without a record, a worker that used to fill several lanes from one
poll needs one poll per job. Measured on the live bridge from 12-11 to 12-14: `dot` started 554 of 1102 batch jobs, and
muse 736 of 1249, from the second or later slot of one poll.

Lead ruling (12-14): each hosted worker's route width equals its job limit. `dot` declares `finish_handoff.max_jobs` 8.
muse declares no `max_jobs`; its job limit is the lane cap (`worker_lane_capacity` 8 in limits.json), which is the cap
the bridge enforces for a route width (`Store.workerClaimLimit`).

Target release: 0.9.82. The 0.9.81 release suite with `DALAN_W1_LIVE=1` was red (run 49417147804), so 0.9.81 ships
with W1 off and no route-width record is written until this runbook runs on 0.9.82.

## Steps, in one deploy step

Precondition: the landing owner's run of the release suite with `DALAN_W1_LIVE=1` is green.

Precondition: check the live `limits.json` (under `/home/tnunamak/.local/share/dalan-one/.config/dalan/`) for
`worker_max_claims`. W1's pool cap K for each worker is its `worker_max_claims` entry. Without one, K is
`max_claimed_outer_assignments` on a bridge with workers.json, and 8 on a legacy bridge without workers.json
(`Store.workerClaimLimit`, src/store.mjs; the 8 is deliberate). On 12-14 the live file set no `worker_max_claims` and
`max_claimed_outer_assignments` 8, so every worker gets K = 8. Set `worker_max_claims` (1 to 10) for any worker that
must hold more or fewer live jobs before turning W1 on.

The release branches (rc/0.9.81-e and later) gate W1 behind `DALAN_W1_LIVE` (`w1Live()` in src/store.mjs): with it off,
the chooser, the pool cap K and the pool advice are off. Turn it on and write the route widths in the same step, so no
poll runs with W1 on and the widths unset. The route-width cap itself (`Store.reservationWidth` in claimBatch and the
list_pending advice) is not behind `w1Live()` on v3-all: if the release carries it ungated, every worker runs at width 1
from the moment the new build starts until step 2, so do steps 0 to 3 right after the restart into the new build. Run the dalan commands from `/home/tnunamak/.local/share/dalan-one` (a script
file under ~/.tmp sets HOME there).

0. Add `Environment=DALAN_W1_LIVE=1` to the bridge service's drop-in (the `dalan-<id>.service` unit, today `dalan-8c1e92d4d7.service`; for example
   `~/.config/systemd/user/dalan-<id>.service.d/w1-live.conf` under `[Service]`), then `systemctl --user daemon-reload`
   and restart the service once. Confirm with `systemctl --user show dalan-<id>.service -p Environment` that the value
   includes `DALAN_W1_LIVE=1`.
1. Read the width generations: `dalan pool show` prints `width-generation=G` under each pool (0 when no record exists).
2. Write the records:

   ```
   dalan pool set-width 'dot' 8 --evidence "Lead 12-14: width = max_jobs; matches measured batch intake (A6 qualifier, 83552162)" --generation G_dot
   dalan pool set-width 'muse' 8 --evidence "Lead 12-14: width = max_jobs; matches measured batch intake (A6 qualifier, 83552162)" --generation G_muse
   ```

   A width above the worker's job limit is refused (`route_width_above_limit`); nothing else changes.
3. Read them back from the running bridge: `dalan status --json` shows `route_widths` with
   `{"worker":"dot","width":8,"source":"record",...}` and the same for muse. `dalan pool show` prints
   `route width: 8 per poll (owner record: ...)`.
4. Revisit only if a comparison shows one worker starving the other. `dalan pool set-width WORKER default` removes a
   record; the worker returns to width 1 at its next poll.
