# Opt into one Haiku Dalan hold

In an authorized scratch project, generate a separate plugin copy:
`node integrations/harnesses/generate-claude.mjs SCRATCH_PLUGIN --long-hold`.
The installed-shape fixture keeps `dalan:dalan`, Haiku, background Agent,
the same plugin-wide MCP server and its allowlist. Only that server gets
a tool timeout of 1,831,000 ms, and the wrapper requests one 1,800-second
ordinary `dalan_wait` on the original work. Leave the normal generated
plugin and user configuration alone. Check the installed client honors
the per-server timeout before interpreting the result. [Claude MCP timeouts](https://code.claude.com/docs/en/mcp#time-limits-on-mcp-tool-calls).

Use the reusable synthetic delayed-result fixture when available or a
separately approved scratch setup with no live work. Bind it only through
the scratch plugin’s Dalan MCP environment. Observe the original native
completion and its exact report and receipt; use SendMessage on that
same child for a linked second request. If the deadline or host interrupts
the wait, record pending or interrupted and recover the same original IDs
separately. Never substitute recovery for an observed native completion.
The package does not prove activation, usage, or a 30-minute interval.
An ordinary MCP tool return or background task notification does not
establish negotiated native MCP Tasks support.

Offline check: `node --test integrations/harnesses/claude-contract.test.mjs`.
