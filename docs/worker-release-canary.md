# Verify which worker instructions the serving release actually reached

A worker gets the installed instruction body and release/digest pair with an authenticated claim or get reply, independent of old provider instructions. Receiving an HTTP response or a list-change notification is not evidence that a worker refreshed or used instructions.

At authorized cutover, establish one opaque unique release activation ID in the bridge service environment as DALAN_RELEASE_ACTIVATION_ID. Reuse it across service restart on that same cutover and rotate it on a new deployment, even with identical package bytes. Record the installed package and the bridge's worker_instruction_release.release_id from the private owner status at cutover. Without the activation ID, canary verification deliberately fails.

For each built-in worker independently, let their already approved client fetch an ordinary existing claim/get state; a canary only needs a later successful read-only get or list_pending with the exact dev.dalan/worker-release metadata. Do not submit new work, start a model session, run code on behalf of the worker, echo for the worker, or fabricate a receipt from the owner. If a client strips or can't echo metadata, keep that worker unverified. Capture owner status JSON privately and run:

    node scripts/verify-worker-instruction-canary.mjs SERVING_RELEASE_ID OWNER_STATUS.json

Require both authenticated later echoes for that exact serving activation; a socket write alone fails. The status separates sent_at, acknowledged_at and work_observed_at; the latter is only an authenticated successful scoped workspace operation, not a guarantee of the worker's internal reasoning. Never treat notification delivery, an old release, or local fixtures as a canary pass.

For the hosted ChatGPT worker, automatic MCP relisting is unobserved. The documented manual web path is ChatGPT Plugins, open the existing custom MCP connection, Refresh, then a new chat; this does not prove an existing hosted worker binding updated. For the observed one-shot worker client, explicitly list tools on its next connection and update its client-side name allowlist if new tool names are expected. It doesn't have a continuous notification listener. Both routes need the new serving evidence above.

For the SDK integration lane, replayCatalogEvent is the session hook: pass the authenticated principal, transport session ID, negotiated listChanged eligibility, and SDK notification sender. The same release produces a stable event ID across reconnect and is deduplicated for each verified session, but an uncertain send can replay the same event. Do not advertise listChanged on the current one-request worker methods solely because this hook exists. A transport that does not hold an eligible session uses the manual path.
