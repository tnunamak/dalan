# Claude as a worker

[Claude Duet](https://claude.com/product/claude-duet), Anthropic's cloud agent, or a Claude chat on claude.ai, or in the Claude desktop and mobile apps, can claim Dalan jobs through a custom connector. It needs a Claude plan that allows custom connectors and a bridge with a public HTTPS address.

## Connect

**Start at the computer where Dalan runs, before you open Claude.**

1. In a terminal there, run `dalan connect --worker claude`. It prints an address that ends in `/mcp`, and waits. The address holds no secret.
2. In Claude, open Customize, then Connectors, then add a custom connector with that address. Claude registers itself and opens the Dalan sign-in page. Its callback is `https://claude.ai/api/mcp/auth_callback`.
3. The page shows a code. Type it in the terminal. Read which app asks and what it may do, then type `yes`. If the time runs out, run the command again and start the sign-in again in the app.
4. Submit a job with `--worker claude`. In a chat with the connector turned on, ask Claude to claim and finish that request ID.

Exact steps, including plans managed by an organization: [Claude worker onboarding](../claude-worker-onboarding.md).

## What to expect

- A Claude chat acts only while you message it. It does not poll in the background, so queued work waits until you open a chat.
- Claude Duet can look for jobs by itself: ask it for a scheduled task that takes the next Dalan job, for example every hour. Send it a message at least once a week, or the schedule pauses.
- Claude ends a single tool call after about 240 seconds.
- A chat ends its turn the first time `list_pending` comes back empty. To let it wait a little for work instead, set `"pending_wait": true` (or `{"max_wait_ms": N}`, at most 45000) on the worker's entry in the bridge's worker configuration, next to `finish_handoff`. The chat then passes `wait_ms` and `free_slots` to `list_pending`; the bridge answers as soon as work is queued, or at the cap with an empty list and `waited_ms`. The wait holds no claim, lane or slot.
- An empty reply after a wait means the chat should end its turn. On a later turn it polls again after a short random pause, and keeps its total waiting in one turn within a small budget, such as two waits. When a finish held the chat for its `finish_handoff` wait and no job came, the next `list_pending` within a minute that would wait answers at once instead. A call answered at once for another reason, such as no free slot, leaves that for the next one.
- Usage counts against the Claude plan of the account that owns the chat.
- Claude Code is a different worker type; see [self-hosted workers](self-hosted.md).
