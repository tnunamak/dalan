# Relationships and grants

## Start with a read-only inventory

Use the bridge home where the worker is enrolled. Match the worker name, relationship ID, and any request or run IDs before choosing what to change.

```sh
dalan relationships list --json
dalan grants --json
dalan worker list WORKER --json
dalan claims --json
dalan run list --json
```

For a built-in worker connection, `dalan connect list --json` lists the paired workers. For one job you own, `dalan get REQUEST_ID --peek --json` shows its state without marking the report read. Keep this inventory private; a listed grant describes one enforcer, not every way the worker might still have access.

## Choose what you want to stop

| Goal | Scoped action | What it does not do |
|---|---|---|
| Stop new jobs from entering through this relationship | `dalan relationships end RELATIONSHIP_ID` | Already admitted jobs can still be claimed or finished under their own rules. Ending the relationship neither erases results nor revokes every grant. |
| Disconnect the named worker from this bridge | `dalan connect revoke WORKER` for a built-in pairing | It revokes that connection. It does not end the relationship, undo prior actions, or prove worker compute stopped. Handle separately issued connections at their own enforcer. |
| Withdraw one repository or tool permission | Use `dalan worker deny WORKER OWNER/REPO` or `dalan tool revoke TOOL WORKER` for the grant you found. | A repository policy and a tool grant are separate. Neither action is a request to stop an existing process. |
| Withdraw publication permission on one relationship | `dalan relationships publish RELATIONSHIP_ID --revoke` | It removes that publication grant. It does not undo a branch or draft already published or revoke repository reads and tool access. |
| Withdraw worker-push permission on one relationship | `dalan relationships worker-push RELATIONSHIP_ID --revoke` | It stops that requester's later jobs from getting worker-push guidance. It is separate from the publication grant and does not undo a branch or pull request a worker already pushed under its own access. |
| Withdraw an individual job | `dalan cancel REQUEST_ID` | This withdraws the job's authority and asks a claimed worker to stop. A recorded cancellation or loss of authority is not proof that compute stopped. |

Recheck the same inventory after the targeted action. Do not infer that a retained grant is usable on an ended relationship: publication, for example, checks the current relationship as well as its grant.

## Verify that work stopped

Use `dalan claims --json` and the request's `get --peek` result to distinguish an active claim from a cancelled or expired one. Look for `compute_stopped: true` and the matching stop evidence for the execution you mean to stop. An expired lease, missing claim, or unverified stop leaves physical compute unconfirmed.

For a specific attached-tool run on the bridge host, the operator can separately request `dalan run cancel RUN_ID` and inspect that same run with `dalan run get RUN_ID --json`. That action does not control other runs or an external worker process. Verify an external worker at the client or executor that owns it; if you cannot verify a stop there, report it as unverified.

## How relationship and grant lifetimes work

A relationship records the worker and its declared continuity. Admission checks new direct submissions even when they omit the relationship ID, and checks every candidate in a routed submission. An exact retry returns its original receipt, not a new admission.

Worker repository enrollment and connection approval create a relationship without another approval. When a worker is configured while the service is offline before its database exists, the next service start creates the row. Existing ended relationships are never reopened by worker enrollment, connection approval or restart. Legacy single-worker profiles without a relationship remain usable.

When a bridge database exists, `worker allow` enrolls the relationship before applying repository access. If database access or relationship creation fails, the command fails and leaves the repository policy unchanged. After repairing or unlocking the database, repeat the command.

`dalan grants --json` shows the relationships and the current grants from each enforcer. Each grant has an `enforcer` and an `expires_at` field; null means the enforcer has no recorded deadline, except an external connection explicitly marked `expiry_status: unknown`. Job owner capabilities for protocol jobs expire at their retention deadline. Ending a relationship does not revoke any grant.

Tool-registry rows also show their stored `scope`. For T3 grants, null uses the live job's destinations, an empty thread list permits no threads, and an explicit list narrows the live job's thread set. A null registry expiry describes persistent enrollment; active thread access still requires the live claim and its scope.

Schema 70 is reserved for this migration and stays in its own block after inherited migrations 67, 68 and 69. Schema 69 supplies job-scoped tool grants; the relationship migration preserves those rows and their scope. Migrations are serialized on merge: if an earlier branch uses this number, renumber the guard and its `PRAGMA user_version` together, along with the supported schema version and schema fixtures.
