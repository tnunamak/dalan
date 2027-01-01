# Connect another hosted agent

This page is for a hosted agent that has no guide of its own: not ChatGPT, Claude, Gemini or Muse. Dalan does not care which agent it is. It cares that the agent can do the three things in the [worker list](README.md).

## What the agent must support

- **A remote MCP connector over HTTPS.** The agent's servers must be able to reach your bridge, so it needs a public HTTPS address. A `http://127.0.0.1` address works only for an agent on the same computer.
- **OAuth sign-in.** The agent registers itself with Dalan (dynamic client registration), then signs in with the authorization code flow and PKCE (S256). A web client's redirect address must be a plain `https://` URL. Dalan refuses a client that gives no redirect address.
- **Tool calls.** The agent calls `list_pending`, `claim`, `get`, `progress` and `finish`.

## Choose the worker name

The name is yours. It must be lowercase, start with a letter, and use only letters, digits, `-` and `_`, up to 32 characters. `pool` and `unknown` are reserved. Examples: `my-worker`, `claude-web`, `agent1`.

Dalan treats every name the same. Choose one name for each agent, and use it in every command.

Name the worker when you install. To add one later, run `dalan worker add NAME` and the restart command that it prints.

```sh
dalan service install --worker my-worker
```

## Connect

Start at the computer where Dalan runs, before you open the agent.

1. In a terminal there:

   ```sh
   dalan connect --worker my-worker
   ```

   It prints an address that ends in `/mcp`, and waits. The address holds no secret, so you can paste it into a chat.

2. In the agent's settings, add a custom MCP server (some apps call it a connector) with that address. Start its sign-in. The agent registers itself and opens a Dalan page with a code.
3. Type the code in the terminal. Read which app asks and what it may do, then type `yes`. If the time runs out, run the command again and start the sign-in again in the app.

## Check that it is connected

```sh
dalan connect list
dalan status --json
```

- In `dalan connect list`, the worker's connection shows `revoked_at: null`.
- In `dalan status --json`, `last_worker_call_at` and `last_list_pending_at` move forward after the agent makes a call. Ask the agent to list its pending work, then run status again. A `401` or `connection_inactive` error in the agent means sign-in did not finish.

Then send a small read-only job with `--worker my-worker` and ask the agent to claim and finish that request ID. A new worker has no repository grants and cannot run host checks until you add them (see [Workers](README.md)).

## What Dalan does not do

Queuing a job does not start the agent. The agent must run something that checks Dalan: a message from you, or a schedule or wake hook on the agent's side. See [waking a worker](../pull-workers.md) and `dalan connect signal-token --worker my-worker`.

To disconnect, run `dalan connect revoke my-worker`.
