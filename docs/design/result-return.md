# Result return: finished work reaches a new session

> Since 0.9.152 an open or resting agent is also called, on every client: [How things reach your agent](reach-my-agent.md). This page still describes the inbox under it.

## Problem

A person submits work from an MCP client, then closes the session or stops typing. The worker finishes. Today the result waits on the bridge, and only a requester who remembers the request ID, or knows `dalan inbox --all`, finds it. In the 7 days to 2026-12-14, 8,055 of 8,056 jobs on the operator's bridge had no delivery route, and 18% of results were never read. Two things hide the result from a new session:

- Plain `dalan inbox` inside an agent session lists only that session's jobs (`bin/dot-worker.mjs#function producerId`). A new session has a new session ID, so it sees nothing from the session that submitted.
- No MCP tool lists unread results, and nothing tells a new session that unread results exist.

The result itself is not lost. Every submit leaves a private owner receipt in the bridge home (`src/mcp-stdio.mjs#rememberContinuingReceipt` for offers, the CLI receipt for submits), reports are not deleted, and the bridge answers a non-consuming read of unread state (`src/inbox.mjs#buildInbox`). Reading the result with `dalan get` or `dalan_result` records the owner read.

## What each client gets

| Client | At the next session start | While idle |
| --- | --- | --- |
| Claude Code with the Dalan plugin | A `SessionStart` hook shows one line to the person and to Claude: how many finished jobs are unread, their IDs, and how to read them. | `dalan_delegate` (MCP Tasks) already starts a turn when the job finishes. Nothing new. |
| Any MCP client (Codex CLI, Gemini CLI, Cursor, others) | The server instructions ask the agent to call the new `dalan_inbox` tool once at session start. It lists every unread finished result in this bridge home, from any session. | Nothing pushes. The next `dalan_inbox`, `dalan_wait` or session start finds it. |
| A client that can run a command at session start | `dalan inbox --notice` prints the same one line, or nothing. | Same as above. |
| Shell | `dalan inbox --all`, as before. | Same. |

## Decision and why

Surface the existing owner inbox; do not add a route. Three pieces:

1. `dalan_inbox`: a read-only MCP tool. It runs `dalan inbox --all --json`, so its scope is the bridge home, not the session, and it marks nothing read.
2. `dalan inbox --notice`: one batched line for finished jobs not yet announced, then nothing for them again. It writes an empty marker file per job with exclusive create, before it prints. Two sessions that start at once cannot both announce a job. A crash between marker and print loses the notice, never duplicates it; the inbox still lists the job. Any inbox listing writes the same markers, so a job the person already saw in a list is not announced later. A job already read is never announced, because it is no longer unread. The notice looks back 7 days; markers older than that are removed.
3. The Claude Code plugin calls `--notice` from a `SessionStart` hook and shows the line with `systemMessage`. The hook prints nothing and exits 0 when the bridge is down.

This meets D16: at most one notice per finished job, several jobs in one line, none for jobs already read. It needs no new transport, daemon, table or bridge route.

**Why not make the W2 return binding the default for every submit.** W2 slice 1 binds an exact byte-retention promise for the report artifact. The Store accepts it only for keyed, read-only, inbox-delivered ordinary submits (`src/store.mjs#w2_inbox_only_requires_keyed_ordinary_read_only`), so as a default it would refuse every build, continuing offer and T3 submit. It also makes finish fail when the report artifact bytes are missing (`src/w2-return-journal.mjs#w2_artifact_unavailable`). The person's outcome here, finding the result in a new session, needs the report and the receipt, both of which already persist. Widening W2 needs its own design review.

**Why not wire the resume adapter (`src/destinations/resume.mjs#createResumeDestination`).** Resuming or starting an agent session is a model turn on the person's quota. The adapter has no built-in commands by design: each harness command must be supplied by the owner and qualified separately (docs/local-agent-mcp.md, "Optional local resume adapter"). The W2 one-permit fence that stops a native wake and a resume wake both starting a turn (build-plan-w2 slice 3) is not wired into delivery. The MCP offer path does not record which session asked. Wiring it now would either do nothing (no command) or spend quota without the fence. It stays an opt-in building block.

## Prior art

- Claude Code MCP Tasks: the client follows a task and starts a turn when the session is idle. Dalan already uses it through `dalan_delegate`.
- Codex app-server and T3 accept an outside wake; Dalan's T3 route uses it. Copilot, Cursor, Codex cloud, Devin and Jules poll.
- Email and notification inboxes: unread items show at the next visit; a notification is sent once per item, while the inbox stays complete. That is the split chosen here: `--notice` is the once-only notification and `dalan_inbox` is the complete list.

