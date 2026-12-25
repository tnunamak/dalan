# What runs where

Dalan needs Node.js 24 or later. This page shows what works on each operating system, so you can check before you install. Each "No" or "Linux only" below comes from the code or from another page of these docs; the linked pages give the detail.

| | Linux | macOS | Windows (inside WSL) |
|---|---|---|---|
| Install and the local trial (`dalan try`) | Yes | Yes | Yes. Run every command inside the WSL distribution, not in PowerShell. |
| The agent of a trial is [kept in its job's folder](worker-run.md#in-a-trial-the-agent-is-kept-in-its-jobs-folder) | Yes, with bubblewrap at `/usr/bin/bwrap`. Ubuntu 24.04 and newer may also need one AppArmor rule for it. Otherwise Dalan asks first. | Yes. macOS brings along what it needs. A program that the agent started can go on after the job, still shut in. | As for Linux. Not tested separately. |
| Background service (`dalan service install`) | Yes. Uses the systemd user manager. | Yes. Uses a per-user LaunchAgent that starts when you log in. | Only if systemd and its user manager run in that distribution. The bridge stops when the distribution stops. |
| Host checks (a worker runs a test command on your computer) | Yes, if the host has the four things listed below. | No. Dalan reports no host executor on macOS. | Not tested separately. WSL counts as Linux, so it needs the same four things. |
| Host tools (a worker calls one command you attach to a job) | Yes. Each run is its own `systemd-run --user` unit. | No. The feature needs systemd user services. | Only where systemd user services run, as for Linux. Not tested separately. |
| Upgrade with your data kept (`dalan service update`) | Yes | Yes | As for the service. |
| Public address for hosted workers | Yes | Yes | Yes. Gozar supports Linux, and WSL is a Linux environment. |

Windows outside WSL is not supported. Dalan does not run natively on Windows, and its public-address library refuses every route there.

## What host checks need on Linux

Host checks are optional. A first job, a text job and a repository patch job all work without them. To run them, the Linux computer needs:

- `bubblewrap` at `/usr/bin/bwrap`
- a running systemd user manager
- cgroup v2 (a unified cgroup hierarchy), where the service can set its limits
- Python 3.12 or newer as `/usr/bin/python3`

Run `dalan doctor` to see whether this host is ready. See [Operations](operations.md) for the check limits and [usage](usage.md) for how to ask for a check.

## macOS limits

- The service starts when you log in. It does not run while you are logged out.
- A job with `execution: none` works, and so does a repository patch job. A host check or a host tool does not, because there is no macOS executor.
- With your own reverse proxy, the target must be `127.0.0.1:PORT`; macOS refuses other targets. See [service setup](service-setup.md#an-existing-reverse-proxy).

## WSL limits

- The bridge, its connection and every job stop when the WSL distribution stops.
- Without a systemd user manager inside the distribution, `dalan service install` cannot run. Use the foreground trial. See [service setup](service-setup.md#owner-setup).
- A Windows app such as Claude Desktop reaches Dalan through `wsl.exe`. See [Windows clients](clients/README.md#windows-a-windows-app-with-dalan-inside-wsl).

## Requester clients and workers

- Any agent that can run a shell command can send jobs with the `dalan` command. Agents with MCP support can also use Dalan's local tools. Each client's setup and limits are in [Requester clients](clients/README.md).
- A worker is the hosted agent (or a local agent) that does the job. Workers connect over MCP from ChatGPT, Claude, Gemini and others. See [Workers](workers/README.md).
