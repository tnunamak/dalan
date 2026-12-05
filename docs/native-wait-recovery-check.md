# Recover the original job after a native wait ends

An interrupted requester can stop waiting without asking its worker to stop.
Keep the original Dalan request and subagent IDs. Reconnect as the original
owner, use ordinary recovery with both IDs, and compare the exact final report
digest and receipt to the bridge's original result. Do not create a replacement
just because the native child stopped or the parent returned a timeout.

The offline test exercises the real bounded stdio wait interruption, two
separate requester route instances, and the actual durable Store receipt. It
runs with inert transports and no installed Claude Code or Codex account.
It proves that this failure path does not call cancel or submit again. It
does not prove a particular host notifies an idle parent or retains the same
native child across restart. Unsupported required MCP Tasks still refuse; do
not relabel ordinary recovery as Tasks wake.

For the installed check, start one approved synthetic offer, save the native
child ID and both Dalan IDs, then stop only the requester wait. Observe the
bridge job still queued or active, reconnect the parent and recover before
any new offer. Let the authorized inert worker finish once and compare the
original receipt and bytes received at the parent. Record whether the original
native child can be reused independently of Dalan's handle. A missing native
notice is not a failed Dalan result; mark it unobserved and retain the IDs.
