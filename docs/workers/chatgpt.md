# ChatGPT as a worker

ChatGPT can claim Dalan jobs through a custom MCP connector. It works with a personal plan, and needs a bridge with a public HTTPS address.

## Connect

1. On the bridge computer: `dalan connect start --worker chatgpt`. If you did not install with `--worker chatgpt`, run `dalan worker add chatgpt` first and restart the service as it prints; `connect start` refuses a name that is not a configured worker.
2. In ChatGPT on the web, open Plugins, then +, then Add custom MCP server, and paste the full private connector URL. ChatGPT registers itself and opens the Dalan sign-in page.
3. On the bridge computer, compare the code with `dalan connect pending`, then `dalan connect approve CODE --worker chatgpt`.
4. Submit a job with `--worker chatgpt`, and in a ChatGPT chat with the connector turned on, ask it to claim and finish that request ID.

Exact screens and checks: [connect ChatGPT](../connect-chatgpt.md) and [ChatGPT worker onboarding](../chatgpt-worker-onboarding.md).

## What to expect

- A ChatGPT chat acts when you message it. For each job, tell it: "Take the next Dalan job."
- Do not rely on a ChatGPT scheduled task to take jobs. By default ChatGPT asks you before a connector writes ([custom MCP servers](https://developers.openai.com/api/docs/guides/custom-mcp-server)), and a scheduled task that needs approval pauses until you review it ([scheduled tasks](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt)). Taking and finishing a job are writes. Paid plans can run a task at most once an hour, and Free once a day.
- A ChatGPT worker that subscribed to Dalan's `assignment.available` event starts by itself. See [waking a worker](../pull-workers.md).
- ChatGPT ends a single tool call after about 60 seconds. If `finish` times out while Dalan runs checks, the worker calls `finish` again and gets the same result.
- Usage counts against the ChatGPT account's own limits.
