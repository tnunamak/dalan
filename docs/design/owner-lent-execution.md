# Amendment: lent execution, so a remote worker can run what a local subagent could run

Status: build plan jobs 1 to 5 built in 0.9.71 (jobs 6 and 7 are owner-run proofs); proposal of 2026-12-12; scope decided by the owner the same day: **build requester-attached tools first** (section 2). Owner-standing tools, the trust setting and `run_exec` are designed here so they add on the same mechanism without rework, but they are a later phase and are not in the build plan. Nothing in it is built. Baseline: Dalan `599c2d0d`, live bridge 0.9.70. It amends [v3](target-architecture-v3.md) (action surface, D2) and builds on the registry in `src/tool-registry.mjs` and the host-check path in `src/host-execution-policy.mjs`. It does not change [delegated-builds-amendment.md](delegated-builds-amendment.md); E2 (execution resolved at admission) is used here, not redefined.

## 0. What the owner can do after this

A calling agent can attach a tool to the job it submits: a command with typed parameters, such as "start the live conformance run at these commits". The worker that claims the job calls it over the bridge, follows the run for as long as it takes, and reads the result files itself. The bridge asks the owner for nothing at run time, because submitting the job with the tool is the grant (the worker's own client may still apply its own policy to a tool call). Later phases (section 2) add tools the owner registers once, a one-word trust setting for Dot and Muse, and a run-anything tool; they use the same run and the same tool shape.

## 1. The problem, in the owner's words and in measured form

Tim, 2026-12-12: "Doesn't make sense to me that they would be blocked from fully contributing." "can jobs not include tools that the worker can call over the bridge?" "for this case I want to not approve anything like I said they are trusted." "careful of scope creep make it work super well and complete before you worry about security." Earlier: Dot and Muse are "pretty much as trusted as my local agents" (12-05); push rights "should be a configuration option for the client" (12-10).

Facts that block a worker today (full list: the problem file `problem-worker-power-1212.md`, items 1, 2, 2b, 5, 7):

- About nine PDP conformance rules close only on a run against a deployed product on test VMs that only this computer reaches (`ssh -F ~/.local/state/pdpp-conformance/offload/ssh_config pco1`). Some runs take an hour. A worker has no way to start one, follow it, or read its result.
- Host checks are an owner allowlist of fixed commands, in a sandbox with no network, under ceilings that are constants in code: `HOST_BUDGET_CEILINGS` in `src/host-budget.mjs` is 120 s CPU, 180 s wall and 4 GiB memory. A check that declares more is refused as `owner_check_invalid` (problem 2b). The whole conformance suite is not allowlisted. A worker cannot choose or define a check.
- The registry (`list_tools`, `call_tool_read`, `call_tool_write`) is the right door but has no handler that runs a command. Its handler timeout is 15 s (`HANDLER_TIMEOUT_MS`) and its result cap is 32 KiB (`LIMITS.resultBytes`), so a long run cannot be one call.
- Trust is spread over `workers.json`, `workers-repos`, `checks.json`, `host-check-allowlist.json`, publication grants and per-job flags. A per-worker `default_execution` key made the whole `workers.json` invalid for about ten minutes on 2026-12-12 and every admission failed (problem 1).

## 2. The answer to "what does the bridge support, and how is it used"

One mechanism, three ways to define what a worker may call. All three produce the same thing: a **command tool** in the registry that starts a **run** the worker can follow.

| Source of the tool | Who defines it, when | Who may call it | Lifetime | Use |
|---|---|---|---|---|
| Owner-standing | The owner, once: `dalan tool add --file` (handler kind `command`) | Workers the owner names, and every trusted worker | Until removed | `conformance_live_run`: the owner's known-good way to launch the live run |
| Requester-attached | The calling agent, in the job it submits: `dalan submit --tool FILE` (same file shape) | The worker that claims that job, for that claim | The claim, plus the runs it started (they stay readable) | A conformance lane submits "close rule 7.21-21b" and attaches `live_run_7_21_21b`, with the exact argv and parameters that lane needs |
| General (`run_exec`) | Built in, one tool | Trusted workers only | Always on for trusted | The worker picks its own command: run the full suite, call `ssh pco1 ...`, read local state |

Decision (owner, 2026-12-12): "#1 for now is good", that is requester-attached tools. The first release builds only that row. The other two rows are later and are not in the build plan.

The answer to Tim's question, plainly: the first release supports **requester-attached tools**. The calling agent defines the tools it gives the remote agent, when it submits. Owner-standing tools and `run_exec` for trusted workers are later; they are two more sources for the same command tool and the same run, so adding them changes who may define or call a tool and nothing in the run, the verbs or the storage. Trust (section 5, later) would turn on only two things: `run_exec` and the implicit grant of owner-standing tools. An attached tool needs no trust and no approval, because submitting the job is the grant.

Who may attach: only a requester that holds the owner's authority (the local admin socket or operator key, the same surface that submits jobs today; see `authority-matrix.md`, row Request). A requester that reached the bridge any other way cannot attach a tool, and the submission is refused with `attach_requires_owner`. That rule is the whole safety story for attached tools in this amendment. Admission also checks prerequisites and refuses with a named reason when one is unmet: `environment_unknown`, `systemd_unavailable`, `source_unreachable`, `resource_unknown`. The first end-to-end proof uses a benign command that only prints a receipt (build job 6) before any command touches the test VMs. Section 10 lists what is deferred.

### Read-only archive snapshots

An owner-authorized requester can attach already-exported evidence with the same `dalan submit --worker NAME --tool FILE` interface. Use a definition with `name`, `description`, `class: "read"`, and `handler: { kind: "snapshot_read", archive, files }`. Omit `inputSchema`: the bridge supplies it. Each file has a virtual `path` label, reviewed UTF-8 `text`, and the lowercase `sha256` of those exact bytes. The snapshot is limited to 24 files and 128 KiB total; package just the approved relevant excerpts and their provenance. The requester must redact the data before attaching it. The bridge stores the text in the tool registry row and removes the row and its grants when the request finishes or is cancelled. It keeps only the attachment definition digest and name for exact submit retries. This does not purge prior backups or copies already delivered to a worker. For larger already-approved snapshots in a pinned repository, use the existing scoped-input reader.

After claiming, call `list_tools` and use `call_tool_read` with its schema hash and arguments `{ claim_id, action: "list" }` or `{ claim_id, action: "read", path, offset }`. Omit the idempotency key. Follow `next_offset` until null, and compare the concatenated UTF-8 bytes with the file's SHA-256. The bridge rechecks the current claim at reply time. It does not open a host file, create a run, evaluate code, or use an execution environment. The snapshot never grants `run_follow`, `run_files`, or `run_cancel` by itself. A command still has class `write`, even when described as reading.

## 3. Expect it to work because

1. The pieces exist and have run in production. `run_check` already starts a long job and returns at once, and `workspace_result` is polled for status (`src/server.mjs`); this amendment uses the same start-then-poll shape. `host-budget.mjs` already launches work as a transient user unit with `systemd-run --user --unit=... --collect` and cgroup properties. The registry already gives schema-checked arguments, hash pinning, idempotency keys, per-worker rate limits, grants with scope and an audit log (`createToolRegistry`, `scoped_input_artifact`'s per-claim grant).
2. The likeliest-wrong assumption is that a launched command survives a bridge restart and stays followable. Local evidence settles it for the launcher form: on 2026-12-12 a run launched inside an agent session's systemd scope died when the session restarted ("setsid does not leave the cgroup"), and the conformance owner's fix, in `prerun.sh`, is to refuse to start unless the launcher runs in its own `pdpp-run-*.service` unit. `systemd-run --user --unit` puts the run in its own service, outside the bridge's cgroup. Probe P1 (section 11) kills the bridge mid-run to confirm it.
3. The second assumption is that Dot and Muse can drive it. ChatGPT documents no tool-call timeout and no Tasks support; OpenAI Support's advice for long jobs is "return quickly with a task/job ID and use polling instead". Muse has no known per-turn limit; the one once observed came from this bridge's own instructions. So the design uses short calls only (start returns in under 2 s; follow waits at most 25 s) and never needs a worker connection to stay open. Probe P2 measures the real ceiling per client.

## 4. The run

A **run** is a durable record on the owner's computer of one command the bridge started for one worker. It is the unit that survives. It is deliberately close to the MCP 2025-11-25 task shape so a later move to MCP Tasks (once ChatGPT supports it) changes the transport and not the record.

State: `queued` (durable record accepted), `preparing` (checkouts being made, resource being waited for), `working` (unit launched), `stopping` (cancel or timeout sent, unit not yet inactive), then one terminal state: `succeeded` (exit 0), `failed` (non-zero exit or signal), `cancelled`, `timed_out`, `lost` (the unit is gone and no exit record exists). Terminal states never change. These project onto MCP `working`, `completed`, `failed`, `cancelled` (many to one: `queued`, `preparing`, `working` and `stopping` are all MCP `working`); the projection is intentional and not a promise of one-to-one portability.

Storage: a row in a new `lent_runs` table (id, worker, tool, source of tool, args digest, argv, environment name, unit name, directory, state, started and ended times, exit code and signal, bytes written, last output time, idempotency key) and a directory `$DALAN_HOME/runs/<run_id>/` with mode 0700:

- `out.log`: stdout and stderr, interleaved, raw.
- `exit.json`: written by the wrapper when the command ends: `{code, signal, ended_at}`. The wrapper then exits with the command's own status (128 plus the signal number for a signal), so the manager records that status independently. The command can write `exit.json` too, so where the manager reports a failed unit, `exit.json` counts only if the manager reports the wrapper's ordinary exit (not a death by signal of the wrapper itself, which is a different category) and `exit.json` names that same exit status.
- `out/`: a directory the command may write result files into. Its path is passed as `$DALAN_RUN_OUT`.
- `src/`: the checkout the command runs in, if the call named a source (section 4.2).

### 4.1 Starting, surviving, cancelling

- **Start.** The call writes a durable `queued` row and returns `{run_id, state}` in under 2 s; checkouts, resource waits and launch happen after the reply. The run id is the first 16 hex of SHA-256 over (request id, tool name, tool schema hash, idempotency key), so the same key on another assignment or a revised tool is a different run. The row also stores the SHA-256 of the canonical parameters, the source snapshot digests and the environment version; the same key with different inputs is refused as `idempotency_conflict` and never starts anything. Before launch the bridge writes `starting` with the unit name `dalan-run-<run_id>`, which systemd will not create twice while it exists. Recovery never relaunches: a `starting` row whose unit exists is adopted; one whose unit is absent becomes `lost` with cause `launch_unconfirmed`, and the worker starts again with a new key. Rows keep a 7-day tombstone (the registry's idempotency window), so a retry after a restored database returns the stored answer. The idempotency key is required: Muse drops about a quarter of attempts, and Kubernetes documents that "the same program may sometimes be started twice".
- **Launch.** `systemd-run --user --unit=dalan-run-<id>` (no `--collect`; the bridge persists the manager's outcome, then runs `systemctl --user reset-failed` itself) with properties from the environment (section 4.3): `RuntimeMaxSec` (wall limit, enforced by systemd, so it holds while the bridge is down), `MemoryMax`, `TasksMax`, `CPUWeight`, `Nice`, `KillMode=control-group`. The command is `node wrapper.mjs`, which spawns the argv, tees output to `out.log`, and writes `exit.json` on exit. Environment variables reach the unit through `--setenv`, not as a prefix before `systemd-run` (a prefix is silently ignored inside the unit; divan: systemd/env-var-prefix-before-systemd-run-user).
- **Survive.** The bridge keeps no handle on the process. On start-up and every 30 s it reconciles each non-terminal run and assigns a terminal cause only from kept evidence, in this order: `exit.json` gives exit code or signal (for a failed unit, only if the manager's status agrees); else a stored `cancel_requested_at` gives `cancelled`; else the manager's `Result` (read with `systemctl --user show -p Result,ExecMainCode,ExecMainStatus` and stored before `reset-failed`) of `timeout` gives `timed_out`, of `oom-kill` gives `failed` with cause `oom`; else the run is `lost` with cause `exit_record_unusable` when the command left `exit.json` as a link, a directory or anything but the wrapper's record (a success cannot be proved then), and with cause `no_evidence` otherwise. Where there is no proof, the bridge says unknown and does not guess. A run that ends while the bridge is down is correct when the bridge returns. A queued run has no unit by design and is not `lost`.
- **Cancel.** `SIGTERM` to the control group, then `SIGKILL` after 10 s (Buildkite's documented sequence; systemd `KillMode=control-group` covers children that changed process group). The record goes to `stopping` with `cancel_requested_at`, and to `cancelled` when the unit is inactive; it stays `cancelled` even if the process later reports another status (MCP Tasks rule). A named resource is released only when the unit is verified inactive, or when the resource's own lease expires. A cancel of a terminal run is a refusal, not a no-op.
- **Worker turn or claim ends first.** A run belongs to the (worker, request) pair, not to one claim. When a claim finishes, expires or is released, its runs keep going until they end or time out. A later claim of the same request by the same worker (the existing `resume` guidance) can follow them with the same verbs, and the owner can through `dalan run`. The job result lists every run the job started, and a run still `working` at finish is shown as `in_flight`, a state distinct from a terminal result; when it ends, its terminal manifest is attached to the job as late evidence (section 7). What the first release does not do is wake a worker that stopped: if Dot's turn ends during a one-hour run, the owner or lane collects the result with `dalan run get`, or a fresh Dot session resumes the same request and follows the run. The live use case is written to accept either (section 8.1, step 7). A final evidence claim by the worker requires the run to be terminal; the finish report states `in_flight` otherwise.

### 4.2 Source: running at a commit

A call may name a `source` so the command runs on exact code:

- `{repo, sha}`: a detached worktree of that commit, from the bridge's existing mirror, under `runs/<id>/src`. The repository must be one the worker may read (`assertRepoAllowed`).
- `{claim: {request_id, claim_id}}`: the claimed job's current workspace, that is the pinned base plus the worker's applied patch, committed locally on a throwaway branch so tools that measure "the committed HEAD" (the conformance runner does) see it. This is the case that matters: a worker with no publication grant holds its change only as a patch in the bridge, and the live run must measure that patch.

Without `source` the command starts in an empty `runs/<id>/src`.

**Frozen at start acceptance.** When the start is accepted, the bridge records for each named checkout its repo, commit, tree digest and, for a claim source, the SHA-256 of the patch and the claim generation. Materialization uses exactly those bytes; a patch that changes while the run is queued does not change the run, and a claim whose generation moved before launch makes the run refuse to start (`source_changed`). The terminal manifest reports the measured inputs. A tool naming a repo does not widen the worker's own read grant: the worker sees the checkout only through what the command writes to its output. The owner-authorized requester that attaches the tool is the one naming the repositories, and the manifest records them.

### 4.3 Environments

An **environment** is a named set of owner-side facts, in `lent-exec.json` next to `checks.json`: the variables a command sees (literal values, and `env_files` of secrets at mode 0600), the PATH, and its limits (wall time, memory, tasks, CPU weight, niceness). `default` ships with generous values for a lent run (wall 4 h, memory 8 GiB, tasks 2048, nice 10 so the owner's machine stays usable). `conformance-live` adds the ssh configuration path and the hosts file. Environments are the only place a secret value lives; a command tool names an environment and never carries a value. An attached tool may name only an environment the owner defined, so a requester chooses among the owner's environments and cannot create one or change a limit.

This also settles problem 2b. The 4 GiB, 120 s and 180 s numbers are ceilings for the **sandboxed host check**, not for a lent run. The two paths stay apart: host checks keep their sandbox, and making their ceilings configurable (`host_check_ceilings` in `limits.json`, defaults unchanged) is a later-phase item; lent runs use the environment's limits. A trusted worker that needs a heavy suite runs it as a lent run and does not depend on the check ceiling.

### 4.4 Following and reading

All reads are short calls.

- `run_follow {run_id?, offset?, wait_ms?, tail_lines?}`. With no `run_id`, it lists the worker's runs (newest first, with state). With one, it returns: `state`, `exit`, `started_at`, `elapsed_ms`, `output_bytes`, `last_output_age_ms`, `next_offset`, `chunk` (at most 16 KiB of redacted text starting at `offset`, so the whole serialized reply, with JSON escaping and fields, stays under the registry's 32 KiB result cap) and, if `tail_lines` is set, the last N lines instead. If the run is `working` and no new output exists, it waits up to `wait_ms` (default 0, maximum 12 000: below the registry's 15 s handler timeout, which a handler that waits must declare through `timeoutMs`) and returns when output arrives. It also returns `poll_after_ms`, a hint that grows to 30 000 when output has been quiet, so a worker polls slowly when nothing is happening. An hour at the maximum wait is about 300 calls; the cost is measured in probe P2 before the live run. Chunks start at a byte offset, end on a line boundary where one exists in the window and otherwise on a character boundary (a single line longer than a chunk is split, never returned empty, so every reply advances `next_offset` by at least one character); `next_offset` is the opaque offset to ask for next (GitLab and Buildkite both address trace and log chunks by offset, and reconcile retries by the receiver's range).
- `run_files {run_id, path?, offset?, length?, grep?}`. No `path` lists `out/` with sizes and SHA-256. With a `path` (relative to `out/`; absolute paths, `..` and symlinks leaving `out/` are refused) it returns a chunk (at most 16 KiB). With `grep` (a regular expression, at most 200 matching lines with 2 lines of context, 2 s limit, cursor for more) it filters on the owner side, because a worker cannot read a 10 MiB result in 24 KiB pieces.
- `last_output_age_ms` is an age, not a hang verdict: no surveyed system documents a stuck signal, so a worker uses it with the run's own expectations, and probe P3 checks how quiet healthy runs get.

### 4.5 Admission and fairness

A command tool may name `resources` (for example `pco-hosts`) and `max_concurrent`. Runs that need a held resource enter `queued` in first-in-first-out order and start when it frees, so two workers cannot both launch a full live run on the same test VMs. Per worker, at most 3 runs `working` at once; per bridge, at most 6 (limits in `limits.json`, `lent_runs`). Over a cap, a start is refused with `busy` and the holder's run id, worker and age. Queue depth is capped at 8.

### 4.6 Wire contract

The worker calls `call_tool_read {tool, args, schema_hash}` for `run_follow` and `run_files`, and `call_tool_write {tool, args, schema_hash, idempotency_key}` for command tools and `run_cancel`. `schema_hash` is the hash from `list_tools` for this worker (it covers the tool's grants). The claim authority comes from the bridge's context for the call and never from an argument. A stale hash is refused with `schema_changed` and the fresh hash is in the refusal text; the worker calls `list_tools` and retries with the same idempotency key. Attached tools appear in `list_tools` for the claimant from claim to the end of the request; the claim reply also names them so a worker does not have to guess to look.

## 5. Trust: one setting (later phase; designed now so it adds on top)

Not in the first build. Its only effect on the first build is that nothing in sections 4 and 6 may assume a trust level: an attached tool works for a worker with no trust setting.

`workers.json`, per worker: `"trust": "trusted"` (the other value, `"standard"`, is the default). It is one switch that turns on this whole set, and nothing that it turns on asks for approval at the time of use:

| What turns on | Effect |
|---|---|
| General run tool | `run_exec` appears in the worker's `list_tools` |
| Standing tools | Every enabled owner-standing command tool is implicitly granted (no grant row per tool); the audit log marks the call `via: trust` |
| Run follow, files, cancel | Always granted to the worker that owns the run, trusted or not |
| Execution default | The worker's default execution is `host` (E2 still applies: explicit `none` or `worker` on a job is never converted, and the route must allow it) |
| Host-check allowlist | `host_check_not_allowlisted` no longer refuses a check the owner defined in `checks.json`, nor a requester-declared named check, for this worker; the owner-defined spec and its budget still must exist |

What it does not turn on: **publish rights** (Tim 12-10: "should be a configuration option for the client"; keep `publish: "draft_pr"` separate), repository access (`repos`), and any other worker's runs. Any explicit per-worker key wins over what trust implies, so `"trust": "trusted", "default_execution": "worker"` is valid and means worker execution.

This is a deliberate collapse of decisions that the surveyed products keep apart. The divan survey found that "a single 'trusted worker' flag collapses decisions the surveyed systems keep apart", and no product has a persisted approval that generalizes across tools. The closest precedent is Devin Local Hands' "Bypass permissions": "With bypass on, Devin can run commands and change files on your computer without asking", and even it keeps built-in rules that always ask. The owner chose the collapse for Dot and Muse; the cost is stated in section 9 and its undo is one word.

Config safety (problem 1) is a separate, generic fix, scoped on its own and not wired to trust: `workers.json` is parsed against the schema before it is used; an invalid file keeps the last good parse, alerts once, and `dalan doctor` shows the error. The later phase adds `trust` and per-worker `default_execution` to that schema.

## 6. Tool shapes

All tools are registry tools. They are listed by `list_tools` and called with `call_tool_read` or `call_tool_write`; the MCP `tools/list` does not change (this is why the registry was designed that way: a client such as ChatGPT caches its tool list and needs a manual refresh after a change). Names are `run_*` for built-ins and the owner's or submitter's choice for command tools.

`run_exec` (write; trusted only; later phase):
```json
{ "argv": ["pnpm", "test:conformance"], "source": {"claim": {"request_id": "...", "claim_id": "..."}},
  "cwd": "packages/conformance-suite", "environment": "default", "idempotency_key": "..." }
```
Result: `{run_id, state, unit}`. `argv` is an array, never a string, and nothing goes through a shell unless the worker passes `["bash","-lc","..."]` itself.

A command tool (the owner's or the submitter's file; same shape for both, and the same validator):
```json
{
  "name": "live_run_7_21_21b",
  "description": "Run the live one-hour conformance slot for rule 7.21-21b against the test VMs at a pinned kit and suite.",
  "class": "write",
  "inputSchema": { "type": "object", "properties": {
      "kit_sha":   {"type": "string", "pattern": "^[a-f0-9]{40}$"},
      "suite_source": {"type": "string", "enum": ["claim", "sha"]},
      "suite_sha": {"type": "string", "pattern": "^[a-f0-9]{40}$"} },
    "required": ["kit_sha", "suite_source"], "additionalProperties": false },
  "handler": { "kind": "command",
    "environment": "conformance-live",
    "checkouts": { "kit": {"repo": "vana-com/personal-server-ts", "sha_param": "kit_sha"},
                   "suite": {"repo": "vana-com/pdpp", "claim_or_sha": {"mode_param": "suite_source", "sha_param": "suite_sha"}} },
    "argv": ["/home/you/.local/state/pdpp-conformance/offload/bin/rcheck",
             {"checkout": "kit"}, {"checkout": "suite"}, "--cases", "7.21-21b", "--out", {"out": true}],
    "resources": ["pco-hosts"], "wall_ms": 7200000, "requireIdempotencyKey": true }
}
```
`argv` items are literals, `{"param": name}`, `{"checkout": name}` (a path) or `{"out": true}` (the output directory). There is no template language and no shell, so a parameter cannot add an argument. The repository names above are examples to confirm with the conformance owner. The registry keeps its existing rule that a handler's configuration cannot contain delete or overwrite words (`FORBIDDEN_WORD`) for **standing** tools; for `run_exec` and attached tools that rule would be meaningless (a test suite deletes its own temp files), so the handler kind `command` is declared `destructive: false` by contract and the word filter applies only to the tool's name and description. This is a decision, listed in D9.

## 7. What comes back to the requester

A job that started runs carries them in its result, additively: `runs: [{run_id, tool, state, exit, started_at, ended_at, argv_digest, out_log_sha256, files: [{path, bytes, sha256}]}]`. The worker's finish report cites run ids; the requester reads them with `dalan run get RUN_ID`, `dalan run tail RUN_ID`, `dalan run files RUN_ID` (the owner's own commands, outside any worker path). When a run becomes terminal, the bridge writes an immutable `manifest.json`: capture time, tool and parameters digest, measured inputs, exit or cause, `out.log` SHA-256 and length, and each output file's path, size and SHA-256. Before that moment the run is `working`; after retention purges bytes, the row says `bytes: purged` and the manifest stays. A run receipt is **evidence the worker observed**, separate from `verification`, which stays the bridge's own fact about a sealed candidate (E5). Letting a named run stand in for a verification check is deferred (section 9).

Redaction (the minimum that keeps it working): output is redacted at read time with the existing `redactOutput` plus a known-value mask for every value in the environment's `env_files` (exact substring, minimum length 8, matched over a window that overlaps the previous chunk so a value split across chunks is still masked). The raw log is mode 0700 in the owner's tree. Redaction is best effort by every vendor's own account ("automatic redaction is not guaranteed") and is not a boundary here.

Retention (the disk runs near full): a terminal run's log and `out/` are kept 3 days, at most 256 MiB per run and 5 GiB for all runs, oldest first; `src/` is removed when the run is terminal. `dalan run purge` and `dalan run get` are the owner's controls. The row stays 30 days.

## 8. End to end

### 8.1 A conformance lane closes rule 7.21-21b with a requester-attached tool

1. The lane (a local agent with the admin socket) writes `live_run_7_21_21b.json` as in section 6 and submits:
   `dalan submit --worker dot --execution worker --brief "Close rule 7.21-21b: ..." --tool live_run_7_21_21b.json --file job.json`.
   Admission checks the attach rule (owner-authority requester), validates the tool exactly as `dalan tool add` would, and stores it as a registry row scoped to this assignment (`scope: {request_id, ...}`, the same reserved-grant mechanism as `scoped_input_artifact`). It is not trust-dependent. Dot is not required to be trusted.
2. Dot claims the job. `claim` lists `available_tools: ["live_run_7_21_21b", "run_follow", "run_files", "run_cancel"]` (the run verbs are granted to the worker for the claim with the attached tool) next to `available_checks`. It calls `list_tools`, gets the schema and hash, and works the code change with `apply_patch` as today.
3. When its patch is ready, Dot calls `call_tool_write` with `live_run_7_21_21b`, `{kit_sha, suite_source: "claim"}` and an idempotency key. The bridge materializes `kit` at `kit_sha` and `suite` as Dot's claimed workspace committed locally, takes the `pco-hosts` slot (or queues), launches `dalan-run-<id>`, and returns `{run_id, state: "working"}` in under 2 s.
4. For about an hour Dot calls `run_follow {run_id, offset, wait_ms: 12000}` and reads progress. Each call is under 15 s; if Dot's connection drops, it repeats the call with the same offset and loses nothing. If the bridge restarts, the unit keeps running and the next call is answered after the restart.
5. The run ends. `run_follow` returns `state: "succeeded"` and `exit.code: 0`. Dot calls `run_files {run_id}` (lists `out/measure.json`, `out/run/results.json`) and `run_files {run_id, path: "out/measure.json", grep: "7.21-21b"}`, and reports the rule's measured result in its `finish` with the run id.
6. The lane reads the same run with `dalan run files`, and the job result carries `runs: [...]`. The patch is still a sealed patch; whoever lands it does so by the existing path.

7. If Dot's turn ended before the run did, the run keeps going. The lane reads it with `dalan run get RUN_ID` and `dalan run files`, or resumes the same request with a fresh Dot session, which follows the same run. The job's `runs` entry shows `in_flight` until the manifest arrives.

Number of bridge approvals during this: none.

### 8.2 A trusted worker runs the full conformance suite on this machine (later phase)

1. Dot is `trusted`. The job asked for a code change in `vana-com/pdpp`.
2. Dot calls `run_exec {argv: ["pnpm", "-r", "test"], source: {claim: ...}, environment: "default"}`. The bridge commits the claimed workspace to a throwaway branch, starts the unit with 8 GiB, 4 h, network on, and returns a run id.
3. Dot follows output with `run_follow`, sees a failing test, fixes it with `apply_patch`, and starts `run_exec` again. Each run is separate and keeps its own log.
4. It can also call `run_exec {argv: ["ssh","-F","/home/you/.local/state/pdpp-conformance/offload/ssh_config","test-vm","tail -n 100 /var/log/..."]}` to inspect a test VM. No definition was written for it.

## 9. Decisions, prior art and falsifiers

D1. **A run is a durable record in its own systemd unit, and the bridge holds no process handle.**
Rests on: systemd `RuntimeMaxSec` enforced by the manager, not the caller ("A job's time limit survives a controller crash only when an independent manager holds the timer and kills the whole ... cgroup", divan process-lifecycle); Kubernetes and Nomad persist deadlines but do not enforce while the controller is down; the 12-12 launcher-scope failure (section 3). Falsifier: with real systemd (not a mock), kill the bridge process during a 10-minute run; the run must still end by itself and the post-restart `run_follow` must show it. Also: a normal exit, a whole-group kill, a timeout and a cancel each yield the distinct terminal cause defined in 4.1. If a restart changes the run's state or kills it, D1 fails and the launcher moves to `systemd-run --scope` under `lingering`.

D2. **Start and follow are separate short calls, each under the registry's 15 s handler timeout,, not one long call and not MCP Tasks.**
Rests on: ChatGPT documents no tool timeout, no progress and no Tasks, and OpenAI Support advises "return quickly with a task/job ID and use polling instead"; T3's linked environments split waits at 50 s because an edge drops idle requests near 100 s; `run_check` and `workspace_result` already work this way; MCP 2025-11-25 says to enforce a maximum timeout whatever progress is sent. Falsifier: probe P2. If Dot or Muse cannot sustain a 12 s `run_follow`, the cap drops to 5 s and then to 0 (a config value, not a protocol change). If cap 10 s makes an hour cost more than the worker's budget, add a completion continuation (section 10).

D3. **Chunk reads are addressed by byte offset, end on a line, and are idempotent.**
Rests on: GitLab "Offset-addressed PATCH extends trace" with the receiver's range governing retries; Buildkite log upload "uses gzip plus sequence, offset and size"; Fluent Bit and Vector checkpoint by offset; MCP large-fields guidance (bounded read window, total size, truncation metadata). Falsifier: a worker that replays an offset after a dropped reply must receive the same bytes; a test reads the same offset twice across a log rotation.

D4. **One mechanism, three sources of tool definition.**
Rests on: every surveyed environment is owner-defined (Codex published environments, Copilot setup steps, Cursor `environment.json`, Devin blueprints), and agent-led setup is always reviewed before use (Codex drafts, owner publishes; Devin proposes blueprints); here the requester-attached source replaces the review step with the fact that the requester is the owner's own agent. The general source (`run_exec`) is the explicit exception the owner asked for. Falsifier: if attached tools are never used in the first month while `run_exec` is used for everything, the attach path is dead weight and is removed; if a worker is blocked on a missing owner-standing tool more than once a week, standing tools were the wrong place for the knowledge.

D5. **Attach is allowed only for a requester with the owner's authority, and attaching is the grant.**
Rests on: the authority matrix (Request is held by the admin socket or operator key); GitHub's own advice that self-hosted runners are for trusted builds; "Requester text cannot add mounts, MCP servers, credentials, billing limits or new destinations" (divan contributor-safety). Falsifier: a requester without owner authority submits `--tool`; it must be refused with `attach_requires_owner` and no registry row written.

D6. **Trust is one worker setting that implies defaults; explicit keys win.**
Rests on: Devin Local Hands' single bypass switch; the survey's finding that no product generalizes approval, which this decision knowingly ignores for Dot and Muse. Falsifier: after the setting is on, a trusted worker is asked for an approval or blocked by a refusal that names allowlist, grant or trust. Any such message is a defect. The reverse falsifier: an untrusted worker can start a `run_exec`.

D7. **Commands are argv arrays with typed parameters and no shell, checked by the registry's schema validator.**
Rests on: the broker survey (typed operations, "A generic fetch/exec wrapper merely recreates ambient authority" is why named commands exist next to `run_exec`); Claude Code's note that command-text rules "aren't a security boundary", which is why the parameter schema, not a text filter, is what constrains a named command. Falsifier: a parameter value containing spaces, quotes, `;` or `--flag` reaches the command as one argv item unchanged.

D8. **A command can name a source: a commit, or the worker's claimed workspace.**
Rests on: Devin cloud handoff sends repo, branch and uncommitted diff; Codex and Cursor tasks start from a repository state. The worker's change is a patch, not a pushed branch, for repositories without a publication grant (PDP-Connect/pdpp has none by Tim's choice). Falsifier: a live run on `{claim}` measures the worker's patched files, not the base (check that a changed file's hash in `src/` equals the worker's workspace).

D9. **Lent runs have their own limits and no sandbox; host-check ceilings stay as they are in the first release.**
Rests on: a sandbox that blocks network cannot run the live conformance; Copilot's own firewall is incompatible with self-hosted runners; ceilings in code (`HOST_BUDGET_CEILINGS`) blocked a 4 GiB suite. Falsifier: a lent run with a 6 GiB environment limit runs past the 4 GiB point that refused the conformance type check, and `HOST_BUDGET_CEILINGS` is untouched. Making those ceilings configurable is later-phase work (problem 2b is closed for lent runs only).

D10. **A worker cannot reach a run it does not own.**
Rests on: broker rule "Unknown and foreign IDs both return NOT_FOUND". Falsifier: worker B asks for worker A's run id and gets the same refusal as for an unknown id.

D11. **Admission queues on named resources and refuses beyond caps.**
Rests on: Buildkite queues and concurrency groups ("The concurrency slot is not held continuously between attempts"), GitHub's job queue (re-queue after 60 s, fail after 24 h). Falsifier: two simultaneous starts on `pco-hosts` produce one `working` and one `queued`, and the second starts within one tick of the first ending.

D12. **Reconciliation, not heartbeat, detects a lost run.**
Rests on: Buildkite's `agent_lost` (exit code means "lost contact, not verified death"); Temporal's heartbeat for detecting silence. Here the unit is local, so `systemctl --user` state plus `exit.json` is exact. Falsifier: `kill -9` the command's whole cgroup; the run must show `failed` (signal) not `lost`; delete `exit.json` by hand and the run shows `lost`.

## 10. Deliberately left out

Security hardening beyond what keeps this working, as Tim asked ("make it work super well and complete before you worry about security"). Each item is a known gap, not an oversight.

- **Isolation is opt-in per environment, not the default.** A lent environment may set `isolation: {home: "hidden"|"visible", network: "on"|"off"}` in `lent-exec.json`; it defaults to today's behavior (`visible`, `on`), so existing setups do not change. `home: "hidden"` launches the unit with `ProtectHome=tmpfs` and binds the run's own directory back in read-only, with only `out/`, `src/`, `out.log` and `exit.json` writable, each its own mount. So the command cannot read the owner's home files but keeps its work directory, and it cannot plant a `manifest.json`, edit `launch.json` or swap its output for a link; `network: "off"` launches with `PrivateNetwork=yes`. The chosen isolation is recorded on the run record (and its manifest) and shown when a worker lists or follows the run. Programs the run needs that live under the home (the node install, Dalan's own code, the environment's PATH entries) are bound back read-only. Isolation fails closed: before the command starts, the wrapper checks inside the unit that the home is really a different filesystem and that only the loopback network interface exists. If not, it does not run the command and exits 126 with `isolation_unavailable`. This matters because a user service manager that lacks user-namespace rights (for example Ubuntu with `kernel.apparmor_restrict_unprivileged_userns=1`) logs "proceeding without" and would otherwise run the command unconfined. Commands still run as the owner's user, and an environment the owner leaves at the default still lets a trusted worker read the owner's files and keys.
- **Publisher credentials are never inherited.** Whatever the isolation, a lent run unsets the owner's GitHub token variables and ssh agent socket (`PUBLISHER_CREDENTIAL_ENV` in `src/lent-run.mjs`) that the user service manager would pass it, with `UnsetEnvironment=`, and the wrapper refuses to start the command if one is still set (v3:467: the publisher's credential never reaches a worker). Every other name in the manager's environment (read with `systemctl --user show-environment` at launch; a launch that cannot read it does not run) is unset the same way, except `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TERM`, `TMPDIR`, `XDG_DATA_DIRS` and `XDG_CONFIG_DIRS`: an imported desktop bus, display or token never reaches a lent command. A variable the owner names in the environment's own `variables` or env files is a deliberate loan and is kept. This masks environment credentials only: with the home visible, files under it (for example `~/.ssh`) stay readable, because a user service manager without user-namespace rights does not apply `InaccessiblePaths=`; `home: "hidden"` is the setting that hides them.
- **No approval or deny list.** Not even built-in always-ask rules like Devin's. A deny list of argv patterns is a later environment property.
- **Secret handling beyond known-value masking.** A command can print a secret in a form the mask does not match; the log directory is the owner's.
- **Prompt injection through lent output.** A hostile repository or test output goes to the worker model; outputs are not scanned.
- **Wake on completion.** The bridge cannot wake a worker that stopped polling (problem 8). A completion continuation (a follow-up job to the same worker when its run ends, using the `continuing-events` machinery) is the next step if probe P2 shows polling cost is too high.
- **MCP Tasks transport.** The run record maps to Tasks; the transport waits for ChatGPT and Muse support.
- **Using a run as a verification check.** Receipts are evidence the worker saw; the bridge's `verification` stays its own fact.
- **Remote runners.** Runs execute on the bridge computer only; test VMs are reached by the command, over ssh, with the owner's keys.
- **Windows and macOS.** Linux with systemd user services, as `host-budget.mjs` already requires.
- **Per-run cost accounting, per-repository command allowlists, multi-owner bridges.**

## 11. Likeliest-wrong assumptions and the probes that settle them

| Assumption | Cheapest probe | Result that falsifies |
|---|---|---|
| P1. A unit started by the bridge outlives a bridge restart and is reconciled | Unit-level test: start `sleep 60` through the launcher, kill the bridge, restart it, read the run | The unit dies or the run is `lost` while `sleep` still runs |
| P2. Dot and Muse hold a 12 s tool call and keep polling | One owner-run job through the installed connector: start a 20-minute silent command and a high-output command, follow with `wait_ms` 0, 5, 12 in turn, force one turn end and resume in a fresh session, report each call's outcome | Any call fails at or below 12 s, the worker stops polling early, the resume cannot follow the same run, or a duplicate launch occurs |
| P3. `last_output_age_ms` separates a quiet step from a hung one | Read the real conformance logs in `~/.tmp/endgame/n-fullrun/` for the longest silent interval during healthy runs | A healthy run has a silent gap longer than a hung run would be judged by (then the age is advisory only) |
| P4. A throwaway commit of the claimed workspace makes the conformance runner measure the patch | Run `rcheck` on such a worktree against a no-op case list and compare the measured kit files with the workspace | The runner measures a different tree |
| P5. Environment variables and secrets reach the unit and never reach the audit log or run row | Test: put a canary value in an `env_file`, run, grep the log directory, the registry log and `get` output | The canary appears anywhere but `out.log` |

## 12. Coverage against the remote-delegation taxonomy

D2 action surface and environment: sections 2, 4, 6. D4 durability: 4.1, D1, D12. D5 steering: 4.4 (follow, cancel). D7 verification: section 7 (receipts kept apart from verification). D9 admission: 4.5. D12 authority: section 5, D5. D14 approval gates: deliberately none, D6. D19 data flow: section 10, left out. D3 integration: unchanged; the patch still lands by the existing path. D8 delivery and wake: D2 and section 10. D13 onboarding: one setting per worker, one file per command.

## 13. Review record

One independent review by the ChatGPT worker (Dot), request `design-lent-exec-review-663913eb`, read-only at `dde8c5ca`. Verdict: REDESIGN, on six P1 findings and two P2 findings. Dispositions:

- P1 follow waits above the 15 s handler timeout: **accepted.** Maximum wait is 12 s, default 0, a `poll_after_ms` hint, and the wait must declare its handler timeout (4.4, D2, P2).
- P1 the process survives but the worker may not: **accepted.** Runs bind to the (worker, request) pair; `in_flight` is a distinct result state; a fresh session of the same request follows the run; the owner collects with `dalan run`; the live case accepts either (4.1, 8.1 step 7, job 6).
- P1 start keys not at-most-once after restoration: **accepted.** Run id includes the request and schema hash; a parameter digest turns key reuse with different inputs into a conflict; intent is written before launch; recovery never relaunches; 7-day tombstone; the 2 s promise is a durable `queued` row (4.1).
- P1 recovery cannot make its terminal distinctions: **accepted.** Added `preparing` and `stopping`; evidence order for each cause; no `--collect` so the bridge records the manager's outcome first; `lost` only where there is no proof; resource release after the unit is inactive; real-systemd tests (4.1, job 1).
- P1 attach needs a real requester and a bounded profile: **accepted in part.** Prerequisite refusals with named reasons and a benign-command proof first are added (section 2, job 6). The requester stays the local admin surface, which is how every lane submits today; the review's alternative, a pre-reviewed versioned profile, is what the owner-standing tool phase adds. The bridge promises no extra bridge approval; a worker's client may still apply its own policy.
- P1 "exact code" is not a guarantee: **accepted.** Digests frozen at start acceptance, `source_changed`, measured inputs in the manifest, tests on both checkouts (4.2, job 3). Declined: an attached tool does not have to stay inside the worker's own read grant, because the owner-authorized requester names the repositories; the manifest records them and the worker sees them only through command output.
- P2 wire contract and pagination: **accepted** (4.4, 4.6). P2 later-phase text and proof order: **accepted**; sections 5, 8.2, D9 and the build plan are separated and reordered. P2 stable receipt: **accepted** (terminal manifest, `purged` state, section 7).
- P3 many-to-one projection, section pointers: **accepted.**

The REDESIGN verdict is not re-run: the findings were specific and are folded in above. A second review at the next head is the owner's call.

## 14. Build plan

Scope: requester-attached tools only (section 2, row 2). Each job is worker-sized, has a check from `checks.json` for `tnunamak/dalan` (`tests` with named `test_files`, or `default`), and proves one thing. Jobs run in order; each lands before the next starts. Release order follows the review: fixture-based launch and recovery first, the attached capability and real connector discovery second, a cross-turn benign proof third, the owner's environment last.

1. **Run record and launcher.** `lent_runs` table, `src/lent-run.mjs`: durable `queued` and `starting` rows, intent before launch, wrapper, `systemd-run` launch without `--collect`, manager outcome capture, reconcile with the cause rules of 4.1, cancel and `stopping`, resource release only when the unit is inactive, tombstones, retention, terminal manifest. No tool surface. Check: `tests` with `src/lent-run.test.mjs`, which uses real `systemd-run --user` and skips with a named reason where it is absent (a mock alone is not proof). Proves: P1 and D12 with real units: normal exit, bridge restart, whole-group kill, timeout, cancel then queue, crash before enqueue and after launch before reply, restored older database.
2. **Environments file and redaction mask.** `lent-exec.json` loader (variables, env files, limits), the known-value mask over overlapping windows. Check: `tests` with `src/lent-env.test.mjs`. Proves: P5 and a value split across two chunks.
3. **Source materialization and freeze.** `{repo, sha}` and `{claim}` checkouts from the existing mirror, recorded digests, `source_changed` refusal. Check: `tests` with `src/lent-source.test.mjs`. Proves: P4 for both checkouts, a pin or scope mismatch refused, and a workspace changed while queued not changing the run.
4. **`command` handler and the run verbs.** Handler kind `command` (argv template, parameters, checkouts, resources, queue), `run_follow`, `run_files`, `run_cancel`, owner CLI `dalan run list|get|tail|files|cancel|purge`; the wire contract of 4.6 including the serialized-size bound and offset progress. Check: `tests` with `src/lent-tools.test.mjs`. Proves: D3, D7, D10, D11, a one-character-progress guarantee on an oversized line, a UTF-8 boundary, and foreign-run refusal. The tool is registered through a test fixture; this is not a dependency on shipping owner-standing tools.
5. **Attach on submit.** `dalan submit --tool FILE`, validation identical to the registry's, a registry row scoped to the request, `attach_requires_owner` and the prerequisite refusals, `claim` lists `available_tools`, resume of the same request follows the same runs, job result `runs` with `in_flight` and late manifests. Check: `tests` with `src/lent-attach.test.mjs`, then `default`. Proves: D5 and 8.1 with a fake worker through the real `list_tools` and `call_tool_write` envelopes.
6. **Benign cross-turn proof (owner-run, not a worker job).** Through the installed connector, Dot and Muse start a command that only prints a receipt, force a turn end, and a fresh session follows it to the terminal manifest with no second launch. Records the entry point, the run id and the manifest. Proves: P2 and the resume path.
7. **Live proof (owner-run, separately authorized).** 8.1 on rule 7.21-21b against the test VMs. Check: `live-trial` plus the recorded run id, source attestations and terminal manifest; a dry run or a name match is not a substitute. Proves: the use case.

Later phase, not scheduled, each additive on the same mechanism: (a) a generic last-good `workers.json` fallback (problem 1) and then `trust` and per-worker `default_execution`; (b) implicit grants of owner-standing command tools for trusted workers; (c) `run_exec`; (d) configurable host-check ceilings and the allowlist waiver for trusted workers (problem 2b; the first release does not need them because a lent run uses the owner's environment limits and not `HOST_BUDGET_CEILINGS`).
