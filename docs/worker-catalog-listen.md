# Catalog change listening

A worker that explicitly negotiates MCP 2026-07-28 and is authenticated with the existing read scope can POST `subscriptions/listen` on its existing MCP endpoint. Opt in to `notifications.toolsListChanged` in the standard filter. The maintained SDK emits the acknowledgement first, then matching `notifications/tools/list_changed` with the same subscription ID and a stable Dalan activation event ID. The listener is short-lived (up to a minute) and bounded. Reconnect and relist using the normal SDK path. No new OAuth, URL, webhook destination, or job is required. Replays from the same activation keep their event ID; acknowledgement of the subscription does not confirm catalog refresh.

Legacy initialize and request-only clients do not receive a new listener capability. On ChatGPT web, use Plugins, open the existing custom MCP connection, select Refresh, and open a fresh chat before verifying advertised tools. One-shot Muse must explicitly relist and update any configured tool-name allowlist. No automatic receipt is claimed for either built-in client. The release canary remains independent of this notification.

Protocol: MCP 2026-07-28 subscriptions/listen and the maintained [SDK subscription guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/clients/subscriptions.md).
