# Amendment 14: bounded boundary checks

These are additional finite checks for the design adopted at
`aa774568fadca8fe9a3e4b3900e34cfa82b4b6df`. They supplement, rather than
weaken or replace, the six invariants of `ExecutorReadiness.tla`. They do not
enable a grant path, deletion, publication, or a new route.

Run from the repository root with Everystate 0.4.2 and empty receipt directories:

```sh
python spec/tla/check-executor-readiness.py --checker /path/to/everystate --receipts ORIGINAL_RECEIPTS
python spec/tla/check-executor-readiness-boundaries.py --checker /path/to/everystate --receipts BOUNDARY_RECEIPTS
```

The second runner emits a config and raw JSON per case. Positive witnesses
intentionally fail a named state predicate (exit 12); the runner requires the
ordered actions listed in the test, not merely a matching invariant name.
The two negative progress controls require a named liveness failure (exit 13)
and a loop.

| Model | Claim established in this bounded scenario | Boundary |
|---|---|---|
| Acquisition replay | One committed key and request body; original acquisition receipt survives a lost response and restart, and two exact retries after authority closes return that receipt without changing authority or grant count. Same key, different body is rejected. | One principal, one key, one canonical response, two retries, one restart. This does not model multi-request deduplication, receipt eviction or release-response replay. |
| Workspace reclaim | Qualified release can permit the successor before local-stop proof. An old exact workspace needs release, positive stop, custody, seal and no pending-use, reader or retention blocker. The current directory identity is rechecked at unlink, and a replacement generation is quarantined. Crash after unlink and before ack requires a fresh verification of the matching absence before ack; a separate probe is needed before ready. | One old workspace, one replacement, one crash. Identity labels represent verified identity and positive evidence; the abstract removal history represents evidence the implementation must independently obtain. This is not an unlink/metadata atomicity, filesystem durability, or installed-host identity proof. |
| Admission boundary | Exact, batch, scheduled, handoff and finish/exchange each exercise one symbolic writer guard. Each route observes a commit, a refused plan invalidated by replacement, and a bypass mutant. Observation acceptance checks binding, sequence, expiry and authentication. Fit uses the bounded monotonic window and return reserve; a wall-time mutant fails. | One opt-in executor and one job; at most two successful probes. The clock, authentication and windows are abstract inputs, not provider adapters or evidence that any installed entry point is wired correctly. Legacy policy, all non-time admission controls and real estimate sourcing remain outside the model. |
| Chooser progress | If a compatible tail job is continuously available with capacity, a weakly fair chooser starts it without moving or charging an incompatible head. A head-blocking chooser and a chooser without fairness both fail progress. | Two jobs and fixed compatible capacity after the offer; no claim about overload, unstable eligibility, end-to-end readiness, or scheduling latency. |

For causal witnesses, the pending-use case has every other modeled removal
gate satisfied, including accepted release basis. The refusal case traverses
plan, replacement and the selected writer entry action. The replay case is an
acquisition receipt after authority close, rather than an unrelated release
reply. These are safety/reachability checks on abstractions; route-specific
crash/retry, clock, identity and local-custody qualification remain required
before any implementation is enabled.
