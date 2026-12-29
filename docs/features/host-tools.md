# Host tool calls: let a worker run a command on your computer

A hosted worker cannot reach your computer's test machines, private services or long test suites. With a host tool, you give it one command that runs on your computer. The worker starts the command, follows its output for as long as it runs, and reads the files it writes. It cannot change the command; it can only fill in the parameters you allow.

You attach the tool to the job you submit. Submitting the job is the grant: only the worker that claims that job can call the tool, and only while it holds the claim. The runs it started stay readable after the job ends.

Requirements:

- Linux with systemd user services. Each run is its own `systemd-run --user` unit, so it survives a bridge restart and stops at its time limit.
- The job must name its worker (`--worker NAME`). To attach a definition file with `--tool FILE`, submit from the bridge computer with your owner key; any other requester gets `attach_requires_owner`. To let other agents use a tool, save it first and attach it by name (see [Saved tools](#saved-tools-attach-from-any-agent)).

## Example: run a script with one parameter

Save this as `preview-tool.json`. Replace the path with a command that exists on your computer.

```json
{
  "name": "build_preview",
  "description": "Build a preview of one branch and write the build log to the output directory.",
  "class": "write",
  "inputSchema": {
    "type": "object",
    "properties": { "branch": { "type": "string", "pattern": "^[A-Za-z0-9._-]{1,100}$" } },
    "required": ["branch"],
    "additionalProperties": false
  },
  "handler": {
    "kind": "command",
    "environment": "default",
    "argv": ["/home/you/bin/build-preview", { "param": "branch" }, { "out": true }],
    "wall_ms": 1800000
  }
}
```

- `argv` is the exact command. `{ "param": "branch" }` is replaced by the worker's value, checked against `inputSchema`. `{ "out": true }` is replaced by the run's output directory, which is also in `$DALAN_RUN_OUT`.
- `environment` names a set of variables, secret files and limits in `lent-exec.json`, next to `checks.json` in `dalan paths --config-root`. `default` always exists: 4 hours, 8 GiB memory. Secret values are masked in everything the worker reads.
- A command tool always has `class: "write"`.

Attach it when you submit:

```sh
dalan submit --worker assistant --consumer owner-digest --tool preview-tool.json --brief "Build a preview of branch feature-login with build_preview and report whether it succeeded, quoting the last 20 log lines."
```

Repeat `--tool` to attach more than one tool.

## Limit what a command can reach

By default the command can read your home folder and use the network. To restrict both, put `"isolation": { "home": "hidden", "network": "off" }` in its environment in `lent-exec.json`. Install bubblewrap 0.8 or later on the Linux bridge and allow user namespaces for `bwrap`. If Dalan cannot verify the restrictions, the command stays stopped. Read the reason with `dalan run tail RUN_ID`.

The command can still read the Node installation, Dalan package, system programs and settings, and program folders on PATH. Keep secrets out of those folders. The command gets the variables you lend it and can write its checkouts, output and log. Network off leaves only loopback. Either restriction also hides the host's process list and blocks direct connections to the user service manager and message bus through their Unix sockets.

## What the worker does

1. `list_tools` shows `build_preview` with its schema and `schema_hash`.
2. `call_tool_write` with `{ "tool": "build_preview", "arguments": { "branch": "feature-login" }, "schema_hash": "...", "idempotency_key": "..." }` starts a run and returns a `run_id` in under 2 seconds.
3. `run_follow` (through `call_tool_read`) returns new output from a byte offset and waits up to 12 seconds for more. The worker calls it again until the run ends.
4. `run_files` lists and reads what the command wrote to its output directory. `run_cancel` stops the run.

A retry with the same idempotency key returns the same run; it never starts a second one.

## What you see

```sh
dalan run list
dalan run tail RUN_ID --lines 50
dalan run files RUN_ID
dalan run cancel RUN_ID
```

The job's result lists every run it started under `runs`. Limits: 3 active runs per worker, 6 per bridge.

## Read-only evidence instead of a command

To hand a worker exported files without running anything, attach a `snapshot_read` tool: `class: "read"`, no `inputSchema`, and `handler: { "kind": "snapshot_read", "archive": ..., "files": [...] }`, up to 24 files and 128 KiB. Redact the files first. The shape is in [lent execution, read-only archive snapshots](../design/owner-lent-execution.md#read-only-archive-snapshots).

## Saved tools: attach from any agent

Save a tool once on the bridge computer, then any agent that can submit a job (CLI or MCP, including one with no shell) attaches it by name. Saving is your grant, so the requester needs no owner key.

```
dalan tool save --file print_receipt.json   # same checks as --tool FILE; refused with the same message if invalid
dalan tool saved                            # list names, classes and descriptions (add --json)
dalan submit --worker my-worker --consumer owner-digest --use-tool print_receipt --brief "..."   # repeat --use-tool for more
dalan tool unsave print_receipt             # delete it
```

From MCP, call `dalan_tools` to see the saved names, then `dalan_submit` with `worker` and `tools: ["print_receipt"]`.

The definition is stored at `<config root>/dalan/tools/NAME.json` (`dalan paths --config-root`) in an owner-only directory, mode 0600. The bridge refuses a file that is a symlink, belongs to another user or is readable by others: `saved_tool_unavailable: NAME`, fix: save it with `dalan tool save --file PATH` on the bridge computer. An unknown name is `saved_tool_unknown: NAME; saved tools: a, b`. ### What a saved tool allows

Saving is not a standing grant to everyone. Attaching creates the same per-job grant an owner-key `--tool FILE` attach creates today: the tool is registered for that one job, granted only to the worker the job names, scoped to that job's claim, and ends at the job's end or after 30 days. It never changes another worker's grants, and the worker's repository allow-list still applies to the job. A worker calls it only through the registry, which checks the grant on every call, so knowing the name is not enough. The worker chooses the call arguments, exactly as for an inline tool, and the tool's own schema and `class` bound them; a write tool still needs its schema hash pin and an idempotency key.

To narrow a saved tool, add `saved_limits` to the definition file before `dalan tool save`:

```
"saved_limits": { "workers": ["my-worker"], "repos": ["OWNER/REPO"], "expires_at": "2027-01-31T00:00:00Z" }
```

`workers` and `repos` are checked at submit (`saved_tool_not_permitted: NAME ...`); `repos` refuses a job with no repository input. `expires_at` also ends the job's grant at that time, so calls stop then. Leave a limit out and it adds nothing beyond the per-job grant above. A cap on the number of calls is not available; the existing per-minute call limit and the run time limits apply.

Revocation is immediate. `dalan tool unsave NAME`, or saving a new definition over the same name, removes the copy already attached to queued, held or running jobs, so their next call is refused with `tool_unavailable`. A run already started continues to its own time limit; stop it with `dalan run cancel RUN_ID`. Jobs submitted afterwards get the new definition. Every save, unsave and attach is written to the bridge's request log, and every grant and call is in the registry audit log.

Apart from that, after attach nothing changes: the tool is scoped to that job's claim, runs go through the same calls, and the same limits apply. Inline definitions (`--tool FILE`) stay owner-key-only.

## Standing tools

`dalan tool add --file PATH` and `dalan tool grant NAME WORKER` register a tool that stays until you remove it. Today the standing registry accepts only the `t3_post` handler, which posts to a T3 Code thread; see [operator-registered tools](../worker-clients.md). Command tools are attached per job, inline or by saved name (above).

More detail: [operations](../operations.md) and the [design](../design/owner-lent-execution.md).
