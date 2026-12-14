# Troubleshooting: a job nobody picks up, a refused job, a worker that stops

Use this page when a job is not moving and you need to find out why.

## A job nobody picks up

Read the exact job first. Replace `REQUEST_ID` with the ID from submit, and use the same bridge home:

```sh
dalan status --request REQUEST_ID --json
```

Queuing a job does not start a worker. A wake accepted by its delivery route is not a claim. A claim records that the worker took the job; it does not prove the worker made its first substantive call. If a start observation is absent or unavailable, treat the start as unknown.

Read the status before deciding what to do:

- **Ready and unclaimed:** The bridge sees eligible work waiting. Check how that worker receives work in the [pull worker guide](../pull-workers.md). An accepted wake is not evidence that the worker took this job.
- **Claimed:** Check the exact job for a first-work observation and progress. Use `dalan get REQUEST_ID --json` for the claim and job history. Do not assume a running worker from the claim alone.
- **Paused:** Dispatch is held and queued jobs stay queued. Leave the original job in place. Only the operator should decide whether and when to resume dispatch.
- **Unknown:** The status has not established readiness or pickup. The exact job and the read-only checks below can help; do not interpret missing evidence as either a confirmed start or a reason to requeue.

Use these read-only checks for context:

```sh
dalan status --explain
dalan status --json
dalan connect list          # what connections does the bridge know about?
dalan worker list WORKER    # what is this worker allowed to use?
dalan breaks --json         # is a usage break holding re-wakes?
```

Dispatch summaries can be `dispatch_gap`, `supply_gap`, `full`, `paused`, or `unknown`. They describe the bridge, not whether this particular worker has started the exact job. Do not cancel or resubmit simply because progress is missing.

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