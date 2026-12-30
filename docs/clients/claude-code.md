# Claude Code as the requester

Claude Code gets every Dalan feature. It can delegate in the background and is told when the job finishes, and it can run the `dalan` CLI for the rest.

## Connect

```sh
claude plugin install dalan --marketplace tnunamak/dalan
```

For an installed service, you can instead [register a local plugin that follows Dalan updates](../service-setup.md#keep-the-local-plugin-up-to-date) with `dalan service plugins on`. Use only one Dalan entry.

Start a new session after it. The plugin finds the Dalan service you installed; you set nothing else. It brings Dalan's tools, a `dalan:dalan` subagent and a skill. When you open a repository that one of your workers may use, and that worker is there, it tells Claude Code so, and Claude Code hands out whole tasks by itself. Small edits stay with Claude Code. The command needs Claude Code 2.1.292 or newer. To take it out: `claude plugin uninstall dalan`.

**A newer plugin.** Since 0.9.148 the plugin carries Dalan's own version. After a Dalan update, run `claude plugin marketplace update dalan`, then `claude plugin update dalan@dalan`, and start a new session.

**Only the tools, without delegation by itself.** Add Dalan's local MCP server for every project:

```sh
claude mcp add --scope user dalan -- "$(command -v dalan)" mcp
```

For a `dalan try` bridge, add `--env DALAN_HOME=HOME_OF_THE_TRIAL` before `--`. Check it with `/mcp` in a Claude Code session. Do not keep both the plugin and this entry: Claude Code would see each tool twice.

See the [plugin notes](../../integrations/harnesses/claude/README.md).

## Delegate and get the result

With the plugin, ask for what you want, for example: "Make this library work in German, French, Spanish and Italian too. Each language gets its own grammar rules, a test file with at least 250 words, and a page in the docs." To choose the worker yourself, say so: "Use Dalan to have assistant review src/session.js for missed error paths, then show me its report."

- **In the background (push).** On Claude Code 2.1.332 or newer, Claude uses `dalan_delegate`. [The short list](../local-agent-mcp.md#the-short-list) does not show that tool: use the plugin, or add `--env DALAN_TOOLS=full` before `--` in the command above. The job appears in `/tasks`, and Claude starts a turn with the result when it finishes. Pressing `x` on the task cancels it only before a worker takes it; once taken, ask Claude to withdraw it with `dalan_cancel` — the worker may still finish computing.
- **In the foreground (wait).** Claude uses `dalan_submit`, then `dalan_wait` until the job stops, then `dalan_result`.

When the worker asks a question, Claude shows it to you and sends your answer with `dalan_answer`, giving the job's `id`, the returned `question_id` and your reply as `text`. It should not invent an answer. The plugin's own `dalan:dalan` agent instead sends with `dalan_work_offer` and answers with `dalan_work_answer`.

## Wake on result (optional, off by default)

Off by default; each owner opts in. Set up once, then turn it on:

```sh
dalan wake policy --zone America/Chicago --quiet 22:00-07:00   # your IANA time zone; --quiet is optional
dalan wake pair --isolation isolated-account                    # or same-uid
```

`dalan wake policy` changes only the settings you name: a flag you leave out keeps its current value, so running it again with only `--zone` leaves your quiet hours and presence setting as they are. `--zone` is needed the first time, before any policy exists. To clear quiet hours, run it with `--quiet ''`; to turn the presence requirement off, run it with `--no-presence-required`.

`dalan wake on` also needs a passing W2.4 run recorded for each of `host_receipt`, `installation` and `quiet_hours`: run `dalan wake w24 record PART --evidence REF` for each part, where REF names the run (`dalan wake w24 status` shows each record and whether it counts; a record counts only on the release it was made on, so record each part again after an upgrade). Then add `mcp__plugin_dalan_dalan__dalan_work_recover` to `permissions.allow` in `~/.claude/settings.json` (see below) and run `dalan wake on`. Until you run it, nothing wakes and every result waits in the inbox.


If you close Claude Code before a job finishes, the result waits in your inbox. To have Dalan reopen that conversation once with the result instead, run:

```sh
dalan wake on
```

A job handed over from a session then resumes that session after it has ended, with a short message naming the job. It never resumes a session that is still open, and by default never more than 2 times per chain of jobs, and 4 per session and 8 in all per 24 hours. To set your own caps, add `--max-per-chain N`, `--max-per-binding-24h N` or `--max-per-owner-24h N` to `dalan wake policy` (positive whole numbers; a cap you leave out keeps its current value, or its default if you never set it), for example `dalan wake policy --max-per-chain 3`. A result or question sent to a T3 thread starts a turn there, so it is a wake too: it is sent only while `dalan wake on` is set (`--clarify` for questions), outside quiet hours and under the same caps (per thread); a refused send stays in the inbox. A job submitted before `dalan wake on` is refused with `binding_disabled` (it stays in the inbox, shown as `inbox_only:binding_disabled`), so resubmit it after you turn the switch on. The result stays in the inbox either way, and a wake never marks it as read or decided. Pass `return_to: "none"` on a job to opt that job out; a `dalan_submit` cannot wait, so also name the `owner-digest` consumer and read the result with `dalan_result` or `dalan get` (once the reachability check is on, without it the job is refused as `consumer_unreachable`; `dalan_work_offer` names its own subagent and is unaffected). Turn it off with `dalan wake off`; `dalan wake status --json` shows the switch and the last wakes.

The resumed turn runs without a terminal, so your settings must already allow the tool the wake names: add `mcp__plugin_dalan_dalan__dalan_work_recover` (or, for a server you added yourself, `mcp__<name>__dalan_work_recover`) to `permissions.allow` in `~/.claude/settings.json`. Without it `dalan wake on` and each wake refuse with `resume_tools_not_permitted`, and the result waits in the inbox. Dalan finds the session from `CLAUDE_CODE_SESSION_ID` in the MCP server's environment, and from the Dalan plugin's start-of-session hook when that is missing.

Wake counts only settings you own. Enable the Dalan plugin, or add the Dalan server, at user scope (`~/.claude/settings.json`, `claude mcp add --scope user`), and put the allow rule there too. Turning Dalan on or granting the tool only in a project's `.claude/settings.json`, `.claude/settings.local.json` or `.mcp.json` does not count, and the wake refuses with `resume_tools_not_permitted`. A project server whose name matches or looks like the Dalan server refuses with `resume_tool_server_unknown`.

The resumed turn calls `dalan_work_recover`, which [the short list](../local-agent-mcp.md#the-short-list) does not show, so Dalan starts that turn with the full list. Do not add `DALAN_TOOLS=short` to this entry if you use wake: a setting in the entry wins.

Notes and worker messages are MCP tools too: `dalan_note`, `dalan_tell`, `dalan_untell` ([messages](../features/messaging.md)).

## The rest, through the CLI

Claude Code can run these in its shell: `dalan submit --tool FILE` ([host tools](../features/host-tools.md)), `dalan apply` and `dalan materialize` ([pull requests](../features/publish-pr.md)).

Full tool reference: [local MCP tools](../local-agent-mcp.md). All clients: [requester matrix](README.md).
