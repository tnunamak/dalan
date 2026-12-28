# Recover a missing attention notice

When an expected notice is missing, run `dalan status --json`. Read the
`owner_attention.recovery` object for the current route. Checking status never
sends a notice, opens a remote thread or changes the destination.

| State | What to do |
| --- | --- |
| `no_route` | Read the queue directly. This bridge has no configured owner thread. |
| `inactive_route` | Read the queue directly. The configured channel is unavailable to this bridge. |
| `reader_unverified` | Read the queue directly. The transport accepted or wrote the notice; that is not proof anyone saw it. |
| `definite_non_send` | Read the queue directly. The recorded attempt did not send. Status does not retry it. |
| `ambiguous_send` | If the next step is `reconcile_send`, use the visible `reference` to confirm that exact send with the operator or in the authorized owner thread. Do not assume it failed or resend it. Without a reference, read the queue. |
| `unknown` | Read the queue directly. There is no matching current-route evidence, or the historical record cannot be attributed to this route. |

The reference is the local condition already shown in the status history; it
is not a job ID or a destination address. A newer accepted notice does not
settle an earlier unresolved one. The existing status fields and items still
describe historical receipts; use the recovery object to decide what to do now.

## Attention budget

The owner thread gets at most 50 bridge alerts in 24 hours, and all threads
together also 50. Alerts that repeat by themselves (jobs that wait for pickup, a
used-up estimate, a job that an unknown delivery blocks) are sent only while
fewer than 40 of these places are used, so ten stay free for real faults, among
them a missed pickup or start deadline. Missed deadlines take at most five of
those ten, so that many at once can't hide another fault. Each of your agents can
have six messages a day delivered at once. After them, the first message in an
hour still arrives at once, and the others of that hour arrive together. Each
message of yours that an agent has read makes room for one more, so an answer to
you takes no place. All agents together have 40 deliveries a day. One agent can have 50 messages that did not reach you and that you have not read — after that a new one is refused and not saved, until you read some. To change the
six, write the number with who set it and why in `limits.json`:
`"agent_messages_per_day": {"value": 12, "set_by": "Sam", "why": "one agent reports each test run"}`
(1 to 40), and restart Dalan. `dalan status` shows all three while a message waits.
Change the two limits with `dalan wake policy --max-attention-per-binding-24h N
--max-attention-per-owner-24h N`; the share for repeating alerts is always four
fifths. Messages from your agents have a count of their own, so alerts never use
up their places, nor they the places of alerts. Only a limit that you set
yourself with `--max-attention-per-owner-24h` counts both together. A held-back alert has the reason `suppressed:attention_cap_...` in
`owner_attention.suppressed`, and goes out later if it still holds. A message
whose arrival is unknown is never an alert: it is a line in the log, and
`uncertain_terminal_deliveries` in the status. Only when it keeps a queued job
from every worker does an alert (`delivery_blocks_job`) name that job. The end
of a routine alert is not announced.

In `owner_attention.budget`, `accepted_alerts_24h` counts notices the host
accepted, not people who saw them. An unconfirmed send doesn't count as accepted
unless its receipt is reconciled. It can still use a budget slot while its
outcome is unknown. `cap_suppressed_24h` counts occurrences whose latest
revision is still blocked by a cap; an older suppression remains in the
receipt history after the notice gets another chance.

Both measures use the cap's rolling 24-hour reservation window. The totals
include bridge alerts and worker notes. Each binding has its own counters;
`kind` distinguishes `bridge_alerts` from `worker_notes` without showing the
destination. Historical or other bindings keep their own rows. A missing
measurement from older software appears as `null`, not zero.

For worker pickup diagnostics, see [Connection longevity](connection-longevity.md).
