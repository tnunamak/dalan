# Troubleshooting: a job nobody picks up, a refused job, a worker that stops

Use this page when a job is not moving and you need to find out why.

## A job nobody picks up

Queuing a job does not start the worker. A hosted agent acts only when messaged; a pull worker acts only when something wakes a run. See [docs/pull-workers.md](../pull-workers.md) for how workers are woken.

Check the bridge and the queue:

```sh
dalan status --explain
dalan status --json
dalan status --request REQUEST_ID --json
```

`status --explain` describes the bridge state; `--json` shows queue counts, per-worker state (`dispatch`, `free_lanes`, subscriptions) and dispatch state: `dispatch_gap` (free lanes and queued work — the worker should claim), `supply_gap` (nothing queued), `full`, `paused` or `unknown`. Then check the surroundings:

```sh
dalan connect list          # is the worker connected at all?
dalan worker list WORKER    # does the worker have the repositories the job needs?
dalan breaks --json         # is a usage break holding re-wakes?
```

A paused bridge holds dispatch until `dalan resume`. If the job must move now, cancel it and resubmit: `dalan cancel REQUEST_ID --reason "stuck"`.

## A refused job

A refused `submit` comes back as a typed verdict instead of a queued job: `clarify` or `reject` with reasons (exit 3, 2 or 4; local validation failures exit 1). Nothing is stored, so a corrected retry under the same request ID goes through. The refusal usually names the fix, for example `fix: add these to scope_paths: ...`.

Summarize refusals and preview before submitting:

```sh
dalan rejections --json                 # refused submits by reason class, default last 24 h
dalan forecast --worker WORKER --file job.json --json   # admission verdict without queueing
```

With MCP, `dalan_submit` returns the verdict as an error result with its reasons, and `dalan_forecast` previews the same checks. The full refusal table is in [docs/usage.md](../usage.md#refused-submits).

## A worker that stops

`dalan wait` exit 5 means the worker is on a usage break: the request stays queued, and the notice is repeated when the worker returns. `dalan breaks --json` lists the break ledger; an owner-confirmed break is `dalan break --reason "..."`, cleared with `dalan break --clear` (usually not needed: the worker's next tool call ends it).

For a claim that looks stuck:

```sh
dalan claims --json         # active claims with epoch and lease deadline
dalan get REQUEST_ID --json # the job's state, claim and progress history
```

A lease that expires requeues the job by itself. To release a claim on purpose and queue the job again:

```sh
dalan abandon REQUEST_ID --reason "worker stuck"
```

`abandon` releases the claim; the old `claim_id` stops working, but it does not prove the worker's session stopped. `dalan cancel` withdraws the job itself; a result arriving after a cancel is kept as audit evidence, not accepted.

If the host itself looks wrong:

```sh
dalan doctor --json
```

`doctor` reports whether this host can run jobs, including the executor state. After any fix, check the job again with `dalan status --request REQUEST_ID --json` before resubmitting anything.

## What you see

Each command prints typed state, not a stack trace: `status` and `get` show queue, claim and job state; `rejections` counts refusals by reason; `abandon` and `cancel` print a scope block saying exactly what changed (`controlled`) and what they did not touch (`not_controlled`).