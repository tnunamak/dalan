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
Private bridge status reports the configured adapter under the named worker's
`worker_adapter` field. Registration alone leaves negotiated version and
qualification unknown; this is not an authorization or a live transport check.

Host fixture: `node --test src/a2a-owner-worker.test.mjs src/a2a-worker-adapter.test.mjs`.
It uses a fake SDK transport and a disposable Store; it sends no live work.

## Operator checklist

1. Keep the existing hosted worker definitions unchanged. Give outbound A2A
   its own approved worker name and exact destination provider URL. Verify the
   configured connection, subject and approved destination for that worker.
   The dedicated service configuration file is private, regular and mode 0600;
   keep the authorization value in the service's approved secret mechanism,
   not in the card, profile, shell transcript or evidence.
2. From the approved card, verify the exact configured HTTPS URL is a
   JSON-RPC 1.0 supported interface and that push notifications are not
   requested. The destination disclosure and the current owner-approved
   revision must agree at the time of each operation. No connection,
   verified destination or active grant means no work leaves the bridge.
3. At this pinned version the existing private operator step is manual.
   A candidate with a registered provider must separately prove the
   installed profile's adapter declaration, routing and explicit unavailable
   response. Registration alone proves neither automatic dispatch nor any
   required feature. Keep an adapter qualification record through the
   [qualification guide](../qualification/README.md). Attach only observed
   receipts, separating result acceptance from delivery and cancellation
   acknowledgment from observed stop.
4. To disable only the outward route on an approved maintenance restart,
   unset its dedicated A2A worker config and secret; do not alter other
   worker profiles or routing. Unresolved remote work is not proven stopped
   by disabling the route. Reconcile it through the established owner
   procedure without re-offering it.

Offline source check: `node scripts/a2a-owner-config-check.mjs`. This checks
the existing parser and negotiation boundary with a reserved example domain;
it loads no installed config and makes no request.
