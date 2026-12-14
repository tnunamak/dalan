# Host tool calls: let a worker run a command on your computer

A hosted worker cannot reach your computer's test machines, private services or long test suites. With a host tool, you give it one command that runs on your computer. The worker starts the command, follows its output for as long as it runs, and reads the files it writes. It cannot change the command; it can only fill in the parameters you allow.

You attach the tool to the job you submit. Submitting the job is the grant: only the worker that claims that job can call the tool, and only while it holds the claim. The runs it started stay readable after the job ends.

Requirements:

- Linux with systemd user services. Each run is its own `systemd-run --user` unit, so it survives a bridge restart and stops at its time limit.
- The job must name its worker (`--worker NAME`), and you must submit it from the bridge computer (your owner key). Other requesters get `attach_requires_owner`.

## Example: run a script with one parameter

Save this as `preview-tool.json`. Replace the path with a command that exists on your computer.

```json
{
  "name": "build_preview",
  "description": "Build a preview of one branch and write the build log to the output directory.",
  "class": "write",
  "inputSchema": {
    "type": "object",
    "properties": { "branch": { "type": "string", "pattern": "^[A-Za-z0-9._/-]{1,100}$" } },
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
dalan submit --worker assistant --tool preview-tool.json --brief "Build a preview of branch feature/login with build_preview and report whether it succeeded, quoting the last 20 log lines."
```

Repeat `--tool` to attach more than one tool.

## What the worker does

1. `list_tools` shows `build_preview` with its schema and `schema_hash`.
2. `call_tool_write` with `{ "tool": "build_preview", "arguments": { "branch": "feature/login" }, "schema_hash": "...", "idempotency_key": "..." }` starts a run and returns a `run_id` in under 2 seconds.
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

## Standing tools

`dalan tool add --file PATH` and `dalan tool grant NAME WORKER` register a tool that stays until you remove it. Today the standing registry accepts only the `t3_post` handler, which posts to a T3 Code thread; see [operator-registered tools](../worker-clients.md). Command tools are per job.

More detail: [operations](../operations.md) and the [design](../design/owner-lent-execution.md).
