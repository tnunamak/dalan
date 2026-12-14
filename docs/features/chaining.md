# Chain jobs

Most work is more than one job: investigate, then fix, then review. Dalan gives you two ways to link a job to an earlier one.

| You want | Use | Worker |
|---|---|---|
| The next step from the same worker, which keeps its context where the client allows | `dalan offer` then `dalan follow`, or `dalan_work_offer` then `dalan_work_follow` | The same worker |
| A new job that records which finished job it builds on | `dalan submit --follows PRIOR_ID`, or `dalan_submit` with `follows` | Any worker |
| To replace a job's brief because it was wrong | `dalan correct PRIOR_ID`, or `dalan_correct` | Any worker; the old result can no longer be accepted |

Dalan does not copy one job's result into the next job. Put what the next job needs in its brief, or point it at a commit or pull request the earlier job produced. Dalan does not start the next job by itself when the first one finishes; your agent or script submits it after reading the result.

## Example: investigate, then fix, from an MCP agent

Ask your agent to do this, or call the tools yourself:

1. `dalan_work_offer` with the first assignment. Save the `subagent_id` and `request_id` it returns.
2. `dalan_wait` with that `request_id`, then `dalan_result` to read the findings.
3. `dalan_work_follow` with the same `subagent_id`, `prior_request_id` set to the first `request_id`, and a new assignment whose brief quotes the findings it needs.

From a shell, the same chain is:

```sh
dalan offer --file investigate.json --context-file notes.md --worker assistant --execution none --json
dalan wait REQUEST_ID
dalan follow SUBAGENT_ID REQUEST_ID --request-id fix-login-2 --brief "Fix the cause you found in the login timeout. Change only src/session.js." --json
```

`offer` needs one local text file as context (`--context-file`), relative to your configured requester folder. Give each follow-up its own request ID. If a reply is lost, look up that exact request ID with `dalan get` before you retry.

## Example: link any later job

```sh
dalan submit --worker reviewer --follows fix-login-2 --brief "Review the patch from job fix-login-2 at commit abc1234 for missed error paths."
```

The predecessor must be a finished job from this bridge home. `dalan get` on the new job shows the link under `follows`.

