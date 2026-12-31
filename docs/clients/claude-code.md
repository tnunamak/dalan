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

## When something waits for Claude

A finished job, a question or a message from a remote agent reaches the session that it belongs to. By default Claude hears of it at its next turn. Allow Dalan to start a turn, and it hears of it at once:

```sh
dalan wake on
```

- **While Claude works**, it reads the line after the running tool call and then goes on with its task.
- **While the session rests**, Claude starts a turn.
- **After you closed the session**, Dalan carries it on in the background. `claude agents` shows it. What needs your permission waits there for you.

This needs the Dalan plugin: its hook waits at a pipe and starts the turn. Dalan passes no flag that widens a permission. Each start uses your plan: at most 20 a day for one session and 100 in all. `dalan wake off` ends it. More: [questions and messages](../features/messaging.md#a-remote-agent-writes-to-you).

Without the plugin, let Claude run `dalan listen` as a background command. It ends when something waits, and Claude goes on by itself.

To let one job start nothing, pass `return_to: "none"` on it.

The older `dalan wake on --harness claude`, with `dalan wake pair` and its recorded test runs, still works where it is set up. It refuses while the switch above is on.

Notes and worker messages are MCP tools too: `dalan_note`, `dalan_tell`, `dalan_untell` ([messages](../features/messaging.md)).

## The rest, through the CLI

Claude Code can run these in its shell: `dalan submit --tool FILE` ([host tools](../features/host-tools.md)), `dalan apply` and `dalan materialize` ([pull requests](../features/publish-pr.md)).

Full tool reference: [local MCP tools](../local-agent-mcp.md). All clients: [requester matrix](README.md).
