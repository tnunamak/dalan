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

For worker pickup diagnostics, see [Connection longevity](connection-longevity.md).
