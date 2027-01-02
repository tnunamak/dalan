# Muse as a worker

Muse, Meta's hosted agent, can claim Dalan jobs through a remote MCP server. It needs a Muse account, in a country where Meta offers Muse, and a bridge with a public HTTPS address.

## Connect

**Start at the computer where Dalan runs, before you open Muse.**

1. In a terminal there, run `dalan connect --worker muse`. It prints an address that ends in `/mcp`, and waits. The address is no secret; the code of step 3 is one.
2. In a Muse chat, ask: "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan. The address is ADDRESS", with the printed address in place of `ADDRESS`. Press **Connect** on the card.
3. A Dalan page opens and shows a code. Type it in the terminal. Read which app asks and what it may do, then type `yes`. If the time runs out, run the command again and start the sign-in again in the app. You have ten minutes.
4. Let it read a repository: `dalan worker allow muse OWNER/REPO`.
5. Submit a job with `--worker muse`, and ask Muse to claim and finish that request ID.
6. So that you don't have to ask for each job, [let Muse check by itself](#let-muse-check-by-itself).

Full walk-through, from Codex CLI as the requester: [Codex CLI to Muse](../codex-to-muse.md).

**A second Muse account?** Run `dalan connect --worker muse-two`, or any other name. Each account gets its own worker with its own repositories and its own text to paste, and `dalan connect revoke NAME` removes one without the others.

**Not at the computer?** See [connect from your phone](README.md#connect-from-your-phone).

## Let Muse check by itself

The command prints a text for Muse. To print it again:

```sh
dalan worker prompt muse --for muse
```

Paste it once into the chat where you connected Dalan. It asks Muse to check every 15 minutes and tell you when the first check runs. Look for that reply. After that, Muse stays quiet when there is no job.

- **Waiting time.** A job can wait until the next check. A check can run late or pause if you use up your allowance. For an immediate request, say "Take the next Dalan job."
- **Cost.** Each check uses some of your Muse allowance even when there is no job.
- **Permission.** Look in that chat for Dalan activity or an approval request. Muse may ask again for a different action. Work waits until you approve it. [Connector settings](https://www.meta.com/help/superintelligence/1687253048996149/).
- **Stop.** Tell Muse "Stop checking for Dalan jobs". The [recurring task](https://www.meta.com/help/superintelligence/1484325780075655/) continues until you cancel it.

## What to expect

- If a job stays queued, check the chat for an unanswered request or a refusal. [Troubleshooting](../cookbook/08-troubleshooting.md#a-job-nobody-picks-up).
- Give Muse a clear goal and say what to return, including [the output of any tests](../features/reading-results.md#test-output).
- If a run ends before its job is done, the job normally goes back to the queue, and a later run can continue from the progress saved in Dalan. If Dalan cannot tell whether the old run still acts, the job waits until that is settled. The earlier chat, and work that was not saved in Dalan, may be lost.
