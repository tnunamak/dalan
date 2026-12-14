<a id="step-by-step"></a>

# Manual setup

`try` runs ordinary `dalan` commands in a private trial home. Use this page to run each piece yourself: to keep the bridge in the foreground, to choose your own worker name, or to set up a client that `try` does not cover. You need the npm package, two shells and a compatible HTTP MCP worker client with OAuth. This page uses the [installed CLI](../README.md#install-the-cli); `npx` alone does not put it on your persistent PATH. On Windows, use a shell inside WSL, not PowerShell or Command Prompt.

For a hosted first result instead, use `dalan try --public` (after `npm install -g @tnunamak/dalan`) ([hosted trial](../README.md#quickstart)). Dalan asks Gozar for a public HTTPS route and asks for consent before exposure; some routes are temporary and some route operators can read the connector URL and traffic. Keep private work out of the demo. A temporary demo link can change or stop without warning; the three-hour trial limit is not an availability promise. For a bridge that keeps running, use `dalan service install` ([service setup](service-setup.md)); it needs no `DALAN_HOME`. The loopback recipe below creates no public route and uses its own home, so it sets `DALAN_HOME` as an override.

<a id="owner-and-requester-setup"></a>

## Owner and requester setup

<<<<<<< HEAD
If you already have a connected worker and have finished the text-only demo, jump to [your first pinned repository job](#first-pinned-repository-job). Otherwise follow this setup and finish the text demo first.

1. Install Dalan and put `dalan` on your PATH.
=======
1. Follow [Install the CLI](../README.md#install-the-cli). In the server shell, record the package directory and the actual Node executable before changing `HOME`:
>>>>>>> origin/main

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

<a id="first-pinned-repository-job"></a>

### First pinned repository job

Use the same bridge home and connected worker that returned your text report. This example uses the local worker named `local`; substitute your own worker name in both commands if it differs. For repository work the bridge needs Git, Python 3.8 or newer, workspace access enabled when that home was created, and a host GitHub credential that can read the chosen repository. The worker must already be allowed that exact repository. Check the worker before submitting:

```sh
dalan worker list local --json
```

If the repository is not allowed, or the text-only home was created without workspace access, stop here. Use the [repository setup requirements](usage.md#repository-jobs-review-mode-and-checks) to arrange only the access you intend. Do not reuse a trial home as a persistent service or put a credential in the assignment.

**1. Save the assignment as `repository-job.json`.** The repository, full commit SHA, file and task below are fictional. To use the example for real work, substitute a repository and full published commit you have approved, plus one existing file and a matching tiny edit. Choose a fresh request ID once (a `req_` prefix plus a UUID works), save it in this file, and keep the file unchanged for retries. The read and write lists must name that same existing file. Do not add a directory or any new output path.

```json
{
  "schema_version": 1,
  "request_id": "req_4cbe390e-7cc8-4b2a-9f76-081c3d3cd694",
  "brief": "In docs/welcome.md, replace only the sentence Welcome to the demo. with Welcome to the sample project. If the original sentence is missing or occurs more than once, report a blocker instead. Do not read or change any other file, run commands or checks, or publish anything.",
  "inputs": [
    {
      "github_repo": "example-owner/first-pinned-repo",
      "base_sha": "0123456789abcdef0123456789abcdef01234567"
    }
  ],
  "expected_output": "A sealed patch changing only docs/welcome.md and a short summary. Say that checks were not run.",
  "execution_scope": "implementation",
  "scope_paths": [
    "docs/welcome.md"
  ],
  "read_paths": [
    "docs/welcome.md"
  ]
}
```

**2. Submit without host execution or external delivery.** `implementation` permits the single scoped change in the bridge’s private workspace; `--execution none` provides no host checks or commands. `--deliver none` keeps the result in Dalan.

```sh
dalan submit --worker local --execution none --deliver none --file repository-job.json --json
```

Confirm the returned `request_id` is the one in the file. Give your connected worker only that ID and tell it to claim that job, make the edit in its temporary workspace, and seal the patch. It must not apply anything to your checkout, push, or open a pull request. A quiet submission queues work; it does not start the worker. If a response is lost, read the original request using the same ID and home before deciding whether to retry the identical submission.

**3. Read the existing owner receipt and inspect the patch.** Run these from the same bridge home, with the saved assignment in your current directory:

```sh
REQUEST_ID="$(node -p 'require("./repository-job.json").request_id')"
dalan wait "$REQUEST_ID"
dalan get "$REQUEST_ID" --json
```

If the job is still queued, timed out, or returned a blocker, inspect the existing record and stop rather than submitting a replacement. If it completed, confirm the expected base in `report.workspace_evidence` and find its sealed `patch_artifact.artifact_id` and `sha256`. If these are missing, do not treat the change as verified.

Replace `ARTIFACT_ID` with the ID from that receipt. Pick a new output filename if the example name already exists:

```sh
dalan artifact ARTIFACT_ID --output repository-job.patch
node -e 'console.log(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync("repository-job.patch")).digest("hex"))'
```

Compare the printed digest with the receipt’s `sha256`, then open the patch as text and check that its only changed file and hunk match the assignment. Stop on a mismatch. Stop here even if they match: keep the receipt and patch for review. Do not apply, publish, or claim checks ran. No changes were made to your checkout.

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
   dalan connect pending
   dalan connect approve CODE --worker local --confirm-redirect REDIRECT
   ```

   For a hosted client with an HTTPS callback, leave out `--confirm-redirect` (the command refuses it there):

   ```sh
   dalan connect approve CODE --worker local
   ```

   Before you approve, compare the code with the browser page and check the redirect. `pending` shows the MCP URL with the secret hidden as `<secret>`; check its scheme, host, port and the `/mcp` ending. Expect the scopes `dalan.read dalan.work`. The older names `dot-bridge.read dot-bridge.work` give the same access. Dalan also accepts `openid` and two optional integration scopes, `t3.read` and `t3.write`; in this version those two give no extra access, but do not approve a scope that you did not expect. The client name comes from the client and proves nothing about its identity, and `--confirm-redirect` only catches a typo.

   For a native client, each attempt has its own code: approving one code approves no other. For a hosted client, only the newest attempt can be approved. When the worker is on another person's computer, they read the code from their browser page and tell you over a trusted channel.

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
   dalan submit --worker local --execution none --deliver none --file first-job.json --json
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
