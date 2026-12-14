# Dalan cookbook

Task-shaped recipes for common Dalan work. Each page assumes a running bridge and a connected worker; the [README quickstart](../../README.md) covers that setup. Replace `WORKER` with your worker's name and `REQUEST_ID` with the ID that `dalan submit` prints.

For your first repository assignment, see [pin one file and inspect the sealed patch](../manual-setup.md#first-pinned-repository-job).

1. [Delegate a task and wait for the result](01-delegate-and-wait.md)
2. [Delegate, keep working, and collect the result later](02-delegate-and-collect-later.md)
3. [Answer a worker's question during a job](03-answer-a-worker-question.md)
4. [Let a worker call a tool on your own computer](04-host-tool.md)
5. [Chain two tasks: the second uses the first one's result](05-chain-two-tasks.md)
6. [Send a message or correction to a running job](06-message-a-running-job.md)
7. [Publish a finished result as a pull request](07-publish-a-pull-request.md)
8. [Troubleshooting: a job nobody picks up, a refused job, a worker that stops](08-troubleshooting.md)

Command help for anything here: `dalan help --all`. The full reference is [docs/usage.md](../usage.md).