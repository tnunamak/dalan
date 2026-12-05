# Dalan for Kiro

A Kiro user can delegate permitted background work to their owner-configured
Dalan bridge from a named `dalan` custom agent and get the exact result back.

Install: copy `agents/dalan.json` to `.kiro/agents/dalan.json` in the
workspace or `~/.kiro/agents/dalan.json`, with the `dalan` command on PATH,
then select the `dalan` agent. `includeMcpJson: false` keeps this agent to
its own declared Dalan MCP server only.

Continuation is the same session, or a new `dalan` session carrying the saved
`subagent_id` / `prior_request_id` via `dalan_work_follow`. Canonical behavior
lives in `../shared/SKILL.md` / `../shared/contract.json`; this directory adds
only Kiro install/continuation binding. No hooks.

Sources: https://kiro.dev/docs/cli/v3/agent-config/ ,
https://kiro.dev/docs/mcp/configuration/
Check: `node --test integrations/harnesses/kiro/dalan-contract.test.mjs`
