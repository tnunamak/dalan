# Client release evidence

Dalan package under review: `0.9.112`.
Independently observed serving release ID: `unknown`.

This is a chooser for the **local requester** path: an agent uses Dalan to send work and recover its report. It does not establish that the same app can sign in, claim, and finish as an HTTP worker. See the separate [worker client guide](worker-clients.md) for that role.

**Documented configuration** is a setup recipe. **Isolated Dalan fixture** is a test of Dalan's setup output or wire behavior with disposable config, generated frames or a fake worker. A fixture that uses a brand name is not that installed app. **Observed installed** requires evidence of the exact installed client and release. **Unknown** means no qualifying installed evidence was supplied, not that the client cannot work. The fixture links name what is covered in this checkout; they aren't records of a fresh run.

| Client | Documented configuration | Isolated Dalan fixture | Installed path |
| --- | --- | --- | --- |
| Claude Code | [Local stdio and separate Tasks guidance](clients/claude-code.md) | [Generic stdio and Tasks, not Claude Code](../scripts/dalan-mcp-test.mjs) | unknown |
| Codex CLI | [Print-only TOML setup](clients/codex-cli.md) | [Profile setup and Tasks negotiation with fixture frames](../scripts/requester-client-test.mjs) | unknown |
| Gemini CLI | [JSON MCP settings](clients/gemini-cli.md) | [Profile setup and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| Cursor | [JSON MCP settings](clients/cursor.md) | [Profile setup and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| VS Code Copilot | [Explicit stdio MCP entry](clients/vscode-copilot.md) | [Profile setup, tool ceiling and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| Claude Desktop | [Absolute launcher and restart](clients/claude-desktop.md) | [Profile setup and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| Zed | [JSON context servers](clients/zed.md) | [Profile setup and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| Windsurf | [JSON MCP settings](clients/windsurf.md) | [Profile setup, tool ceiling and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| OpenCode | [JSON MCP entry](clients/opencode.md) | [Profile setup and ordinary tools](../scripts/requester-client-test.mjs) | unknown |
| Generic MCP stdio | [Local stdio protocol](local-agent-mcp.md) | [Dalan stdio and ordinary report recovery in isolation](../scripts/dalan-mcp-test.mjs) | unknown |

If you already have a client, start with its documented setup and plan to wait for the report. Don't rely on automatic wake-up, unattended execution or worker-side access based on this matrix.

## Installed observation records

Leave the row as `unknown` until the release owner separately authorizes and verifies the real path. Use the actual client name and version, the exact Dalan package version and serving release ID, and an independently read **finished report for its first ordinary job**. Discovery, a probe, a reply copied from the client, or an admission without a report is not enough. Generic stdio also needs the actual client name; a protocol is not an installed application. Use only opaque references and digests here. Keep raw job contents, connection details and credentials in the approved private evidence location. See [installed requester verification](continuing-work-release-verification.md#installed-requester-acceptance-after-separately-authorized-cutover) and the [ordinary worker receipt boundary](ordinary-worker-release-canary.md).

A verified row uses `observed-installed` and has exactly one record below, with `kind` set to `independent-installed-observation`, the row's `client`, actual `clientName` and `clientVersion`, `packageVersion` and `servingReleaseId`. Its `firstOrdinaryJob` names `source: independent-owner-readback`, `kind: ordinary`, `status: finished`, the same `servingReleaseId`, distinct `requestRef`, `reportRef`, `observerRef`, and the report's `sha256`. The offline test checks presence, shape and matching scope; it cannot prove a claimed observation is genuine. Independent owner review is still required.

```json
[]
```
