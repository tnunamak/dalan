# Codex: Dalan

This adapter uses native `spawn_agent`, `followup_task` and Codex's native wait/completion for one agent type, `dalan`. It uses the existing operator-authorized Dalan stdio executable, no provider override or separate harness.

1. From the full source tree (including the shared harness package), run `node integrations/harnesses/codex/generate.mjs /path/to/output`. For a different per-tool wait limit, add seconds, between 32 and 1831. Use 1831 only to opt into a single 1800-second bridge wait with a 30-second child-process margin and one further second for the host. The 335-second template retains the previous 300-second documented default slice. Neither setting qualifies a particular native host; measure the exact installed versions before relying on a 30-minute wait. A cancelled wait does not cancel work. Recover the exact IDs across repeat observations.
2. Register the generated local plugin using the operator's existing local marketplace/plugin flow. Its manifest names the canonical skill and plugin MCP declaration. Verify that the installed Dalan bridge advertises the expected tools. Do not register a duplicate parallel Dalan server. Where a supported installation uses user-managed MCP config instead of the bundled server, merge the generated `config/dalan.mcp.toml` stanza into the appropriate existing config only after operator approval; do not overwrite it. Set `DALAN_TOOLS` to `full` in the `env` of the `dalan` entry, because this agent calls tools that the short list hides.
3. Install the single generated `.codex/agents/dalan.toml` under an authorized project's `.codex/agents/` or the operator's `~/.codex/agents/`. The agent file is a separate documented Codex configuration step; the plugin manifest does not claim to install it. Keep other config and credentials untouched.
4. On an authorized host, verify that the native spawn tool sees `dalan`, that the child actually sees the configured Dalan MCP, and that native completion delivers the original report digest; use `followup_task` on the same native handle and confirm one linked Dalan request. This is a host gate. Timeout only leaves a pending job; never start a second job on that evidence.

References: [plugin manifest](https://developers.openai.com/plugins/build/plugins), [custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents), [MCP timeout and tool filtering](https://learn.chatgpt.com/docs/config-file/config-reference). The deterministic fixture checks generation and TOML syntax, not real activation, timing or exact output transport.

### Check the optional 30-minute native hold

On the explicitly approved installed host, capture a metadata-only NDJSON
export with one monotonic clock, distinct parent/child identities, native
launch, durable offer, the single 1800-second MCP wait and its actual terminal
observation. The event names and fields are in the synthetic contract test;
this is not an importer for undocumented host log formats. Capture only
observed usage and turn coverage; omit unobservable counters. Run
`node integrations/harnesses/codex/hold-receipt.mjs CAPTURE.ndjson`.
Exit 0 qualifies the queued hold, 2 identifies short/ambiguous/host-deadline/
interrupted observation, and 1 rejects malformed or contradictory evidence.
The receipt cannot qualify native result delivery or infer model cost from
wall time alone. Do not include prompts, report bodies, tokens used for sign-in,
or private paths in the export.