## Expect it to work because

The likeliest wrong assumption is that a new session can see a job from an earlier one. The receipt is written to the bridge home, not to the session, and `--all` reads every receipt in the home (`src/receipt-index.mjs#function producerReceipts`). The test `scripts/result-return-e2e.mjs` proves it end to end against a real bridge: it submits under session A, finishes the job, then starts new processes as session B. The new session gets the notice once, a second session start gets none, three concurrent session starts name each job in exactly one notice, a job already read or already listed is not announced, the Claude Code hook script shows the line once, `dalan_inbox` over MCP stdio lists the job unread, `dalan_result` reads it, and after that neither the tool nor the notice lists it.

## Wake on result (off by default)

Off by default; each owner opts in. Set up once, then turn it on:

```sh
dalan wake policy --zone America/Chicago --quiet 22:00-07:00   # your IANA time zone; --quiet is optional
dalan wake pair --isolation isolated-account                    # or same-uid
```

Then add `mcp__plugin_dalan_dalan__dalan_work_recover` to `permissions.allow` in `~/.claude/settings.json` and run `dalan wake on`. Until you run it, nothing wakes and every result waits in the inbox.


`dalan wake on` turns the resume adapter on for Claude Code. A job submitted from a Claude Code session then carries the route `resume:claude:<session-id>` (`return_to` on `dalan_submit` and `dalan_work_offer` sets or clears it). The session id is `CLAUDE_CODE_SESSION_ID` when the MCP server has it, else the session the `SessionStart` hook recorded for that Claude Code process. When the job finishes, the bridge inspects the session: still running, unknown or not resumable keeps the wake pending; the process has exited and its transcript exists, so the paired installation's runner runs `dalan resume-run`, which starts `claude --resume <id> -p <message>` in the recorded folder with the session's own HOME (and `CLAUDE_CONFIG_DIR` only if the session named one), and reports delivered only after the transcript shows a new user record carrying the effect id. The runner signs a `turn_started` receipt for the bridge. No receipt in 25 seconds is recorded as uncertain and is never sent again. Only a transcript positively known to have existed and now gone ends the wake; the result stays in the inbox either way.

One wake per result: the resume send and a native `dalan_delegate` follower reserve through the W2 ledger (`src/w2-effects.mjs`), which keeps one effect per occurrence; the loser does nothing. Caps default to 2 wakes per chain of jobs (counted over the whole chain, with no time window), and 4 per binding (a session or a T3 thread) and 8 per owner per rolling 24 hours, the v3:476 proposed defaults; the owner's sealed policy sets its own (`dalan wake policy --max-per-chain N --max-per-binding-24h N --max-per-owner-24h N`), and the ledger reads them in the reservation transaction (an uncertain send counts). Over a cap the job's delivery says so and the result waits in the inbox. A T3 result or worker question starts a turn in the requester's thread, so the T3 destination takes the same gate (`claimThread` in `src/w2-wake-service.mjs`) on the binding `t3:<thread>`. A wake is delivery evidence only: it never marks a result consumed or decided.

The resumed turn runs non-interactively, so a tool that needs approval is denied. Dalan never grants a permission: `dalan wake on` and each wake read the owner's Claude Code settings files (user, the session's project when its folder is trusted, and managed settings) and refuse unless they already allow the tool the wake prompt names, `mcp__<server>__dalan_work_recover` (`resume_tools_not_permitted`; `resume_tool_server_unknown` when no Dalan server or plugin is enabled). The refusal names the exact rule, for the plugin `mcp__plugin_dalan_dalan__dalan_work_recover`. A managed policyHelper or a macOS managed-preferences plist cannot be read, so the qualification names it as unverified. A woken turn that reads nothing for that request within 10 minutes leaves `resume_no_fetch` on its wake, and wakes stop until the owner runs `dalan wake on` again.

## Not built

- A wake for a session that is still open, other than through `dalan_delegate`. The wake below only resumes a session whose process has exited.
- A wake for clients other than Claude Code. The resume adapter takes one command per harness; only `claude` ships.
- Notices for open questions. `dalan_inbox` lists them; `--notice` announces finished and cancelled jobs, and unread messages that agents wrote with `notify_owner` and that reached no chat thread.
- The V3 attention caps per chain, binding and owner per 24 hours. One notice per job, batched per session start, is the cap here.
- Hooks for clients other than Claude Code. The docs show the command to run at session start.
