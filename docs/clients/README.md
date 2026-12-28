# Requester clients

A requester is the agent that sends work: your coding agent, or you at a terminal. Any requester can use Dalan in one of two ways:

- **The `dalan` CLI.** Any agent that can run a shell command can run `dalan submit`, `wait`, `get` and the rest. This path has every feature.
- **Dalan's local MCP tools.** Add this server to the client's MCP settings. It runs as your user on the same supported host as your Dalan bridge and uses its local admin socket, not a remote URL or token.

  ```json
  { "mcpServers": { "dalan": { "command": "dalan", "args": ["mcp"], "env": { "DALAN_TOOLS": "short" } } } }
  ```

  For Codex CLI, Cursor, Gemini CLI, VS Code Copilot, Claude Desktop, OpenCode, Windsurf and Zed, `dalan setup --client NAME` prints the right entry for that client's settings file and `--write` merges it. Without an installed `dalan`, run it as `npx @tnunamak/dalan setup --client NAME`; the entry then starts Dalan with `npx`. See [local MCP profiles](#local-mcp-profiles-what-each-client-row-says).

  Desktop apps may not inherit your terminal's PATH. On the macOS or Linux bridge host, use `command -v dalan` and `command -v node` to see what your shell resolves. For a profile that launches without a shell, use its print-only setup output rather than pasting a shell alias or shim. On Windows, PowerShell's `Get-Command -Name node.exe, dalan.cmd -CommandType Application -ErrorAction SilentlyContinue` is a path check only. Finding those files does not make native Windows a Dalan host.

  A client configuration path is not a service support claim. The [Dalan service installer](../service-setup.md) targets macOS (a per-user LaunchAgent) and Linux (the systemd user manager). The Claude Desktop profile also records a native Windows config location and a community Linux location; neither establishes an installed Desktop integration. The native Windows Dalan CLI refuses to run. See [Claude Desktop](claude-desktop.md#which-platforms-this-covers) for the boundary; a Windows Desktop connection into WSL or a remote bridge is not verified by this profile.

## What each client gets

| Client | Connect with | Delegate | Learn it finished | Answer questions | Host tools | Chain jobs | Notes and messages | Publish PR | Guide |
|---|---|---|---|---|---|---|---|---|---|
| Claude Code | Plugin (MCP, subagent, skill) | Yes | **Push**: background task (Claude Code 2.1.332+) | Yes | CLI | Yes | Yes | CLI | [Claude Code](claude-code.md) |
| T3 Code | Plugin or CLI, plus thread delivery | Yes | **Push**: result posted to the thread | Yes, in the thread | CLI | Yes | Yes | CLI | [T3 Code](../t3-integration.md) |
| Codex CLI | Plugin (MCP, agent, skill) | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [Codex CLI](codex-cli.md) |
| Cursor | MCP, agent and skill files | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [Cursor](cursor.md) |
| Gemini CLI | MCP | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [Gemini CLI](gemini-cli.md) |
| VS Code Copilot | MCP and agent file | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [VS Code Copilot](vscode-copilot.md) |
| Claude Desktop | MCP | Yes | Wait | Yes | Owner terminal | Yes | Yes | Owner terminal | [Claude Desktop](claude-desktop.md) |
| Windsurf | MCP | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [Windsurf](windsurf.md) |
| Zed | MCP | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [Zed](zed.md) |
| OpenCode | MCP and agent file | Yes | Wait | Yes | CLI | Yes | Yes | CLI | [OpenCode](opencode.md) |
| Any MCP client | MCP | Yes | Push if it supports MCP Tasks, otherwise wait | Yes | CLI if it has a shell | Yes | Yes | CLI if it has a shell | [Local MCP tools](../local-agent-mcp.md) |
| A terminal or script | CLI | Yes | Wait, or `dalan inbox --all` | Yes | Yes | Yes | Yes | Yes | [README](../../README.md#quickstart) |

## Local MCP profiles: what each client row says

`dalan setup --client NAME` and `dalan mcp --client NAME` read one capability table, `src/requester-client-profile.mjs`. This page and that table are checked against each other by a test, so a change to a row has to change both. A profile only shapes what Dalan offers and prints. It never authorizes anything: the bridge's own grants decide what a job may do, and a client name reported on the wire selects nothing.

| `NAME` | Native MCP Tasks | Push | Elicitation | Agent shell | Tool limit | Config file and format | Guide |
|---|---|---|---|---|---|---|---|
| `gemini-cli` | No | No | Not used | Yes | None verified | `~/.gemini/settings.json`, JSON `mcpServers` | [Gemini CLI](gemini-cli.md) |
| `codex-cli` | Only when a request negotiates them | No | Not used | Yes | None verified | `$CODEX_HOME/config.toml`, TOML `mcp_servers` (print-only) | [Codex CLI](codex-cli.md) |
| `cursor` | No | No | Not used | Yes | None verified | `~/.cursor/mcp.json`, JSON `mcpServers` | [Cursor](cursor.md) |
| `vscode-copilot` | No | No | Not used | Yes | 128 per chat request | `$COPILOT_HOME/mcp-config.json`, JSON `mcpServers` | [VS Code Copilot](vscode-copilot.md) |
| `zed` | No | No | Not used | Yes | None verified | `~/.config/zed/settings.json`, JSON `context_servers` | [Zed](zed.md) |
| `windsurf` | No | No | Not used | Yes | 100 across all servers | `~/.codeium/windsurf/mcp_config.json`, JSON `mcpServers` | [Windsurf](windsurf.md) |
| `claude-desktop` | No | No | Not used | No | None verified | `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS, `%APPDATA%\Claude\claude_desktop_config.json` on Windows, `~/.config/Claude/claude_desktop_config.json` on Linux, JSON `mcpServers` | [Claude Desktop](claude-desktop.md) |
| `opencode` | No | No | Not used | Yes | None verified | `~/.config/opencode/opencode.json`, JSON `mcp` | [OpenCode](opencode.md) |

- **Native MCP Tasks.** Without them there is no `dalan_delegate`: the agent calls `dalan_submit`, then `dalan_wait`. Codex CLI is the one row that is not switched off, because its Tasks support was not verified: Dalan offers Tasks only on a request that itself declares the Tasks extension.
- **Agent shell.** Claude Desktop is the one row whose agent has no terminal. It cannot install Dalan, check `dalan status` or run the CLI-only features, so it names those steps for you to run. Its entry holds absolute paths because the app starts the command without a shell.
- **Push.** No local client has a completion push from Dalan today. The agent keeps the request ID and calls `dalan_wait` or `dalan_result`.
- **Elicitation.** Several of these clients document elicitation, but Dalan does not rely on it. Worker questions go through `dalan_questions` and `dalan_answer` in every client.
- **Tool limit.** Dalan shows 11 tools, or 27 with `DALAN_TOOLS=full` (`dalan_delegate` not counted). A test keeps that under each documented limit.
- **`--write`.** For plain JSON, this adds the `dalan` entry, leaves an identical entry alone, and preserves other servers and settings. `--path FILE` selects a different file. A differing `dalan` entry is left untouched unless you explicitly use `--write --replace-existing`.
- **Switching bridges.** First run `dalan setup --client NAME --home ABSOLUTE_BRIDGE_HOME` to print just the proposed entry. Keep the same `--command` if you set one. If you mean to switch that settings file to the other bridge, rerun with `--write --replace-existing` and your original `--path` if you used one. The old entry and its environment are never printed. TOML remains print-only. No row has been run against a live client session; each guide says what its source checked.

How to read the table:

- **Push** means the client is told when the job finishes, without asking. **Wait** means the agent calls `dalan_wait` (or runs `dalan wait`). `dalan_wait` holds 120 seconds by default and at most 1800; `dalan wait` holds 300 by default and at most 3600. Either can be called again. Nothing is lost if the agent stops waiting: the result stays in Dalan, and `dalan_jobs` finds it later.
- **CLI** means the feature works when the agent runs the `dalan` command in its shell. The MCP tools do not cover it yet.
- **Owner terminal** means the client has no shell, so you run that step yourself in a terminal on the bridge computer.

Ready-made setups for more clients ship in the `integrations/harnesses` folder: [Amp](../../integrations/harnesses/amp/README.md), [Factory](../../integrations/harnesses/factory/README.md), [Goose](../../integrations/harnesses/goose/README.md), [Kiro](../../integrations/harnesses/kiro/README.md) and [Pi](../../integrations/harnesses/pi/README.md).

## Features in detail

| Feature | MCP tools | CLI | Guide |
|---|---|---|---|
| Delegate | `dalan_submit`, `dalan_delegate` (push, needs MCP Tasks), `dalan_work_offer` (returns IDs to keep) | `dalan submit`, `dalan offer` | [README](../getting-started.md#give-your-connected-agent-a-job) |
| Preview before queuing | `dalan_forecast` | `dalan forecast`, `dalan submit --dry-run` | |
| Learn it finished | `dalan_wait`, `dalan_result`, `dalan_jobs` | `dalan wait`, `dalan get`, `dalan inbox --all` | |
| Read an artifact | `dalan_artifact`, `dalan_work_artifact` | `dalan artifact` | |
| Answer questions | `dalan_questions`, `dalan_answer`, `dalan_work_questions`, `dalan_work_answer` | `dalan questions`, `dalan answer` | [Questions and messages](../features/messaging.md) |
| Chain jobs | `dalan_submit` with `after` and `pass_result` (not on the short list; needs `DALAN_TOOLS=full`), `dalan_work_follow`, `dalan_submit` with `follows`, `dalan_correct` | `dalan submit --after --pass-result`, `dalan follow`, `dalan submit --follows`, `dalan correct` | [Chain jobs](../features/chaining.md) |
| Record use of a result | `dalan_work_use` | `dalan decide` | |
| Cancel or withdraw | `dalan_cancel`, `dalan_work_withdraw` | `dalan cancel`, `dalan cancel-if-queued` | |
| Accept or reject | `dalan_accept` | `dalan decide` | |
| Attach a host tool | none yet | `dalan submit --tool FILE` | [Host tool calls](../features/host-tools.md) |
| Note to a job, message to a worker | `dalan_note`, `dalan_tell`, `dalan_untell` | `dalan note`, `dalan tell`, `dalan untell` | [Questions and messages](../features/messaging.md) |
| Apply or publish a patch | none yet | `dalan apply`, `dalan materialize` | [Publish a pull request](../features/publish-pr.md) |

The table names the tools of the full list. With the [short list](../local-agent-mcp.md#the-short-list) that a new entry gets, an agent reaches some of them through `dalan_more`, which leaves sending, cancelling and verdicts to their own tool or command.

## Windows: a Windows app with Dalan inside WSL

Dalan runs inside WSL (Windows Subsystem for Linux), not natively on Windows. A client that runs on Windows itself (Claude Desktop, Cursor, VS Code) cannot start a Linux program directly. Start it through `wsl.exe`, which runs a command inside your Linux distribution.

1. Inside WSL, install Dalan and set up your bridge as in the [README](../../README.md#quickstart).
2. Find the absolute path of `dalan` inside WSL. Run this in PowerShell or a Command Prompt:

   ```text
   wsl -e which dalan
   ```

   It prints a path such as `/home/you/.nvm/versions/node/v24.0.0/bin/dalan`. Use the path your command prints.
3. In the client's MCP settings on Windows, use `wsl.exe` as the command. Put the path from step 2 in `args`. Use the client's own id after `--client` (`claude-desktop`, `cursor` or `vscode-copilot`):

   ```json
   {
     "mcpServers": {
       "dalan": {
         "command": "wsl.exe",
         "args": ["-e", "env", "DALAN_TOOLS=short", "/home/you/.nvm/versions/node/v24.0.0/bin/dalan", "mcp", "--client", "claude-desktop"]
       }
     }
   }
   ```

   VS Code's own `mcp.json` uses the top-level key `servers` instead of `mcpServers`; see [VS Code with GitHub Copilot](vscode-copilot.md).

`dalan setup --write` run inside WSL edits files inside WSL, not the Windows client's settings file. Paste the entry into the Windows file yourself. For Claude Desktop that file is `%APPDATA%\Claude\claude_desktop_config.json`.

A bridge installed with `dalan service install` is found without extra settings. For a trial bridge, add `DALAN_HOME=/path/inside/wsl` after `env` (`"args": ["-e", "env", "DALAN_TOOLS=short", "DALAN_HOME=/path/inside/wsl", "/path/to/dalan", "mcp", ...]`).

This follows Microsoft's documented `wsl.exe -e` behavior. Dalan's CI does not test it on Windows. The bridge stops when its WSL distribution stops; see [service setup](../service-setup.md).

## Telling your agent to use Dalan

Your agent decides when to delegate. Tell it in its instructions file (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules`, and so on). A good starting point is the [instruction block for local agents](../local-agent-requester.md#instructions-to-paste). The ready-made plugins include a skill that does this for you.

## Choosing a worker

The worker is a separate choice; any requester can send to any connected worker. See [workers](../workers/README.md).
