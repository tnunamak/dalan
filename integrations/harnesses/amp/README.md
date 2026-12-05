# Dalan for Amp

An Amp user can delegate permitted background work to their owner-configured
Dalan bridge by loading the `dalan` skill, whose bundled MCP server exposes
only the six canonical Dalan tools, and get the exact result back.

Install: copy `../shared/SKILL.md` to `skills/dalan/SKILL.md` (canonical skill,
not duplicated here), then copy `skills/dalan/` to `.agents/skills/dalan/` in
the workspace, or install it personally (available in every project) under
`~/.config/agents/skills/dalan/` -- the location `amp skill add --global`
uses. The `dalan` command must be on PATH. Amp loads the skill's `mcp.json`
server when the skill is invoked.

Honest limits: Amp has no named custom subagent type to register as `dalan`;
the skill + bundled MCP server is the supported native point, and Amp's Task
subagents are not a dalan-typed continuation handle. Follow-up stays in the
thread (or a new thread) using `dalan_work_follow` with the saved
`subagent_id` and `prior_request_id`. No hooks.

Sources: https://ampcode.com/docs/customize/skills ,
https://ampcode.com/docs/customize/mcp
Check: `node --test integrations/harnesses/amp/dalan-contract.test.mjs`
