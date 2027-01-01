# ChatGPT as a worker

ChatGPT can take Dalan jobs through a custom MCP connector. You need an account or workspace that allows custom connectors and a public HTTPS address for Dalan.

## Connect

1. On the bridge computer: `dalan connect start --worker chatgpt`. If you did not install with `--worker chatgpt`, run `dalan worker add chatgpt` first and restart the service as it prints; `connect start` refuses a name that is not a configured worker.
2. On the web, open [Plugins](https://chatgpt.com/plugins), then **+ → Add custom MCP server**. Review the warning and choose **Create as a plugin**. Name it `Dalan`, paste the [private link](../whole-repositories.md#connect) and choose **OAuth** if asked.
3. Compare the code on Dalan's sign-in page with `dalan connect pending`. Only if it matches, run `dalan connect approve CODE --worker chatgpt` with that code. [If the ten minutes run out](../whole-repositories.md#connect).
4. Submit a job with `--worker chatgpt`. In a chat, type `@`, choose **Dalan** and ask it to take the job.

Exact screens and checks: [connect ChatGPT](../connect-chatgpt.md) and [ChatGPT worker onboarding](../chatgpt-worker-onboarding.md).

## What to expect

- A ChatGPT chat acts when you message it. For each job, tell it: "Take the next Dalan job."
- Watch for [approval requests](https://developers.openai.com/api/docs/guides/custom-mcp-server) when ChatGPT takes or finishes a job. A [scheduled task](https://help.openai.com/en/articles/10291617-scheduled-tasks-in-chatgpt) can pause for your answer.
- A ChatGPT worker that subscribed to Dalan's `assignment.available` event starts by itself. See [waking a worker](../pull-workers.md).
- If `finish` times out while Dalan runs checks, the worker can call `finish` again to get the result.
- Usage counts against the ChatGPT account's own limits.
