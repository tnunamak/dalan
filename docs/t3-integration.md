# T3 and orchestration integration

This page is for installations where an orchestrator, such as the T3 Code desktop app or an automated producer, submits jobs and receives results. Ordinary jobs from a shell or a coding agent do not need it; see the [requester reference](usage.md).

The T3 tools themselves (thread create, send, wait and set) are described in [T3 tools](t3-reverse-control.md).

<a id="use-dalan-from-t3-code"></a>

## Use Dalan from T3 Code

T3 Code can delegate a task to your worker as if the worker were a model. The package installs `dalan-acp-agent`, an ACP (Agent Client Protocol) agent. In T3 Code, add a custom ACP agent that runs this command with the environment below; T3 starts one process per thread, and the adapter sends each new prompt in the thread to Dalan as a job (a prompt that repeats an earlier one reuses that job); the worker's report comes back as the reply and ends with the `dalan decide` line.

```text
command: dalan-acp-agent
DOT_ACP_WORKER=chatgpt              # the worker name; unset uses the bridge's default worker
DOT_ACP_MODEL=chatgpt               # the model id T3 shows
DOT_ACP_LABEL="ChatGPT worker"      # the label T3 shows
DOT_ACP_SOCKET=/path/to/admin.sock  # the bridge's admin socket; the default is the default Dalan home, not DALAN_HOME
```

