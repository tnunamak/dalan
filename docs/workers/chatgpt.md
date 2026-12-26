# ChatGPT as a worker

ChatGPT can claim Dalan jobs through a custom MCP connector. It needs a ChatGPT account that can add a custom MCP server, and a bridge with a public HTTPS address. OpenAI's [help page](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) names Business, Enterprise and Edu (read on December 25, 2026). The bridge measured below uses a personal plan, which OpenAI's page does not mention, so another personal plan may differ.

## Connect

1. On the bridge computer: `dalan connect start --worker chatgpt`. If you did not install with `--worker chatgpt`, run `dalan worker add chatgpt` first and restart the service as it prints; `connect start` refuses a name that is not a configured worker.
2. In ChatGPT on the web, open Plugins, then +, then Add custom MCP server, and paste the full private connector URL. ChatGPT registers itself and opens the Dalan sign-in page.
3. On the bridge computer, compare the code with `dalan connect pending`, then `dalan connect approve CODE --worker chatgpt`.
4. Submit a job with `--worker chatgpt`, and in a ChatGPT chat with the connector turned on, ask it to claim and finish that request ID.

Exact screens and checks: [connect ChatGPT](../connect-chatgpt.md) and [ChatGPT worker onboarding](../chatgpt-worker-onboarding.md).

## What to expect

- A ChatGPT chat acts when you message it. For each job, tell it: "Take the next Dalan job."
- Do not rely on a ChatGPT scheduled task to take jobs. By default ChatGPT asks you before a connector writes ([custom MCP servers](https://developers.openai.com/api/docs/guides/custom-mcp-server)), and a scheduled task that needs approval pauses until you review it ([scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)). Taking and finishing a job are writes. Paid plans can run a task at most once an hour, and Free once a day.
- A ChatGPT worker that subscribed to Dalan's `assignment.available` event starts by itself. This works on the bridge measured below. It is not tested on a new account; see [waking a worker](../pull-workers.md).
- ChatGPT ends a single tool call after about 60 seconds. If `finish` times out while Dalan runs checks, the worker calls `finish` again and gets the same result.
- Usage counts against the ChatGPT account's own limits.

## Field notes from one bridge

The rest of this page records how this worker behaved on one long-running bridge, for operators sizing work. Your numbers will differ.

### What it is
This worker runs in ChatGPT. The [manual onboarding](../chatgpt-worker-onboarding.md) proves one text job, not unattended service.
### Unattended settings
The client refreshes OAuth and, if subscribed, independently renews Events before `refreshBefore`. The documented smoke uses read-only scope, executor `none`, no repo or T3 grant.
unknown: repo grants, capabilities, other executor modes and provider limits. Wake mode and measured capacity are below.
### How a run starts
The bridge sends an OpenAI MCP Events webhook (`assignment.available`) to this worker's subscription when a job is queued, and re-sends it at most every 90 s while work waits, backing off to every 20 min once a job has waited 2 h. A new job always gets its own prompt wake; the back-off applies only to jobs that already waited 2 h. `finish_handoff` (`max_jobs` 8, `on_poll`) hands the next queued jobs in the `finish` reply, so a busy worker refills its lanes without a new wake. Pull stays the authority: a wake only starts a run that calls `list_pending` and `claim`.
### Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events; `dalan metrics` shows the same pickup figures per worker (`pickup24h/NAME`, `waited24h/NAME`).
- Peak of 8 jobs held at once.
- 11,261 claims of 10,294 jobs; 10,226 completed and 3,439 blocked reports.
- Pickup from queued to first claim: p50 38 s, p90 13 min; 76% within the 180 s pickup budget.
- 980 claims (8.7%) ended because the lease expired and the job went back to the queue.
- ChatGPT ends a held tool call after about 60 s (error 424). A `finish` that waits for the bridge's automatic test run can outlast that. The test run continues; the worker should call `finish` again, and the next `finish` uses that run's result instead of starting another.
### Who can change it
The account holder handles the worker's ChatGPT sign-in and vendor settings; the authorized bridge operator controls the Dalan profile, connection approval, grants and configured limits.
### How to check
Use `dalan connect list` (`revoked_at: null` for intended built-in connection), `dalan worker list NAME --json` (intended repo grants), and `dalan get REQUEST_ID --json` (actual worker/executor). In `dalan status --json`, require fresh `last_worker_call_at`/`last_list_pending_at` at intended cadence, no `stale_claims`, and pickup when eligible with capacity (`claimed_outer_count`, `max_claimed_outer_assignments`, `queue_classes`). A 401 or `connection_inactive` fails sign-in; event 2xx alone is not pickup.
### Known faults
unknown: independently verified unattended round trip after the requester stopped. Treat a manual smoke, event 2xx or queue labels as evidence of only the step they observed.
Source: [onboarding](../chatgpt-worker-onboarding.md), [liveness](../connection-longevity.md), [operations](../operations.md#use).
