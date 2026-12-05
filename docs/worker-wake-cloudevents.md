# Opt in to CloudEvents on an existing worker wake webhook

With the receiver's approval, set the trusted service environment's
`DALAN_WORKER_WAKE_CLOUDEVENTS` to a JSON object with the exact existing
`subscription_id` and authenticated `connection_id`, and an opaque, stable
installation label `source` (8–128 letters, digits, dashes or underscores).
Get the two IDs from the verified registration, not from a worker report.
No URL, signing key or scope goes into this setting. It cannot create a
subscription. Unset it for the original format; standard hosted Events clients
should leave it unset. The verification challenge and other notification types
are unchanged.

New assignment wakes for that verified binding use structured CloudEvents 1.0
(`application/cloudevents+json`, type `dev.dalan.worker.assignment.available`).
`data` is the existing worker-visible request ID and title, not an owner feed
record. The event ID is the existing `webhook-id` and `Idempotency-Key`.
Verify the signed raw UTF-8 request body before parsing. Deduplicate by source
and ID. A retry retains the same ID and exact bytes; the signed timestamp can
change. Do not infer pickup from HTTP acceptance.

Configuration changes affect new notifications only. Keep both formats enabled
on the receiving side while existing events drain. Drain opted-in events before
downgrading to a bridge that does not support their content type. On connection
replacement, re-check the receiver and registration before changing the setting.
