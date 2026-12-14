# Requester clients

A requester is the agent that sends work: your coding agent, or you at a terminal. Any requester can use Dalan in one of two ways:

- **The `dalan` CLI.** Any agent that can run a shell command can run `dalan submit`, `wait`, `get` and the rest. This path has every feature.
- **Dalan's local MCP tools.** Add this server to the client's MCP settings. It runs on your computer and talks to your Dalan service; it needs no URL or token.

  ```json
  { "mcpServers": { "dalan": { "command": "dalan", "args": ["mcp"] } } }
  ```

  Desktop apps may not see the folder where npm installs global commands. If the client cannot start `dalan`, replace `"dalan"` with the full path that `command -v dalan` prints.

## What each client gets

| Client | Connect with | Delegate | Learn it finished | Answer questions | Host tools | Chain jobs | Notes and messages | Publish PR | Guide |
|---|---|---|---|---|---|---|---|---|---|
| Claude Code | Plugin (MCP, subagent, skill) | Yes | **Push**: background task (Claude Code 2.1.332+) | Yes | CLI | Yes | CLI | CLI | [Claude Code](claude-code.md) |
| T3 Code | Plugin or CLI, plus thread delivery | Yes | **Push**: result posted to the thread | Yes, in the thread | CLI | Yes | CLI | CLI | [T3 Code](../t3-integration.md) |
| Codex CLI | Plugin (MCP, agent, skill) | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [Codex CLI](codex-cli.md) |
| Cursor | MCP, agent and skill files | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [Cursor](cursor.md) |
| Gemini CLI | MCP | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [Gemini CLI](gemini-cli.md) |
| VS Code Copilot | MCP and agent file | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [VS Code Copilot](vscode-copilot.md) |
| Claude Desktop | MCP | Yes | Wait | Yes | Owner terminal | Yes | Owner terminal | Owner terminal | [Claude Desktop](claude-desktop.md) |
| Windsurf | MCP | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [Windsurf](windsurf.md) |
| Zed | MCP | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [Zed](zed.md) |
| OpenCode | MCP and agent file | Yes | Wait | Yes | CLI | Yes | CLI | CLI | [OpenCode](opencode.md) |
| Any MCP client | MCP | Yes | Push if it supports MCP Tasks, otherwise wait | Yes | CLI if it has a shell | Yes | CLI if it has a shell | CLI if it has a shell | [Local MCP tools](../local-agent-mcp.md) |
| A terminal or script | CLI | Yes | Wait, or `dalan inbox --all` | Yes | Yes | Yes | Yes | Yes | [README](../../README.md#quickstart) |

How to read the table:

- **Push** means the client is told when the job finishes, without asking. **Wait** means the agent calls `dalan_wait` (or runs `dalan wait`), which holds for up to 300 seconds and can be called again. Nothing is lost if the agent stops waiting: the result stays in Dalan, and `dalan_jobs` finds it later.
- **CLI** means the feature works when the agent runs the `dalan` command in its shell. The MCP tools do not cover it yet.
- **Owner terminal** means the client has no shell, so you run that step yourself in a terminal on the bridge computer.

Ready-made setups for more clients ship in the `integrations/harnesses` folder: [Amp](../../integrations/harnesses/amp/README.md), [Factory](../../integrations/harnesses/factory/README.md), [Goose](../../integrations/harnesses/goose/README.md), [Kiro](../../integrations/harnesses/kiro/README.md) and [Pi](../../integrations/harnesses/pi/README.md).

## Features in detail

| Feature | MCP tools | CLI | Guide |
|---|---|---|---|
| Delegate | `dalan_submit`, `dalan_delegate` (push, needs MCP Tasks), `dalan_work_offer` (returns IDs to keep) | `dalan submit`, `dalan offer` | [README](../../README.md#give-your-connected-agent-a-job) |
| Preview before queuing | `dalan_forecast` | `dalan forecast`, `dalan submit --dry-run` | |
| Learn it finished | `dalan_wait`, `dalan_result`, `dalan_jobs` | `dalan wait`, `dalan get`, `dalan inbox --all` | |
| Answer questions | `dalan_questions`, `dalan_answer`, `dalan_work_questions`, `dalan_work_answer` | `dalan questions`, `dalan answer` | [Questions and messages](../features/messaging.md) |
| Chain jobs | `dalan_work_follow`, `dalan_submit` with `follows`, `dalan_correct` | `dalan follow`, `dalan submit --follows`, `dalan correct` | [Chain jobs](../features/chaining.md) |
| Cancel or withdraw | `dalan_cancel`, `dalan_work_withdraw` | `dalan cancel`, `dalan cancel-if-queued` | |
| Accept or reject | `dalan_accept` | `dalan decide` | |
| Attach a host tool | none yet | `dalan submit --tool FILE` | [Host tool calls](../features/host-tools.md) |
| Note to a job, message to a worker | none yet | `dalan note`, `dalan tell` | [Questions and messages](../features/messaging.md) |
| Apply or publish a patch | none yet | `dalan apply`, `dalan materialize` | [Publish a pull request](../features/publish-pr.md) |

## Telling your agent to use Dalan

Your agent decides when to delegate. Tell it in its instructions file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules`, and so on). A good starting point is the [instruction block for local agents](../local-agent-requester.md#instructions-to-paste). The ready-made plugins include a skill that does this for you.

## Choosing a worker

The worker is a separate choice; any requester can send to any connected worker. See [workers](../workers/README.md).