Add one entry for each worker, so a ChatGPT worker and Muse (muse.ai), a hosted cloud agent, each appear as a model. These adapter settings keep the `DOT_ACP_*` names. Builds also need `DALAN_ACP_BUILD_OWNERS`: see [Builds through the T3 worker provider](#builds-through-the-t3-worker-provider).

If the adapter exits before returning the result, the owner can find unread native work in `dalan inbox --all` from the requester host. Use the same bridge home and private adapter configuration. When the adapter's private state lives outside that bridge home, set `DOT_ACP_STATE_DIR` and `DOT_ACP_SECRET_FILE` to the matching local paths on the owner CLI. `dalan inbox --producer ID` accepts the saved ACP session ID or the original host task ID when the host supplies it. The inbox and the native result count in `dalan status` are passive reads. The count describes results available to this CLI. It does not confirm whether T3 accepted a completion before the adapter stopped.

A separate, opt-in feature lets a worker list, read and write T3 threads. It gives the worker write and control access to your T3 threads, so read [T3 tools](t3-reverse-control.md) before you enable it.

<a id="t3-task-thread-delivery"></a>

## T3 task-thread delivery

Quiet delivery (`none`) is the default. Only for an explicit visible task-thread notice, obtain the exact owner thread ID from `t3_thread_configuration` (current thread). A delegated child returning to its parent may use `orchestrator_capabilities.parentThreadId`. Verify the chosen ID and its environment with `t3code --json threads inspect --thread ID`. T3 delivery requires a CLI that supports `threads inspect`; metadata lookup fails closed if that command fails, without falling back to a transcript read, and quiet delivery needs no T3 CLI. Do not guess the ID from cwd or a recent thread. Protected top-level threads retain notices quietly.

After verifying the destination, submit with `dalan submit --worker NAME --execution none --deliver t3:THREAD_ID --file job.json --json`. Replace `NAME`, `THREAD_ID` and `job.json` with your worker, verified destination and assignment file. For an ordinary quiet job, keep `--deliver none` only with a reader who can take the result in: add `--wait` to the submit when this session is the consumer (a `dalan wait ID` run afterwards does not count: the check runs at submit), or name `--consumer owner-digest` and read the result with `dalan get` / `dalan wait`. A session consumer with `--deliver none` and no wait is refused (`consumer_unreachable`) from the release that turns the check on. A `t3:THREAD` consumer is admitted only while a T3 route is qualified in the route records; `--thread` and `--deliver t3:THREAD` are unchanged.

<a id="carry-on-in-t3"></a>

## An agent in T3 carries on when its results are ready

An agent hands a job to Dalan and its turn ends. Without this setting the result waits until you write in the thread. With it, Dalan writes one short message in the thread, and the agent reads the result and goes on.

```sh
dalan wake policy --zone America/Chicago --quiet 22:00-07:00   # once; --quiet is optional
dalan wake threads on --questions                              # leave out --questions for results only; --helpers: see below
dalan wake threads status
```

- **It is off until you turn it on, and an update leaves it as it was.** Each started turn uses the plan of the account that the thread runs on. Messages name only what became ready after you turned it on. When you turn it off and on again, what became ready before the second time stays in the inbox only.
- **When.** A result that nobody read for 2 minutes. One message names everything that is ready for the thread, up to 20 jobs; the next one about results comes at least 10 minutes later. A question does not wait for that, and its message also names the results that are ready then.
- **Limits.** Dalan sends at most 20 messages that can start a turn per thread, and 100 in all, in 24 hours. The last 5 and 20 of them are for questions. Each starts at most one turn in the thread that gets it. A message to a helper counts for the helper and for the total, not for the thread above it, which T3 can therefore start more often. Dalan counts it when it sends it, so when T3 lets the message wait behind a running turn, its turn starts later than it was counted. A message that joined a running turn stops counting 10 minutes after that turn ended: until then T3 can still start a turn for it. That is also why a running thread gets no message when the limit is reached.
- **Your own limits.** `dalan wake threads limit --per-thread N --total N` sets the number for one thread and for all, each from 1 to 1000. The part for questions stays 5 and 20, but is never more than a quarter of your limit. An update keeps your numbers.
- **Helper threads.** An agent in T3 can start a helper in its own thread, and the helper can send jobs too. A helper that still exists gets the message itself. **When its turn ends, T3 starts the thread that started the helper.** T3 does that by itself, also when you excluded that thread with `never` or left it out of `only`. Without `--helpers` Dalan does not look at that; `dalan wake threads status` then names each thread that you excluded, or left out of `only`, and that T3 can start through a helper. Turn on `--helpers` (`dalan wake threads on --questions --helpers`) to change two things:
  - A helper gets a message only when every thread that T3 starts because of it may be started: not excluded by thread, account or model, on the `only` list or below a thread that is, and not stopped or settled. An excluded thread also excludes its helpers, and theirs.
  - When a helper is archived or settled, the nearest thread above it that still exists is told in its place, once, under the same rules. That message counts in that thread's limit. A stopped helper is not replaced. A job that has a delivery route of its own is not told to another thread.
  - What Dalan cannot see is a no for now, and it asks again later: more than 5 threads above a helper, a thread that T3 does not find (a deleted one too), or a helper that a linked machine started. The result stays in the inbox, and `status` shows the reason.
- **Never start these.** `dalan wake threads never add account:ID` excludes every thread on one T3 account (its provider instance ID in T3), `never add thread:ID` excludes one thread, and `never add model:NAME` excludes every thread whose model begins with that name. Their results wait in the inbox. `never remove` ends it. The names are compared exactly. The command tells you when T3 lists no such thread or account (archived threads are not in its list), because an entry with a typing mistake excludes nothing. `main_thread_ids` does not apply to `wake threads`; use `never`.
- **Start with a few.** While `dalan wake threads only add thread:ID` names a thread, no other thread gets a message. When you remove the last entry with `only remove`, every thread that is not excluded gets messages again.
- **Only the threads that your agents started.** `dalan wake threads only add created-by:agent` stands for every thread in T3 that an agent started as one of its own, also those it starts later. The threads that you started yourself get no message, except one that you add with `only add thread:ID`. Helper threads are left out too, because T3 starts the thread above a helper when its turn ends, and that can be yours; with `--helpers`, a helper below such a thread gets messages. `never` still excludes any of them.
- **Stopped threads.** Dalan checks immediately before it sends, and a stopped, archived or settled thread gets nothing. A stopped thread opens again when you write to it. While a thread shows you a card for a secret, it gets nothing until you answer: a message would close the card. A stop, or a move to an excluded account or model, in that last moment can still give one turn.
- **Nothing is lost.** Each result stays in the inbox, also when a message could not be sent. When Dalan cannot find out whether a message arrived, it does not name those jobs again; `status` counts such messages as `unknown`. Results older than 3 days get no message.
- **Which jobs.** Jobs sent with `dalan submit` or Dalan's agent tools from a program that T3 runs. Not jobs for `owner-digest` or `steward`, and not jobs sent with `--deliver none`.
- **After you move a thread to another account** the agent there can read the results of the earlier one.

`dalan wake threads status` shows how many messages count towards the limit (`started`), the threads that wait and why (`refused`: T3 did not take a message, for example while it compacts the thread, and Dalan tries again about 10 minutes later), and every started thread that has not read all of its message after 10 minutes.

<a id="main-thread-guard"></a>

## Main-thread guard

`~/.config/dalan/limits.json` accepts `main_thread_ids`, an array of non-empty strings (default `[]`), next to `max_claimed_outer_assignments`. Example: `{"max_claimed_outer_assignments": 6, "main_thread_ids": ["00000000-0000-4000-8000-000000000001"]}`. Every key in the file is optional and has a default. It accepts the bounded ASCII forms T3 emits, including UUID, `mcp:UUID`, delegated-task, and provider-native IDs (8–1024 characters; letters, digits, `.`, `_`, `:`, `%`, and `-`). The service validates the file at start and rereads `main_thread_ids` on every T3 submit, so edits apply without a restart. The admin `/submit` endpoint rejects a thread in that list unless `allow_main:true` is authenticated with the operator key; the CLI reads that key for `--allow-main`. This applies to retries too. Delivery checks the protected list again and suppresses results and blockers even for previously submitted assignments or operator-admitted bindings. Stored legacy mute facts also quiet an individual binding; no current command or admin mutation route creates watch or mute facts. Results and questions remain available through `wait`/`get`; retained legacy watch rows remain visible through `get` and do not wake `wait` when suppressed.

<a id="objective-identity"></a>

## Objective identity

`dalan submit` takes optional `--objective-key KEY --revision REV --task-kind KIND` (each at most 512 bytes) and `--source drainer|fix-loop|agent|unknown` (default `agent`; `drainer` and `fix-loop` must be proven by the request id, see [Consumers are assigned by code](#consumers-are-assigned-by-code)). They are stored beside the assignment, not in it, and recorded in the local receipt; a retry that omits a flag reuses the receipt's value, and a retry that changes one is a conflict. Metrics use them to count rework (same objective, new revision) and duplicates (same objective and revision, new request). `dalan backfill-objectives --dry-run --json` (operator key) shows how many older rows the receipts, manifests and legacy fix ledger can prove; without `--dry-run` it fills them. See [operations](operations.md#objective-identity).

To send a corrected version of earlier work, add `--revises REQUEST_ID` and a new `--revision` (the same value as the earlier job is refused). `dalan submit` reads the earlier job's owner capability from its local receipt, so run it where the earlier job was submitted. It does not cancel the earlier job. A queued or running earlier job gets an owner note that it is superseded. When it finishes, `dalan get` shows `revised_by`, and `dalan decide`/`accept`/`apply` refuse it with `stale_revision`; the report stays readable as evidence, and `dalan decide ID not_useful` still works. A job that finished before the correction arrived is unchanged, and the correction is queued as new work. A job that ended with no patch (cancelled, or finished without one) gets one replacement in total, counting the whole chain: a second correction is refused with `replacement_limit`, and a correction sent while the earlier job's effects are unsettled (an uncertain result delivery or a check sandbox not proven stopped) is refused with `replacement_prior_effects_unknown` until that is reconciled. `--revises` cannot be combined with `--eligible` or `--policy`.

## Scoped reviews through the T3 worker provider

Start a scoped review with `[dalan-read] OWNER/REPO@FULL_SHA path/to/file another/file` after any decision, priority or requirements lines. Put the review question below it. Dalan reads from the authorized repository revision and reports the accepted paths on admission and recovery. To change the revision or path list, start a new task.

## Builds through the T3 worker provider

Builds never publish a branch for you. A refusal tells you whether to commit tracked edits or, if you are authorized to publish the revision, gives the exact ref to push before delegating again. The worker cannot open a file just because the brief names a path on your computer; paste only the text you are authorized to share.

Start a build brief with `[dot-build]`, after the optional route decision token. The adapter pins the requester's clean, pushed GitHub commit and shares the whole authorized repository. Older briefs can keep file or directory hints on the marker. The worker can edit existing files and add new ones anywhere in the shared repository. The bridge withholds known secret files, symlinks and files matching the operator's `deny_path_terms`. An operator can set `deny_path_terms_by_repo` to replace the name terms for a single `owner/repo`, matched without regard to case. An empty list removes only this additional name filter for that repository; known secret files and the operator's sensitive-path policy are still enforced. Keep secrets out of the brief.

The repository owner allowlist and exclusions still apply. The operator configures `DALAN_ACP_BUILD_OWNERS` and the producer file selected by `DALAN_ACP_REPO_CONFIG`, with legacy variable support. `DALAN_ACP_BUILD_EXECUTION=host` requests the bridge's existing approved host checks. Otherwise the worker uses its configured execution mode. Publishing a draft requires the existing publication permission. Optional: `DALAN_ACP_PROSE_CHECK_OWNERS` lists the owners whose added prose is checked by an external prose linter. `DALAN_ACP_PROSE_CHECK` names its executable, which the adapter runs as `COMMAND check --stdin --kind doc --json` with the added lines on stdin; when the owner list is unset or empty, no prose check runs; an enabled check without an executable reports an error; a malformed non-empty list returns an error. The result includes the base, check results, patch preview, fetch command and verdict commands. `dalan get`, `artifact`, `accept` and `reject` work on adapter rows: with no CLI receipt, the CLI derives the owner token from `~/.config/dalan/acp-secret`.

## Consumers are assigned by code

Who a result is for comes from the code path that produced the request, never from what the submitter writes. A submit request, its `meta` or its assignment that sets `value_tier` or `tier`, or names a system consumer (`consumer` as `fix_pipeline`, `ledger` or `reserve`, or one that is not a string or `{type}`), is refused (`assignment declares tier; the bridge assigns the consumer and tier from the code path...`). A drainer manifest, or a submit whose source is `drainer` or `fix-loop`, may not declare `severity` either; an agent's `severity` hint passes, since agent work is already the first tier. Naming a requester (`consumer: {type: 'thread', id}`) is not refused, and nothing reads it yet. `--source drainer` and `--source fix-loop` must be proven by the request id of their own code (`drainerRequestId`, `fixLoopRequestId`); a forged claim is refused. Drainer work is always background priority, so no manifest can place itself ahead of agent-requested work. The consumer types are `agent` (tier 0), `fix_pipeline` (tier 1) and `reserve` (tier 5, work nobody asked for). `ledger` has no code path yet, so nothing can hold it. The rules live in `src/consumers.mjs`. The ACP adapter sets `caller_waiting: true`; its cap counts waiting callers for the same worker and priority, and waiting normal jobs precede other normal jobs, then background (`bin/dot-acp-agent.mjs#acquire`, `src/store.mjs#submitInTransaction`, `src/store.mjs#LIST_ORDER`).
