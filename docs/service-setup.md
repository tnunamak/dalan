# Run Dalan as a service

Install Dalan once to keep your MCP agent connected to your Mac or Linux computer. You do not need to run the trial first.

Before you begin, [install the CLI and check its version](getting-started.md#install-the-cli). A service needs that installation (`npm install -g @tnunamak/dalan`): `npx` keeps Dalan in a temporary folder, so `dalan service install` refuses to run from there. Your agent's account must allow custom MCP connectors. Run the commands below in an interactive shell under the account that will own the bridge.

<a id="owner-setup"></a>

## Install and connect your agent

- **macOS:** The installer uses a per-user LaunchAgent. Run it as your logged-in user, not with `sudo`.
- **Linux:** The installer uses the systemd user manager. Run `systemctl --user --no-pager status` first. If it cannot connect to the user bus or systemd is not running, use the [foreground trial](getting-started.md#verify-the-install-with-a-local-first-job) instead.
- **Windows:** There is no native Windows service. Run Dalan inside WSL. Use the Linux service instructions only if systemd and its user manager are available in that distribution; otherwise use the foreground trial. The bridge stops when its WSL distribution stops.

This example names your worker `assistant`. If you chose `muse`, `chatgpt` or another name, use it throughout. For a first job on your own repository, follow [the cloud setup](whole-repositories.md) instead. It turns on the repository tools. You choose which repositories to allow.

For an agent on this computer (Claude Code, Codex CLI, opencode), add `--local` to the install command. The bridge then answers only on this computer: no route, no public address, no account. The install then prints the one command that starts your agent for each job, `dalan worker run`; it signs in by itself, so skip `dalan connect start` below. Codex CLI signs in itself: see [local worker clients](worker-clients.md). A hosted agent cannot reach a local-only service; give it a second one with its own `--home DIR`.

```sh
dalan service install --worker assistant
dalan connect start --worker assistant
```

The install first says that every program that runs under your account can use Dalan as you, because it can read the owner key, and asks you to accept that; answer `y`, or pass `--accept-same-uid` when no terminal can answer. Dalan then chooses a free port and asks Gozar which routes meet its requirements. [How your bridge gets a public address](#how-your-bridge-gets-a-public-address) explains what Gozar is and what each route needs. Review the setup steps and approve the route in the terminal. Dalan installs the background service and writes the connector URL after Gozar verifies the route.

Run `dalan doctor --readiness` (or add `--json`) to inspect the selected bridge home's local install record without contacting the service. It distinguishes prepared setup, setup the installer recorded as complete, pending enrollment, older records without a completion milestone, and an unknown state. It does not read the connector URL, open the jobs database, or check whether the bridge is running. The installer records completion only after its existing setup steps succeed and it writes the local connector file. The installer checks that the same local setup plan is still recorded before publishing the connector file. If a bound record no longer matches its plan, the diagnostic reports an unknown state. New and re-confirmed installations also retain a local witness for the owner and the actual home and configuration directories. Copying the install record into a replacement directory does not make it the same install; the diagnostic reports unknown and an install retry refuses to adopt that bound record. Older unbound records can still be inspected. This witness is not a backup or a restore procedure. This is a local consistency check, not proof of current readiness or a new permission. Use `DALAN_HOME` to select a different bridge home.

Run `dalan setup` to save a route choice for future public runs. To resume cleanup, run `dalan setup --cancel OPERATION_ID` with the setup operation ID printed in the terminal. Review each offered action separately. Removing a resource, revoking its authorization and disconnecting a locally stored credential have separate effects.

Install prints only the path of the file that holds the private connector URL (the `Connector URL (keep private)` line). Read the URL with `cat ~/.local/share/dalan-service/resource-url`, or with the `Home:` path install printed if you chose another home. Add it to the agent as **Dalan** and start sign-in there. [See the steps for Muse and ChatGPT](whole-repositories.md#connect). If ten minutes pass, repeat `dalan connect start --worker assistant` with your worker name and sign in again with the same link. Check the code on this computer:
```sh
dalan connect pending
```

Compare the pending code with the code in your client. Only if they match, run the line that `pending` prints after `APPROVE`. For a hosted agent it is this command, with your code:
```sh
dalan connect approve CODE --worker assistant
```

For a program on this computer (Codex CLI, for example) the line also has `--confirm-redirect` with the address that the code goes back to. Dalan refuses the short form there.

Type the six characters in parentheses when prompted. Keep the connector URL and codes private. Approve only a sign-in you started.

Next, [send your first job](getting-started.md#give-your-connected-agent-a-job), using `assistant` as the worker name. Dalan queues jobs. Ask your agent to claim them, or let it [check by itself](pull-workers.md#ways-to-start-a-run). A new installation has no repository grants or permission to run host checks.

### How your bridge gets a public address

A hosted worker (ChatGPT, Claude, Muse and so on) cannot reach a computer behind a home router. It needs a public HTTPS address that leads to your bridge. Dalan does not build that address itself. It uses Gozar, a library that ships inside the Dalan package. Dalan tells Gozar what it needs: an HTTPS address, reachable from the internet, that keeps working for an OAuth sign-in and streaming. Gozar lists the routes that fit, with what each needs and who can read your traffic. The install shows that list and asks you to approve one route in a terminal. It never opens a route without that approval. Gozar adds no sign-in of its own; Dalan's secret connector path and pairing code protect the bridge.

Gozar supports Linux and macOS. On Windows (outside WSL) every route is refused.

Which routes you see depends on what Dalan asks for and on what is set up on your computer. A service install asks for a stable address, so Gozar offers only routes that keep the same address across restarts. A trial (`dalan try --public`) accepts a temporary address, so its list can differ. Each offer says whether it needs an account, whether a relay can read your traffic, and what must be installed or signed in on this computer. Read that text before you approve. Routes that stop when the starting program stops, that use plain HTTP, or that only your private network can reach are not offered, because a hosted worker could not use them. See [what each provider needs and costs](https://github.com/tnunamak/gozar/blob/main/docs/providers.md).

Pass `--route NAME` to `dalan service install` or `dalan try --public` to choose an offered route by the name Gozar shows. A computer behind a home router usually has no lasting address yet. In a terminal, the install then offers to set one up, says what it costs and needs, and leads you through the missing steps. If you answer `n`, or if there is no terminal, it changes nothing and prints the three choices: `--local`, a provider that lacks only its setup on this computer, or an HTTPS address you already run.

If you already run an HTTPS address and a reverse proxy, you need no third-party route and no account: pass `--public-url https://HOST`, as described in [An existing reverse proxy](#an-existing-reverse-proxy).

### Optional checks

### Verify the first job in four steps

| Check | What it proves | If you are not there yet |
|---|---|---|
| **Recorded install:** `dalan doctor --readiness --json` | `installation: completed` is historical local evidence for this home. The output still says `runtime: not-checked` and `managed_readiness: unqualified`. | Read the `bridge home:` line in `dalan doctor`. A missing or unknown record does not say whether the service is running. |
| **Running bridge:** `dalan status --json` | A reply proves the selected local bridge responded to the status read. It does not prove a worker is connected. | Verify the service in the same home using [the service checks](operations.md#restart-a-service-and-check-its-state). |
| **Connected worker client:** In the actual worker client, find Dalan in its tools and call `list_pending` once without claiming a job. | A queue reply from that client proves its connector loaded and it can read the queue, even when it is empty. A saved config or an approved pairing alone does not prove this. | Use `dalan connect list` to check that you paired the intended worker, then check that exact client's tool list. |
| **First job returned:** Keep the request ID from the text-only submit; start the worker as described there. Run `dalan wait REQUEST_ID` and `dalan get REQUEST_ID --json`. | The same request ID with `report.outcome: completed` and the requested report text is the first end-to-end proof. | Check that same request ID again if the wait timed out or the job is still queued. A queued job, a wake, a claim, or a blocked report is not a completed first job. |

`dalan doctor --auth` is optional. On an unpaired worker it can create and revoke a temporary test connection to check the public route and sign-in flow. On an already paired worker it leaves the connection alone and only checks discovery. Neither outcome tests your actual worker client.

### More workers and advanced setup

To configure several workers, repeat the flag in the install command, for example `dalan service install --worker assistant --worker reviewer`, and pair each separately. A worker name starts with a lowercase letter, uses lowercase letters, digits, hyphens or underscores, and is at most 32 characters; `pool` and `unknown` are reserved.

### Pairing details

A client on this computer with a loopback callback needs `--confirm-redirect` with the exact redirect that `pending` shows; see [worker pairing](manual-setup.md#worker-setup). A worker on another computer follows [Native client on a remote HTTPS bridge](worker-clients.md#native-client-on-a-remote-https-bridge). Then run [submit, finish and read the result](manual-setup.md#submit-finish-and-read-the-result) with `--worker` set to your worker's name.

Where the README and manual setup use the trial worker `local`, use your service's worker name as `NAME`:

- Submission: pass `--worker NAME` to `dalan submit` for the first job and for every repository job.
- Repository grants: `dalan worker allow NAME OWNER/REPO` and `dalan worker list NAME --json`.
- Repository tools: install with `--enable-workspace`, or run `dalan service workspace on` later. It sets the service and every worker that has no setting of its own, restarts the service, and keeps your home, workers, grants and jobs. Refresh the connector in each hosted worker afterwards so it sees the new tools. `dalan service workspace off` reverses the service setting and leaves the worker settings alone.

`wait`, `get` and `decide` select the job by request ID and take no worker flag.

The rest of this guide covers advanced routes, migration, updates and removal. None is required for the first connection.

### An existing reverse proxy

If you already serve a stable HTTPS address through your own reverse proxy, give it to the installer. Dalan then does not contact Gozar, the tool it uses to publish a route it allocates, and does not load it. Add `--gozar` if you want Gozar to register the address and check that it reaches Dalan. This command is a template. Replace `PUBLIC_HOST` with your proxy's public hostname, `PORT` with a free local port number for Dalan to listen on, and `TARGET_IP:TARGET_PORT` with the IPv4 address and port your proxy forwards to, such as `127.0.0.1:8787` (a hostname is refused):

```sh
dalan service install --worker assistant --public-url https://PUBLIC_HOST --port PORT --target TARGET_IP:TARGET_PORT
```

Without `--gozar`, Dalan writes the connector URL for your address and does not check that the address reaches the bridge. Open the connector URL from another computer, or run a first job, to prove it. With `--gozar`, run the command in a terminal and approve the matching owner-managed offer shown by Gozar; Gozar then records and verifies the existing origin and listener. You retain the proxy and its configuration either way. Prepare the proxy first so the public origin forwards to the address in `--target`, an IPv4 address and port such as `192.168.1.20:8792`. Preserve the public `Host` header. The bridge rejects requests with another Host, including requests that try to replace it with `X-Forwarded-Host`. TLS ends at the proxy. Keep the secret path out of proxy logs.

The proxy must forward these routes without removing their prefixes, methods, query strings, authorization headers or cookies:

| Route | Purpose |
|---|---|
| `/<secret>/mcp` | Carries worker MCP requests. |
| `/.well-known/oauth-protected-resource/<secret>/mcp` | Identifies the protected resource and authorization server. |
| `/.well-known/oauth-authorization-server/<secret>/oauth` | Publishes OAuth endpoints. |
| `/.well-known/openid-configuration/<secret>/oauth` | Provides the discovery alias. |
| `/<secret>/oauth` and `/<secret>/oauth/*` | Handle OAuth and browser pairing. |
| `/signal/*` | Answers wake hooks when configured. |
| `/.well-known/gozar/service` | Answers the Gozar check, with its query string. |

An unauthenticated request to `/admin` on the public origin must return 404. The Dalan process listens on `127.0.0.1:PORT`. On Linux, when the target is another address on this computer, pass `--lan-port N`; the service then opens the target address and forwards it to the loopback listener. Use a distinct non-wildcard address, not 0.0.0.0, which collides with loopback. macOS refuses other targets: use `--target 127.0.0.1:PORT` with the same port as `--port`. If Gozar runs on this computer and reaches loopback directly, use `--target 127.0.0.1:PORT`. Challenge verification binds the receiving socket port to the declared target port. Keep the target port and the Dalan listener port equal for route proof. A custom check supplied with `--verify-cmd COMMAND` cannot grant permission to publish a connector URL.

### Migrate an older bridge

For existing installations, create the new home and copy each worker's repository allowlist. Change the `--source` path if your old bridge keeps `workers.json` elsewhere:

```sh
dalan service migrate-workers \
  --home "$HOME/.local/share/dalan-service" \
  --source "$HOME/.config/dot-bridge/workers.json"
```

Add one `--source PATH` per further old bridge home, replacing `PATH` with that home's `workers.json`.

The helper reads the source files without changing them. If an older home has no `workers.json`, it can read the adjacent `workers-repos.json` migration journal. It preserves worker names and repository allowlists, and copies supported worker capabilities and guidance. It does not copy OAuth registrations, tokens, jobs or results. The new bridge starts with `default_execution: none`. Workspace access defaults to denied; add `--workspace-worker NAME` for each worker that needs an explicit workspace grant. This option records the owner's grant; it does not require an earlier audit record. Existing explicit `workspaceAllowed` and T3 capability settings are retained. Destination declarations are copied, but old destination approvals bind old jobs and connections, so each new job requires a fresh approval.

Optionally pass `--source-db PATH` for each old job database. The helper opens it read-only and writes a private `service-migration.json` checklist containing active subscription counts, callback origins and destination approval counts. It omits callback paths, query strings, signing secrets and encrypted records. This checklist grants no authority. Re-enrol every connector, call `events/subscribe` with a fresh signing key, and approve each new destination revision. Without `--source-db`, the checklist still records those required steps but has no old subscription inventory. For a brand-new bridge, skip migration and pass `--worker NAME` once for each worker instead; those initial workers have empty repository allowlists, no capabilities, and no host execution.

### Move from a trial to a service

A service needs a fresh home; do not point it at a trial home. To keep trial results, save them first while `dalan try` still runs: with `DALAN_HOME` set to the trial home that `try` printed, run `dalan inbox --all --json` to list request IDs, then `dalan get REQUEST_ID --json > result-REQUEST_ID.json` for each result you want, replacing `REQUEST_ID` with each ID. Then stop the trial with Ctrl-C, install the service, and pair the worker again. Pairing replaces the worker client's old connection; remove the old entry first with `codex mcp remove NAME` or `claude mcp remove --scope user NAME`, where `NAME` is the connector name you gave the client.

The agent that sends the jobs has an entry of its own, named `dalan`, that still points at the trial. Remove it with `claude mcp remove dalan --scope local` in the project where you added it, or with `codex mcp remove dalan`. Then [connect that agent to the service](getting-started.md#send-jobs-from-your-local-agent).

### Keep the service running

On Linux the service starts when the systemd user manager starts. Without lingering, that may be your first login after a reboot. If the bridge must start before login, ask an administrator to run `loginctl enable-linger USER`, replacing `USER` with the account that owns the bridge. Install checks `loginctl show-user $USER -p Linger` and, when it says `Linger=no`, prints a warning with that fix and the reason: the bridge stops when you log out and stays down after a reboot until you log in. The warning never fails the install. On macOS the LaunchAgent starts when you log in and stops when you log out, so it does not run unattended after a reboot until someone logs in.

**After you change or remove a version of Node,** the service may not start: with nvm, fnm, volta or asdf, Dalan lies in the folder of one Node version. Install Dalan with the Node that you use now (`npm install -g @tnunamak/dalan`), then run the same `dalan service install` command as the first time. It writes the new paths and starts the service. Your workers, connections and jobs stay. If you edited a service file yourself, the command refuses and names that file.

`--write-units-only` writes the service files for offline inspection. It uses the current CLI, does not start or contact the service, and does not initialize the bridge home, import the route provider, or reserve a port. It uses the saved install port if present; otherwise automatic planning proposes port 8789 without checking availability. It does not create a public route or a connector URL. The preview will not replace an existing unit or plist whose contents differ, even if Dalan originally generated it. On Linux, it stages all missing unit contents before publishing any new unit, so a staging write error leaves no incomplete unit under its final name. Publication is exclusive for each file, not one transaction for the whole set. Run the normal install afterward to check availability and complete setup under the installed service's existing migration rules.

### Restarting and backing up built-in sign-ins

With compatible code, a restart using the same private home and issuer preserves an unexpired built-in OAuth access token while its grant and connection remain live. The issuer includes the public origin and secret path. Access tokens last up to one hour.

Before an upgrade or restore, stop the bridge and every other writer and make a consistent SQLite backup. Preserve the complete active private config directory, including `as.json`, `as-jwks.json`, `as-cookie-keys.json`, `as.sqlite` and its sibling `as-storage.key`; the keys alone cannot restore sign-ins. Follow the [backup and rollback steps](operations.md#upgrade-and-rollback).

For the built-in public-client flow, a client that loses a refresh response can recover it only by retrying the identical request within five seconds, while the successor token and connection remain live. A retry after that window can fail and require the client to pair again. This is not a promise of recovery after a longer outage or across incompatible code or storage changes.

<a id="after-a-reboot"></a>

## After a reboot

The bridge and the worker come back by separate rules:

- **Bridge.** Linux starts it with the systemd user manager (see lingering above). macOS starts it at your login. Check with `dalan service status` and `dalan status`.
- **Your agent.** Dalan does not start or schedule the agent, unless you use [`dalan worker run`](worker-run.md). Once `dalan status` answers, open the client where you connected the agent and ask it: “Use Dalan to list pending jobs, claim the oldest job within your permissions, follow its brief, report progress and finish it. Stop when no jobs remain.” Check the result with `dalan wait REQUEST_ID` or `dalan get REQUEST_ID --json`, replacing `REQUEST_ID` with your job's ID.

A schedule or hook in the worker's vendor tool is outside Dalan's supported path; [pull workers](pull-workers.md#ways-to-start-a-run) lists the patterns and what they cost. A queued job still expires under the [preparation-expiry rule](pull-workers.md#jobs-the-worker-never-takes) if no worker claims it in time.

## When the public address is closed

Somebody can close the public address of the service with another program: with the command of its provider, for example, or with `gozar stop`. Dalan keeps running and keeps its jobs, and updates work as before. Only agents outside this computer cannot reach it. `dalan status` says that the address is closed, and you get one alert.

Dalan does not open the address again by itself. To open it, run this command in your own terminal:

```sh
dalan service open-address
```

It shows the address and its terms, and asks you to type the first characters of a code that it shows. That approval counts for this address, this provider and this one time. Without a terminal, and in an agent's session, the command refuses and prints the line for you to run. This keeps an agent from opening the address by accident. It is not a wall: a program that runs under your account can still act as you.

If the opening or a pause (`gozar suspend`) is cut off halfway, `dalan status` says so and the same command finishes it. If the address stays without a proof for several minutes, `dalan status` says that as well. If the address was removed and another program on this computer uses it now, for example a second install of Dalan, `dalan status` says that too, and the command leaves it alone.

An update keeps your approval for the same address, local port and terms. If nobody closed the address, or you only paused it with `gozar suspend`, the command opens it without a question.

If the terms change, for example if the provider can now read your traffic, `dalan status` tells you to run `dalan service open-address`. It shows the current terms and asks for a new approval. You can keep the address without removing it first.

If the provider is signed in to another account, switch back to the account you used for the address. Dalan checks the address again automatically.

Two other cases look alike, and `dalan status` and the alert tell them apart:

- **The provider knows this computer by another name**, for example after you signed in with another account. Give the computer its old name or account back. The command cannot help before that.
- **Another entry stands at the address.** Dalan cannot say whether the address is open then. Remove the entry with the provider's own program, and run the command.

## Service updates

Reinstalling the npm CLI is not a running-service update. The CLI version and the version selected for the service can differ; see the service status below before assuming a new package is active.

New installs leave automatic updates off. Pass `--auto-update` to enable a daily update check: a systemd user timer on Linux (daily, up to one hour of random delay) and a launchd agent on macOS (every day at a fixed minute between 03:00 and 03:59 that depends on the home). On Linux, a missed run can run when the user manager next starts. On macOS, a check missed while the Mac is shut down or you are logged out is not caught up at the next login; run `dalan service update --check` yourself or wait for the next scheduled check. The install receipt records the installed version as `approved_release`. Reinstalling preserves the saved update preference unless you pass `--auto-update` or `--no-auto-update`. On Linux, the timer needs your systemd user manager to run; it does not configure login lingering.

```sh
dalan service update --check
dalan service update
dalan service status --json
dalan service auto-update off
dalan service auto-update on
```

The home defaults to `~/.local/share/dalan-service` and Dalan remembers it; pass `--home DIR` only to select a different one. `service status` shows the selected version, saved automatic-update preference and last update result. On Linux, use `systemctl --user list-timers` to inspect the actual timer schedule. Turning updates off prevents future starts; it does not cancel an update already running. Preference changes refuse while an update holds the home lock. A release that was rolled back is recorded and skipped on later runs, including the timer; `dalan service update --retry` tries it again, and a newer or republished release is attempted normally. `service status` shows it as `failed_release`.

`--check` queries the public npm registry for the latest stable `@tnunamak/dalan` version and reports availability without installation or restart. A normal update installs the exact release under `HOME/versions/<version>`, with npm integrity checks and install scripts disabled. The registry's integrity value binds the downloaded bytes to its metadata; it is not an independent publisher signature. The original package must remain available until the first successful update. Later starts use the selected package through `HOME/current`.

**Large installations on 0.9.141 or older.** The command on your PATH starts the old updater this once. If you have sent tens of thousands of jobs, use the 0.9.142 updater instead, before the next daily update:

```sh
DALAN_NO_FOLLOW=1 npx -y @tnunamak/dalan@0.9.142 service update --yes
```

Use this for a service that `dalan service install` made. `--yes` approves the release's changed tool list or data format; read the release notes first.

Before switching, Dalan starts the candidate on a scratch loopback port against a private copy of the worker configuration, fresh mutable state, and synthetic keys made for that check. It never receives the service's signing, cookie, storage or operator keys. It checks initialization, ping and complete tool descriptors for every configured worker, then compares them with the running bridge. An unreachable worker, failed check or incomplete catalog stops the update. This local check does not test the public HTTPS route or hosted-client OAuth sign-in.

If a descriptor changes, the candidate stays staged and the last result is `connector_refresh_required`. To authorize switching to that release, run:

```sh
dalan service update --yes
```

Refresh the Dalan connector in each hosted client after that switch. `--yes` allows the catalog change; it does not skip integrity, scratch checks or post-restart health checks. The timer never supplies it. Equal catalogs permit an automatic switch, but they cannot prove equal tool behavior or authorization semantics. Restarting interrupts connections and can interrupt in-progress requests.

While a switch is in progress, the restarted candidate carries out no worker call, OAuth request or owner command and starts no background writer. A worker's tool call gets a tool result that says so and names the seconds after which to repeat it; its job, claim and uploads are kept. A client can still open its connection and read the tool list. Everything else gets a retryable 503 (`service_updating`, with `Retry-After`). This lasts until the update commits or rolls back.

Preparation has 15 minutes while the service keeps running. The switch gets up to another 15 minutes. Dalan rechecks the selected release, settings, database layout and storage key after the early copy. If they changed or the database more than doubled in size, run the update again. Each attempt tests a fresh copy. A trial that times out leaves the service running and the daily check can retry. To allow the trial more time, in seconds, use `dalan service update --rehearsal-timeout-seconds N` (1 to 3600); it never shortens the default limit. The trial always ends within the remaining preparation budget, even with a larger setting.

On Linux the daily update has a 33-minute limit, including three minutes for recovery. It respects shorter limits set by the service manager. Older timers and runs whose timer limit cannot be verified share one 15-minute budget. Run `dalan service auto-update on` to renew an older timer. If the daily updater stops with an unfinished switch, the new timer asks the service to start and recover. With no unfinished switch, it leaves a stopped service alone.

Since 0.9.142, Dalan makes most of the saved copy while the old service still runs. It stops the service only to copy what has changed, select the new release, restart and check it. A successful switch can take about ten seconds of standstill even with a large data folder, rather than minutes of copying. The time depends on what changed, startup and any data format change. If the update and a possible rollback cannot fit in the time left, Dalan stops before the pause, or restarts the old service without switching. Copying the files back after a failed switch can still take minutes.

On failure Dalan attempts to stop the candidate, restore the previous selection and saved state, then restart and check the old version. A failed rollback is reported separately. An interrupted switch leaves a transaction record for recovery. Recovery runs when the service starts (an `ExecStartPre` step, `dalan service recover`) and again on the next update attempt; it does nothing while another update is running. Retention keeps three staged versions, including the active and previous versions. This is update recovery, not a replacement for your own backups.

A service installed by 0.6.0 or 0.6.1 is adopted by its first `dalan service update` with no other step: Dalan reads the package path and node binary from the service unit, keeps that node binary, and leaves the original package in place until a later update succeeds. To turn on the daily timer for such a service, run `dalan service auto-update on`, or enroll it the long way: install the current Dalan package, then repeat its original `dalan service install` command with the same home, origin, port and target. Enrollment preserves keys and worker grants, changes the unit's package path and restarts it. Its timer stays off unless you pass `--auto-update` or run `service auto-update on`. A modified unit is refused for inspection. These update commands cover the service made by `dalan service install`; services from the older setup script are not enrolled automatically.

### Living with updates

**What a daily run does.** It looks up the latest stable release. With none newer, it changes nothing. With a newer one whose tool list matches, it installs, checks and switches by itself, and restarts the service. With a changed tool list, it stages the release and stops: the running version keeps serving jobs, and nothing switches until you run `dalan service update --yes`. A release that changes the format of your data waits in the same way. Each later daily run repeats the check and leaves it staged, until you approve or a newer release replaces it.

**Find out that an update waits.** Dalan sends no notice. Run:

```sh
dalan service status --json
```

In `last_result`, `outcome` is `connector_refresh_required` for a staged release (`candidate_version` names it), `data_format_change_requires_yes` when the staged release changes the format of your data (if it needs a connector refresh too, `connector_refresh_required` comes first and its message names both), `not_enough_disk_space` when the update does not fit on the disk (nothing was changed; the message says how much it needs), `rolled_back` or `rollback_failed` after a failed switch, `commit_uncertain` when Dalan cannot tell whether the switch committed (it keeps the candidate and recovery data and does not retry that release on its own), `live_service_unresponsive` when the running service did not answer the update's check within 180 s (nothing was stopped or changed, the release is not marked failed, and the next run tries again), `update_deadline_reached` when preparation or the trial timed out, or too little time remained to switch and, if needed, go back (nothing was switched, the release is not marked failed, and the next run tries again), `rollback_past_new_commit` when going back would discard jobs, claims or results committed since the copy saved before the update (the candidate stays selected; fix forward by running `dalan service update` again once a corrected release is out, or read the saved copy without replacing anything with `dalan restore FILE --archive OUT`, where OUT is a new file path outside the bridge data folder), `rollback_unverified` when the live database could not be read, so nothing proved that going back was safe (the candidate stays selected and the saved copy is kept, with `kept` naming it; read the database problem first, then fix forward the same way), `failed` when an update stops before or during the switch, `update_available` after a check finds a newer release, `skipped_failed_release` when the timer passes over a rolled-back release, and `up_to_date` when none is waiting. A top-level `failed_release` names a release that Dalan will not retry on its own.

**Approve and refresh.** Run `dalan service update --yes`, then refresh the connector in each hosted client before you send new jobs. Until you do, the client may still offer the old tool list.

- ChatGPT: open the Dalan connector and select **Refresh**, then test in a new conversation.
- Claude Code, Codex CLI and other clients: restart the client session so that it lists the tools again. If the new tools still do not appear, remove and re-add the connector as in [worker clients](worker-clients.md).

**Pause or check.** `dalan service auto-update off` stops the daily run; `dalan service auto-update on` restores it. `dalan service update --check` reports whether a newer release exists and records the answer in `last_result`; it installs nothing. Inspect the schedule with `systemctl --user list-timers` on Linux, or `launchctl list | grep -- -update` on macOS (the label is `org.dalan.<service>-update`).

**Go back after a change of the data format.** Such an update keeps a full copy of your settings and data (the `.config` and `.local` folders of the bridge home) from before it, because the older release cannot read the new format. Finished database backups beside the database stay where they are, and going back keeps them; an update that runs from 0.9.115 or later leaves them out of the copy where it can. `dalan service status` lists the copy and its size under `kept_updates`. To go back, run `dalan service go-back`. It says what you lose and changes nothing until you add `--yes`. It then stops the service, puts the copy and the older release back, starts it and checks that it answers. Everything done after the update is lost, and access that you took away since then comes back, so take it away again. If it is cut off, either nothing has changed yet, or the next service start finishes it. You can also run the same command again. The bridge serves nothing in between. If a start cannot finish it, for example because the disk is full, correct the cause and start the service again. A result file whose keep-until time has passed since the update is not brought back. Dalan keeps the older release as long as the copy exists. It never deletes the copy; delete the folder when you no longer need it.

**Roll back by hand in other cases.** Dalan has no command that returns to an earlier version after a successful update. Only a failed switch rolls back, and it does so by itself. `dalan service update --retry` retries a release that was rolled back; it does not restore an older one. To go back after a bad update, run `dalan service auto-update off` so the timer does not switch again, then follow [upgrade and rollback](operations.md#upgrade-and-rollback): stop the service, restore compatible state, and run the older code. Do not edit `HOME/current` by hand. Two things to know when you go back from 0.9.126 or later to 0.9.125 or earlier: take `auto_draft` out of `steward.json` first, because the older steward refuses the file, and send a job again if it waited with `--after` and `--also-worker`, because the older version cancels it (`release_refused`). Before you go back to a version older than 0.9.127, move the job folders that a trial kept (`.local/share/dot-bridge/worker-run/NAME/jobs` in the trial's folder) to another place: an older version does not know that they have to be read inside the protection.

The `dalan` command on your PATH normally follows the service's current package, so `dalan --version` prints the version it is using. Run `DALAN_NO_FOLLOW=1 dalan --version` to check the copy installed on your PATH instead.

### Switch on the newer tool list

A hosted client keeps the tool list that you approved. When the list changes, the client can refuse every call until you refresh the connector there. So a new release of Dalan leaves the list as it is, and you choose when to change it.

The newer list, `0.9.99`, lets a worker confirm the messages it read, say why a job failed, report its token use and say that its session ends. Every other function works with the default list.

1. Wait until no worker has a job.
2. On Linux, run `systemctl --user edit UNIT` with the unit name that `dalan service status` shows, and add:

   ```ini
   [Service]
   Environment=DALAN_WORKER_TOOL_LIST=0.9.99
   ```

3. Run `systemctl --user restart UNIT`.
4. Refresh the connector in each hosted client, as described in [Living with updates](#living-with-updates), before you send new jobs.

To go back, remove the line, restart the service and refresh the connectors again. Later updates keep your choice.

### Keep the local plugin up to date

For an installed service, run `dalan service plugins on`. Later Dalan updates also update this plugin. Run the printed registration command once for each client you use. Review the client's own approval requests. Use only one Dalan entry in each client. If you already use a versioned local marketplace, it keeps working until you register the fixed folder. If you installed the GitHub plugin or added a standalone MCP entry, remove that entry in the client before switching.

Dalan builds both plugins in its own home, under `requester-integrations/local`. The fixed folder always points to a complete pair. When Dalan goes back to the previous release, it puts the previous plugins back too. If you first turned on plugin updates after the update, Dalan builds the pair from the release you are going back to and checks for changes that need your approval. If it cannot build the pair, it keeps your current plugins and tells you in the go-back result. Dalan never changes your client settings, saved copies or approvals.

- Claude Code reads the local folder directly. Start a new session after an update.
- Codex hands out work by itself only when your `AGENTS.md` allows it. The command prints the line; [add it yourself](clients/codex-cli.md#let-codex-hand-out-work-by-itself).
- Codex saves a copy. When that copy needs refreshing, `dalan status` gives the command, usually `codex plugin add 'dalan@dalan-local'`. Run it and start a new session. Dalan checks the default client folders `~/.claude` and `~/.codex`. If you keep your settings elsewhere, check the installed version in the client.
- Wording and hook script repairs follow the release. If an update adds a hook, a tool or a permission, or Dalan cannot verify a change, the previous pair stays in place. Read `dalan status` and run the displayed `dalan service plugins accept CODE` only if you accept that change. The code belongs to that release. Check status again for a saved copy.
- Run `dalan service plugins off` to keep the current files and stop updates. Uninstalling the service moves the marketplace away with its home. Remove the plugin and its marketplace in the client if you no longer use them.

Use `--home DIR` on the service commands to select a particular installation. `dalan status --all` shows the installed and offered versions when it can identify the client entry. A version on disk does not tell you what a running session loaded.

## Steward schedule

The steward publishes finished patches and notes what became of the pull requests it recorded. It does not repair failing ones in this version. `dalan service steward on` installs a systemd user timer that runs one pass (`dalan steward tick`) every five minutes, with up to 30 seconds of random delay. A missed run happens when the user manager next starts. The steward needs `gh` (signed in with `gh auth login`) and `git` on your PATH when you turn it on; the timer unit records their folders. A reinstall or update of the service writes the units again while the schedule is on. It is Linux only for now; on macOS the command refuses and changes nothing.

```sh
dalan service steward on
dalan service steward off
dalan service status --json
```

`off` stops the timer and keeps the units and the steward's records. `dalan service uninstall` removes the units. Each pass writes `steward/last-pass.json` in the bridge's data folder. The bridge reads that file, which is how it notices when the passes stop. `dalan status --json` shows `steward: {enabled, last_pass_at, age_seconds, ok, errors}`; nothing is raised while the steward is off.

Two alerts use the same once-per-episode channel as the other bridge alerts (a condition must last 30 minutes before it pages):

- `steward_stale`: the steward is on, but no pass has finished in three periods (15 minutes), or none has ever finished. The timer or the pass is not running. Check `systemctl --user status <unit>-steward.timer` and run `dalan steward status`.
- `steward_failing`: the last pass finished with an error. The alert names the first one. Run `dalan steward status` for the full list.

## Remove the service

```sh
dalan service uninstall
```

Confirm the exact Gozar route handle when prompted. The command removes the service and its update timer or agent after Gozar confirms route cleanup. It never deletes data: the private home, keys and state move to `<home>.removed-<date>`, and the command prints that path. Delete that directory yourself when you want the data gone. A modified service definition may need inspection instead of automatic removal. The full list of things an uninstall must remove (homes, trial home, client entries) is in [operations](operations.md#remove-an-installation).

## Legacy

Installations made by `scripts/worker-bridge-setup.mjs` in earlier releases keep working; that script is kept for compatibility only. See [operations](operations.md#restart-a-service-and-check-its-state) and the [upgrade guide](dalan-upgrade.md) to manage or replace one.
