# Let a worker call a tool on your own computer

Use this when the worker needs one specific ability on the bridge computer — running a pinned script, for example — that its own environment does not have. This is an advanced feature; a first job does not need it.

## 1. Write and register the tool

A tool is a JSON file. The `handler.kind` `command` declares an `argv` the bridge runs on your computer; arguments fill `{"param": name}` slots, so a parameter can never add an argument or go through a shell. Save this as `report-disk.json` (the shape follows [docs/design/owner-lent-execution.md](../design/owner-lent-execution.md) section 6):

```json
{
  "name": "report_disk",
  "description": "Report free disk space on the bridge computer.",
  "class": "write",
  "inputSchema": {
    "type": "object",
    "properties": { "path": { "type": "string", "maxLength": 200 } },
    "required": ["path"],
    "additionalProperties": false
  },
  "handler": {
    "kind": "command",
    "argv": ["df", "-k", {"param": "path"}],
    "wall_ms": 120000,
    "requireIdempotencyKey": true
  }
}
```

Attach the tool to the job at submit time. `--tool` requires a named worker and owner authority; repeat `--tool` for more tools:

```sh
dalan submit --worker WORKER --consumer owner-digest --tool report-disk.json --execution worker --brief "Check free disk space on the bridge computer and report it." --file job.json --json
```

The submission validates the tool exactly as `dalan tool add` would and stores it scoped to this assignment.

## 2. The worker calls it

The worker finds the tool with `list_tools` and calls it with `call_tool_write`, passing `tool`, `arguments`, the `schema_hash` from `list_tools` and an `idempotency_key` new for each call. Each call starts a run on your computer: a durable record plus its own `dalan-run-ID` systemd user unit, which survives a bridge restart and ends by itself at its wall limit. The worker follows the run with `run_follow` (output by byte offset, waits of at most 12 s), reads the `out/` directory with `run_files`, and can stop it with `run_cancel`. The finished job's result lists the runs under `runs`.

## 3. See the call yourself

These are your own commands over the same runs:

```sh
dalan run list                 # recent runs, newest first
dalan run get RUN_ID           # the run record and, once it ended, its manifest
dalan run tail RUN_ID          # redacted output from a byte offset, or --lines N
dalan run files RUN_ID         # files a run wrote under out/
dalan run cancel RUN_ID        # stop a run (SIGTERM, then SIGKILL after 10 seconds)
dalan run purge                # delete logs and files of finished runs (manifests stay)
```

## Let any agent attach it by name

`--tool FILE` needs your owner key. To let another agent (or an MCP client with no shell) use the same tool, save it once on this computer: `dalan tool save --file FILE`. List what is saved with `dalan tool saved`. Then submit with `dalan submit --worker NAME --use-tool TOOL_NAME ...`, or call `dalan_tools` and `dalan_submit` with `worker` and `tools: ["TOOL_NAME"]`. Remove it with `dalan tool unsave TOOL_NAME`; that also withdraws the copy already attached to jobs. Add `saved_limits` (workers, repos, expires_at) to the file to narrow who may attach it; see [Saved tools](../features/host-tools.md#saved-tools-attach-from-any-agent). Other requesters who send an inline definition still get `attach_requires_owner`.

## Standing tools instead of per-job attachments

To register a tool in the owner-side registry rather than attaching it to one job, use `dalan tool add --file FILE`, then `dalan tool grant NAME WORKER` and `dalan tool list`; withdraw with `dalan tool revoke` and `dalan tool remove`. A worker sees and calls only granted tools, through `list_tools` and `call_tool_read` / `call_tool_write`. The registry guide, including the `t3_post` handler example, is in [docs/worker-clients.md](../worker-clients.md#operator-registered-tools).

## What you see

At submit, a typed refusal if the tool file is invalid, naming the problem. While the job runs, `dalan run list` shows each call as a run with its state; `dalan run tail` shows its redacted output. The job's result carries a `runs` entry with the run ID, exit and output files.