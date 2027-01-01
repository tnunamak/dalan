# Troubleshooting: a job nobody picks up, a refused job, a worker that stops

Use this page when a job is not moving and you need to find out why.

## A job nobody picks up

Look in the worker's chat first. In ChatGPT, type `@` and choose **Dalan**. In Muse, open the chat with the connector. Ask "Take the next Dalan job." Check for a request to allow an action, a refusal or a pause in your account's allowance. A [scheduled check](../workers/muse.md#let-muse-check-by-itself) can run late.

After sleep or a pause, use `dalan get REQUEST_ID` to check the same job. A queued job is still waiting. A claimed job already has a worker. Keep the same ID instead of sending it again. [How workers start](../pull-workers.md).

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
dalan breaks --worker WORKER --json   # is a usage break holding re-wakes?
```

A paused bridge holds dispatch until the pause ends, which `dalan status` shows, or until `dalan resume`. Sending it again does not get past a pause; if it must move now, run `dalan resume`.

## A refused job

A refused `submit` comes back as a typed verdict instead of a queued job: `clarify` (exit 3), `reject` (exit 2) or a refused `defer` (exit 4), with reasons; local validation failures exit 1. Nothing is stored, so a corrected retry under the same request ID goes through. The refusal usually names the fix, for example `add FILE to scope_paths`. During a pause or a usage break the job is stored and waits; a long queue does that only if a limit was set (`--defer-if-queued N` or a limit set on the bridge), and it is refused only if you also add `--refuse-defer`.

Summarize refusals and preview before submitting:

```sh
dalan rejections --json                 # refused submits by reason class, default last 24 h
dalan forecast --worker WORKER --file job.json --json   # admission verdict without queueing
```

With MCP, `dalan_submit` returns the verdict as an error result with its reasons, and `dalan_forecast` previews the same checks. The full refusal table is in [docs/usage.md](../usage.md#refused-submits). `dalan_forecast` is not in [the short list](../local-agent-mcp.md#the-short-list): there the agent reaches it through `dalan_more`, or you set `DALAN_TOOLS=full` in the environment of `dalan mcp`.

## A worker that stops

`dalan wait` exit 5 means the worker is on a usage break: the request stays as it was, queued or claimed; run `dalan wait` again later. `dalan breaks --worker WORKER --json` lists the break ledger; an owner-confirmed break is `dalan break --worker WORKER --reason "..."`, cleared with `dalan break --worker WORKER --clear` (with only one worker you can leave `--worker` out; clearing is usually not needed: the worker's next tool call ends it).

For a claim that looks stuck:

```sh
dalan claims --json         # active claims with epoch and lease deadline
dalan get REQUEST_ID --json # the job's state, claim and progress history
```

A lease that expires requeues the job by itself, unless the run may still be working; then the job is held the same way as an abandon below. To release a claim on purpose:

```sh
dalan abandon REQUEST_ID --reason "worker stuck"
```

`abandon` ends the claim's grant: the old `claim_id` stops working, but that does not prove the worker's session stopped. The job goes back to the queue at once only when Dalan can rule out that the old run still acts (the reply shows `status: queued`). Otherwise the reply shows `lane: held`: the job and lane stay held until the host proves the run stopped or you retire the held run (`dalan retire`, off by default; retiring ends the job, and abandoning again never retires it — `generation_required`: use `dalan retire decide REVIEW_ID --generation N`). The abandoned run cannot release the job itself. The reply's `note` names the route that works on your bridge, and the owner gets a held-job notice. `dalan cancel` withdraws the job itself; a result arriving after a cancel is kept as audit evidence, not accepted.

If the host itself looks wrong:

```sh
dalan doctor --json
```

`doctor` reports whether this host can run jobs, including the executor state. After any fix, check the job again with `dalan status --request REQUEST_ID --json` before resubmitting anything.

## What you see

Each command prints typed state, not a stack trace: `status` and `get` show queue, claim and job state; `rejections` counts refusals by reason; `abandon` and `cancel` print a scope block saying exactly what changed (`controlled`) and what they did not touch (`not_controlled`).