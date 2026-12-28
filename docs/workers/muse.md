# Muse as a worker

Muse, Meta's hosted agent, can claim Dalan jobs through a remote MCP server. It needs a Muse account, in a country where Meta offers Muse, and a bridge with a public HTTPS address.

## Connect

1. On the bridge computer: `dalan connect start --worker muse`. If you did not install with `--worker muse`, run `dalan worker add muse` first and restart the service as it prints; `connect start` refuses a name that is not a configured worker.
2. Ask Muse in the chat: "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan. Ask me for the URL in a form." Put the full private connector URL in the form, not in the chat. Tell Muse that you are done, then press Connect on the card. Muse's callback is `https://agent.meta.ai/api/hatch/oauth/callback`.
3. On the bridge computer, compare the code with `dalan connect pending`, then `dalan connect approve CODE --worker muse`.
4. Submit a job with `--worker muse`, and ask Muse to claim and finish that request ID.
5. To stop asking for each job, paste the text that `connect approve` printed into Muse, once. See [let Muse check by itself](#let-muse-check-by-itself).

Full walk-through, from Codex CLI as the requester: [Codex CLI to Muse](../codex-to-muse.md).

## Let Muse check by itself

`dalan connect approve` prints a text for Muse. To print it again:

```sh
dalan worker prompt muse --for muse
```

Paste it into Muse once. It asks Muse for a recurring task that checks for Dalan jobs every 15 minutes, takes one job in each run, finishes it, and stays silent when there is no job.

- **Waiting time.** A single job usually waits up to about 15 minutes. It can take longer: each check takes one job, and a late check or a question from Muse adds to it.
- **Cost.** Each check uses some of your Muse allowance, also when there is no job.
- **Permission.** If Muse asks you to allow something, jobs wait until you do. Meta says that Muse does not take many important actions without your approval by default, and that you can change this in Settings ([Connectors](https://www.meta.com/help/superintelligence/1687253048996149/)).
- **Stop.** Tell Muse "Stop checking for Dalan jobs", or tap the Assistant icon, then Upcoming. The task has no end date: Meta says recurring tasks continue until you cancel them ([Muse help](https://www.meta.com/help/superintelligence/1484325780075655/)).

## What to expect

- For a shorter wait than 15 minutes, Muse needs a wake hook on its side that checks the worker's signal URL (`dalan connect signal-token --worker muse`) and starts a run when work is waiting. See [waking a worker](../pull-workers.md).
- Give Muse whole jobs, also long ones. Do not tell it to stop after some minutes: it then hands longer jobs back unfinished.
- If a run ends before its job is done, the job normally goes back to the queue, and a later run can continue from the progress saved in Dalan. If Dalan cannot tell whether the old run still acts, the job waits until that is settled. The earlier chat, and work that was not saved in Dalan, may be lost.
