# An agent asks

The same work through `dalan mcp`, as a coding agent does it. An agent knows only what the tools tell it.

## Sub-features

- `tools`, `status`: the everyday tools are there and the bridge is healthy.
- `github-cannot-be-read`: the refusal says that nothing was sent and to use the same ID again.
- `sent`, `wait`, `result`: the job is taken, awaited and read, and its text is marked as untrusted.
- `for-the-person-…`: the person can apply the agent's result.
- `unknown-job`, `cancel`, `dalan-stopped`: the other answers name a next step.

## How to get to it (user POV)

Add `dalan mcp` to a coding agent and ask it for work.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py an-agent-asks --evidence-dir artifacts/verify-dalan
```

## Gotchas

The harness calls the tools itself. Whether a model picks the right tool isn't proven.
