<a id="step-by-step"></a>

# Manual setup

`try` runs ordinary `dalan` commands in a private trial home. Use this page to run each piece yourself: to keep the bridge in the foreground, to choose your own worker name, or to set up a client that `try` does not cover. You need the npm package, two shells and a compatible HTTP MCP worker client with OAuth. This page uses the [installed CLI](getting-started.md#install-the-cli); `npx` alone does not put it on your persistent PATH. On Windows, use a shell inside WSL, not PowerShell or Command Prompt.

For a hosted first result instead, use `dalan try --public` (after `npm install -g @tnunamak/dalan`) ([hosted trial](getting-started.md#quickstart)). Dalan asks Gozar for a public HTTPS route and asks for consent before exposure; some routes are temporary and some route operators can read the connector URL and traffic. Keep private work out of the demo. A temporary demo link can change or stop without warning; the three-hour trial limit is not an availability promise. For a bridge that keeps running, use `dalan service install` ([service setup](service-setup.md)); it needs no `DALAN_HOME`. The loopback recipe below creates no public route and uses its own home, so it sets `DALAN_HOME` as an override.

<a id="owner-and-requester-setup"></a>

## Owner and requester setup

1. Follow [Install the CLI](getting-started.md#install-the-cli). In the server shell, record the package directory and the actual Node executable before changing `HOME`:

   ```sh
   DALAN_PACKAGE="$(npm root -g)/@tnunamak/dalan"
   NODE_BIN="$(node -p 'process.execPath')"
   ```

   If you used the `$HOME/.local` prefix, set `DALAN_PACKAGE="$HOME/.local/lib/node_modules/@tnunamak/dalan"` instead. `dalan --version` and `"$NODE_BIN" --version` should succeed before you proceed. The explicit Node path avoids a version-manager shim looking in the new bridge home.

2. Choose a new, private bridge home. It must not exist yet and must not be a `try` home (`init` refuses an existing profile). Export it in every shell that you use, including the server shell; `DALAN_HOME` overrides the remembered service home, and `dalan` reads it as this bridge's home. Keep paths short and free of spaces.

   ```sh
   export DALAN_HOME="$HOME/.local/share/dalan-manual-trial"
   ```

   If you forget this in a new shell, `dalan` stops with `DALAN_HOME is not set` while the default trial home exists. Without a trial home, it uses your normal home, and `dalan status --json` then shows an unexpected bridge or fails. In both cases, export the variable again.

3. Create the worker profile and start the bridge on loopback with built-in OAuth. The listener binds only `127.0.0.1`, and every MCP call still needs an approved OAuth token.

   ```sh
   export DALAN_LOOPBACK=1 DALAN_AUTH_MODE=builtin DALAN_PORT=8799
   dalan init --worker local --public-url http://127.0.0.1:8799
   HOME="$DALAN_HOME" "$NODE_BIN" "$DALAN_PACKAGE/src/server.mjs"
   ```

   **Check:** `init` reports a new worker profile for `local`, and the server prints `MCP listening on 127.0.0.1:8799` and keeps running. Leave this terminal open: closing it stops the bridge. If you plan a repository job, add `--enable-workspace` to the `init` command before creating the home, and add `DALAN_ENABLE_WORKSPACE=1` to the server command. Both the worker grant and the host flag are required; exact repository access is granted separately. If the port is taken, choose a free port and replace `8799` in the exported `DALAN_PORT`, the init public URL, and the server command. Use that same port in the worker's MCP URL.

4. In a second shell, export the same `DALAN_HOME`, then check the bridge.

   ```sh
   dalan paths --json
   dalan status --json
   dalan doctor --json
   ```

   **Check:** `config_dir` is inside your bridge home, and status returns the queue state. Doctor may say that host checks are unavailable; the first job does not need them. A socket connection error means the server is not running or this shell uses another home. (`DALAN_PORT` sets the MCP listener port, not the admin socket, which is derived from the home.)

<a id="worker-setup"></a>

## Worker setup

1. **Allow the client's callback and open a pairing window**, both before you add the connection in the client. Find your client's callback URI, then allow the narrowest pattern for it: its exact host and path. For example, Codex CLI uses `http://127.0.0.1/callback` and Claude Code uses `http://localhost/callback`.

   ```sh
   dalan connect allow-callback 'CALLBACK_PATTERN'
   dalan connect start --worker local
   ```

   The [callback pattern rules](setup-reference.md#callback-patterns) list what a pattern may contain and what it matches.

   **Check:** `dalan connect pending` shows an open window for `local`. The window stays open for 10 minutes (`--minutes N` changes it); if it reports `No pairing window is open`, run `dalan connect start --worker local` again.

2. **Add the connection in the client**, on the same computer. The MCP URL is `http://127.0.0.1:8799/SECRET/mcp`, where `SECRET` is the `BRIDGE_PATH_SECRET` value in `$DALAN_HOME/.config/dalan/env` (on an older, unmigrated home: `$DALAN_HOME/.config/dot-bridge/env`). Keep the URL private. Choose OAuth authentication. Codex CLI starts the sign-in as soon as you add the connection; the [Codex recipe](worker-clients.md#native-cli-worker-codex-cli) shows the order.

3. **Approve the sign-in.** Start the sign-in in the client and keep the browser page with the pairing code open. In the owner shell, inspect the pending attempt, then approve it. A client on this computer with a loopback callback is a native client; its approval needs `--confirm-redirect` with the exact redirect that `pending` shows.

   ```sh
   dalan connect pending --verbose
   dalan connect approve CODE --worker local --confirm-redirect REDIRECT
   ```

   For a hosted client with an HTTPS callback, leave out `--confirm-redirect` (the command refuses it there):

   ```sh
   dalan connect approve CODE --worker local
   ```

   Before you approve, compare the code with the browser page and check the redirect. `pending` shows the MCP URL with the secret hidden as `<secret>`; check its scheme, host, port and the `/mcp` ending. Expect the scopes `dalan.read dalan.work`. The older names `dot-bridge.read dot-bridge.work` give the same access. Dalan also accepts `openid` and two optional integration scopes, `t3.read` and `t3.write`; in this version those two give no extra access, but do not approve a scope that you did not expect. The client name comes from the client and proves nothing about its identity, and `--confirm-redirect` only catches a typo.

   Each attempt has its own code: approving one code approves no other. Approve only the code that your own browser page shows, even if it is not the newest: anyone who has the connector address can start a newer one. When the worker is on another person's computer, they read the code from their browser page and tell you over a trusted channel.

   **Check:** the browser returns to the client, which now lists Dalan's tools, including `list_pending` and `claim`.

<a id="submit-finish-and-read-the-result"></a>

## Submit, finish and read the result

Any shell or coding agent that can run `dalan` can be the requester. Run these commands with `dalan` on your PATH and `DALAN_HOME` set to the bridge home.

1. Make a request ID with `node -e "console.log(require('node:crypto').randomUUID())"`, then save this job as `first-job.json` with that ID. Never reuse another job's ID, and keep the file for retries.

   ```json
   {
     "schema_version": 1,
     "request_id": "req_<stable UUID>",
     "brief": "Report the exact phrase: bridge first report. Do not read files, run commands or call external services.",
     "inputs": [],
     "expected_output": "Text report containing: bridge first report.",
     "execution_scope": "read-only"
   }
   ```

   ```sh
   dalan submit --worker local --execution none --consumer owner-digest --file first-job.json --json
   ```

   **Check:** the response contains your `request_id`; use it as `REQUEST_ID` below. If the response is lost, submit the same file with the same options again: the bridge recognizes the same job.

2. In the worker client, send this prompt with your request ID:

   > Request REQUEST_ID is your only job: claim it with Dalan, do what its brief asks, report progress and finish it with the claim_id. Stop if it is missing or cancelled. Claim no other job.

   The worker calls `list_pending`, `claim`, `progress` and `finish`.

3. Wait for the result and read the report.

   ```sh
   dalan wait REQUEST_ID
   dalan get REQUEST_ID
   ```

   **Check:** the job is finished and its report contains `bridge first report`. If nothing happens, the job is only queued: send the prompt in step 2. If `wait` times out, inspect the job with `get` and ask the worker to check Dalan again.

   To find results later, for example after a restart, run `dalan inbox --all --json`. It covers the last 72 hours; add `--since` for older results. In a fresh shell with no session ID, plain `dalan inbox` lists every receipt in this bridge home. A resumed agent can have a different session label from its earlier one: use the saved label with `--producer ID`, or `--all` to list every receipt.

4. Review the report and record your decision.

   ```sh
   dalan decide REQUEST_ID accepted
   ```

   **Check:** the response records `accepted`. Review a real report or patch before you accept or apply it. When you are done, press Ctrl-C in the server terminal. Keep the bridge home if you need its receipts or connection again.
