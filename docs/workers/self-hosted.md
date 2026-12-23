# Self-hosted workers

A worker can be an agent you run yourself: a coding CLI on a spare computer, a container, or your own program. You control when it runs, how long it may work, and which model it uses.

## Coding CLIs

These have exact, tested steps in the [worker client guide](../worker-clients.md):

| Client | Guide |
|---|---|
| Claude Code | [Claude Code worker](../worker-clients.md#native-cli-worker-claude-code) |
| Codex CLI | [Codex CLI worker](../worker-clients.md#native-cli-worker-codex-cli) |
| opencode | [opencode worker](../worker-clients.md#cli-worker-opencode) |
| Gemini CLI | [Gemini](gemini.md) |
| On another computer | [Remote HTTPS bridge](../worker-clients.md#native-client-on-a-remote-https-bridge) |

Each one adds the bridge as an HTTP MCP server, signs in through its browser, and you approve the code with `dalan connect approve CODE --worker NAME --confirm-redirect REDIRECT`.

Give a self-hosted worker only the tools it needs. A coding CLI can also run shell commands and edit files on its own computer; run it in a folder or container with no secrets in it.

## Run it without a person

On the computer of the Dalan service, one command waits for jobs and starts your agent for each one: [`dalan worker run NAME -- COMMAND...`](../worker-run.md).

For a worker on another computer, or one that keeps its own connection to Dalan, something must start each run. Print the standing instructions once:

```sh
dalan worker prompt NAME --json
```

Then start a run when there is work. The wake signal answers whether work is waiting, without job details. On the bridge computer, run:

```sh
dalan connect signal-token --worker NAME
```

It saves the worker's private signal URL in a file and prints the file's path. Copy that file to the worker's computer and keep it mode 0600. There, check it every minute (for example, from a systemd timer or cron) and start a run only when there is work. This example starts Claude Code with the standing prompt saved in `standing-prompt.txt`, allowing only the Dalan server's tools:

```sh
SIGNAL_URL=$(cat ~/.config/dalan-signal-url) || exit 1
curl -fsS "$SIGNAL_URL" | grep -q '"work":true' && claude -p "$(cat standing-prompt.txt)" --allowedTools 'mcp__NAME__*'
```

Keep the signal URL private. Checks are rate-limited to about one every 5 seconds. Details and other patterns: [waking a worker](../pull-workers.md).

## Your own program

Any program that speaks MCP over HTTP with OAuth can be a worker. Use an MCP client library, connect to the connector URL, complete the OAuth sign-in (dynamic client registration and PKCE), then loop:

1. `list_pending`. Stop when nothing is claimable.
2. `claim` with a stable `claimant` and a fresh `acquisition_id`. Retry a call whose reply was lost with the same arguments and ID.
3. `get` the job, do the work, and send `progress` with the `claim_id`.
4. `finish` with `outcome` (`completed`, `blocked` or `failed`) and the `result`.

The [worker loop](../pull-workers.md#what-one-run-does) has the full rules for leases, retries and continuing after a question. For a quick look at a working client, read the built-in self-check worker in [src/demo-worker.mjs](../../src/demo-worker.mjs).

## Agents that speak A2A

An agent that offers the Agent2Agent (A2A) protocol instead of MCP can be configured as a worker by the bridge owner. See [A2A worker](../a2a-owner-worker.md). An A2A client can also offer work to this bridge and recover the result; see [Inbound A2A](../a2a-requester.md).
