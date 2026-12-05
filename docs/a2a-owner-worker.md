# Explicit local A2A worker step

No route runs unless the bridge operator explicitly configures one new worker,
outside the existing built-in workers, with the bridge's built-in auth,
normal worker connection/claim and a destination disclosure whose provider is
the exact approved HTTPS endpoint. Declare `adapter: "a2a-owner-step-v1"` in
that worker’s existing profile. This opt-in does not qualify capabilities or
start a new dispatcher loop. The requester approves the destination
revision on normal submission. The worker still acquires its ordinary lane.

Set an owned mode-0600 absolute JSON file in `DALAN_A2A_WORKER_CONFIG` with
`worker`, `subject`, `connection_id`, `endpoint`, and its already reviewed
`card`. The card must advertise the exact HTTPS URL, A2A 1.0 JSON-RPC, and no
push notifications. Configure the scoped token separately as
`DALAN_A2A_WORKER_TOKEN` on the authorized bridge. The bridge neither discovers
alternative endpoints nor allows redirects.

The private admin socket supports `POST /a2a-worker/step` with
`x-operator-key`, the original `x-owner-capability`, and
`{request_id, action}`. The operator explicitly advances the admitted action;
this does not start a new poller or dispatch any work on configuration alone.
Actions: `offer`, `inspect`, `recover` (original `operation_id`),
`answer` (the existing owner-answered `question_id`), and `cancel` while the
original lease is live. After a lost reply, recover the same operation; without
a provider-specific qualified proof it may remain unresolved. A new claim
must not resend the offer. Remote cancel acknowledgment is not physical stop
or automatic local cancellation. Existing built-in worker lanes are unchanged.

Host fixture: `node --test src/a2a-owner-worker.test.mjs src/a2a-worker-adapter.test.mjs`.
It uses a fake SDK transport and a disposable Store; it sends no live work.
