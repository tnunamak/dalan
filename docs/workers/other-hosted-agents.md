# Connect another hosted agent

This page is for a hosted agent that has no guide of its own: not ChatGPT, Claude, Gemini or Muse. Dalan does not care which agent it is. It cares that the agent can do the three things in the [worker list](README.md).

## What the agent must support

- **A remote MCP connector over HTTPS.** The agent's servers must be able to reach your bridge, so it needs a public HTTPS address. A `http://127.0.0.1` address works only for an agent on the same computer.
- **OAuth sign-in.** The agent registers itself with Dalan (dynamic client registration), then signs in with the authorization code flow and PKCE (S256). A web client's redirect address must be a plain `https://` URL. Dalan refuses a client that gives no redirect address.
- **Tool calls.** The agent calls `list_pending`, `claim`, `get`, `progress` and `finish`.

## Choose the worker name

The name is yours. It must be lowercase, start with a letter, and use only letters, digits, `-` and `_`, up to 32 characters. `pool` and `unknown` are reserved. Examples: `my-worker`, `claude-web`, `agent1`.

Dalan treats every name the same. Choose one name for each agent, and use it in every command.

The bridge reads its worker names when it installs. Name the worker at install time. Later, `dalan service install` with a different `--worker` set is refused, so a name you leave out cannot be added by re-running install.

```sh
dalan service install --worker my-worker
```

## Get the connector URL

Install prints a private connector URL, `https://HOST/<secret>/mcp`, and saves it in a private file. Treat it like a password: paste it only into the agent's connector settings.

## Connect

1. On the bridge computer, open a pairing window:

   ```sh
   dalan connect start --worker my-worker
   ```

2. In the agent's settings, add a custom MCP server (some apps call it a connector). Paste the connector URL. Start its sign-in. The agent registers itself and opens a Dalan page with a code.
3. On the bridge computer, compare the code and approve it:

   ```sh
   dalan connect pending
   dalan connect approve CODE --worker my-worker
   ```

   Approve only when the code matches the one on the sign-in page and the worker name is the one you meant.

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
