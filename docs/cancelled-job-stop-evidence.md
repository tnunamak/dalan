# Did the cancelled job stop?

Cancellation withdraws the job. It is not a receipt that a process stopped. Run `dalan jobs --status cancelled --json` to see the separate `compute_stop_evidence` field. It is present only on cancelled rows.

- `verified_stopped` (`bridge_host`): at least one host check was recorded, none is running, and each has a verified stop. This says nothing about a remote worker process.
- `never_started` (`bridge_assignment`): an owner-bound receipt affirmatively recorded withdrawal while queued and before earlier acceptance, with no host-check or claim record. Missing records alone do not count.
- `unverified` (`bridge`): the evidence is missing, incomplete, running or from an older store. Do not use it as clearance to reuse a sandbox or repeat an external action.

The command is a local read. It does not stop any process, change a claim, migrate the store, expose the private receipt, or change the cursor.
