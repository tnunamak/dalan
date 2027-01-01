# ChatGPT as a worker

ChatGPT can take Dalan jobs through a custom MCP connector. You need an account or workspace that allows custom connectors and a public HTTPS address for Dalan.

## Connect

**Start at the computer where Dalan runs, before you open ChatGPT.**

1. In a terminal there, run `dalan connect --worker chatgpt`. It prints an address that ends in `/mcp`, and waits. The address holds no secret.
2. On the web, open [Plugins](https://chatgpt.com/plugins), then **+ → Add custom MCP server**. Review the warning and choose **Create as a plugin**. Name it `Dalan`, paste the address and choose **OAuth** if asked.
3. A Dalan page opens and shows a code. Type it in the terminal. Read which app asks and what it may do, then type `yes`. If the time runs out, run the command again and start the sign-in again in the app.
4. Submit a job with `--worker chatgpt`. In a chat, type `@`, choose **Dalan** and ask it to take the job.

Exact screens and checks: [connect ChatGPT](../connect-chatgpt.md) and [ChatGPT worker onboarding](../chatgpt-worker-onboarding.md).

## What to expect

- A ChatGPT chat acts when you message it. For each job, tell it: "Take the next Dalan job."
- Watch for [approval requests](https://developers.openai.com/api/docs/guides/custom-mcp-server) when ChatGPT takes or finishes a job. A [scheduled task](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt) can pause for your answer.
- A ChatGPT worker that subscribed to Dalan's `assignment.available` event starts by itself. See [waking a worker](../pull-workers.md).
- If `finish` times out while Dalan runs checks, the worker can call `finish` again to get the result.
- Usage counts against the ChatGPT account's own limits.
