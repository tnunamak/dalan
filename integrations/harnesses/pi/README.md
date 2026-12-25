# Dalan for Pi

Use a Pi version with [nested extension tools](https://docs.pi.dev/latest/extensions#calling-other-tools) and the [built-in MCP extension](https://docs.pi.dev/latest/mcp).
Have your authorized, local Dalan CLI configured before installing. Check the
command on PATH; use its trusted absolute path in place of `dalan` if needed.
The owner makes these changes, once:

```sh
pi mcp add dalan --exposure codemode -- env DALAN_TOOLS=full dalan mcp
pi mcp list
pi -e /absolute/trusted/dalan/integrations/harnesses/pi/dalan.mjs
```

Keep the extension next to its canonical sibling `shared/` directory. Do not
add another MCP endpoint with the same name. In a session, inspect `/mcp` and
use the `dalan` tool, not raw shell or an alternate bridge. Its calls enter
Pi's normal tool validation and policy checks; settings that block the
configured tool still apply. Preserve the exact terminal MCP payload and
receipt, not a rewritten assistant reply. Use the same Pi session plus the
original Dalan handles for recovery; use a distinct request ID only when
explicitly following up on the same work. No native independent Pi subagent,
automatic wake after exit, or background completion is promised here.
