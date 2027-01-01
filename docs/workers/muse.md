# Muse as a worker

Muse, Meta's hosted agent, can claim Dalan jobs through a remote MCP server. It needs a Muse account, in a country where Meta offers Muse, and a bridge with a public HTTPS address.

## Connect

1. On the bridge computer: `dalan connect start --worker muse`. If you did not install with `--worker muse`, run `dalan worker add muse` first and restart the service as it prints; `connect start` refuses a name that is not a configured worker.
2. Ask in a chat, "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan. Ask me for the URL in a form." Put the [private link](../whole-repositories.md#connect) only in the form. Press **Connect** on the card. If Muse is waiting for you, tell it you filled in the form.
3. Compare the code on Dalan's sign-in page with `dalan connect pending`. Only if it matches, run `dalan connect approve CODE --worker muse` with that code. [If the ten minutes run out](../whole-repositories.md#connect).
4. Submit a job with `--worker muse`, and ask Muse to claim and finish that request ID.
5. For later jobs, you can [let Muse check by itself](#let-muse-check-by-itself).

Full walk-through, from Codex CLI as the requester: [Codex CLI to Muse](../codex-to-muse.md).

## Let Muse check by itself

For an optional schedule, use the text from `dalan connect approve` or print it again:

```sh
dalan worker prompt muse --for muse
```

Paste the schedule once into the chat where you connected Dalan. It asks Muse to check every 15 minutes and tell you when the first check runs. Look for that reply. After that, Muse stays quiet when there is no job.

- **Waiting time.** A job can wait until the next check. A check can run late or pause if you use up your allowance. For an immediate request, say "Take the next Dalan job."
- **Cost.** Each check uses some of your Muse allowance even when there is no job.
- **Permission.** Look in that chat for Dalan activity or an approval request. Muse may ask again for a different action. Work waits until you approve it. [Connector settings](https://www.meta.com/help/superintelligence/1687253048996149/).
- **Stop.** Tell Muse "Stop checking for Dalan jobs". The [recurring task](https://www.meta.com/help/superintelligence/1484325780075655/) continues until you cancel it.

## What to expect

- If a job stays queued, check the chat for an unanswered request or a refusal. [Troubleshooting](../cookbook/08-troubleshooting.md#a-job-nobody-picks-up).
- Give Muse a clear goal and say what to return, including [the output of any tests](../features/reading-results.md#test-output).
- If a run ends before its job is done, the job normally goes back to the queue, and a later run can continue from the progress saved in Dalan. If Dalan cannot tell whether the old run still acts, the job waits until that is settled. The earlier chat, and work that was not saved in Dalan, may be lost.
