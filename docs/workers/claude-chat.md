# Claude as a worker

[Claude Duet](https://claude.com/product/claude-duet), Anthropic's cloud agent, or a Claude chat on claude.ai, or in the Claude desktop and mobile apps, can claim Dalan jobs through a custom connector. It needs a Claude plan that allows custom connectors and a bridge with a public HTTPS address.

## Connect

1. On the bridge computer: `dalan connect start --worker claude`.
2. In Claude, open Customize, then Connectors, then add a custom connector with the full private connector URL. Claude registers itself and opens the Dalan sign-in page. Its callback is `https://claude.ai/api/mcp/auth_callback`.
3. On the bridge computer, compare the code with `dalan connect pending`, then `dalan connect approve CODE --worker claude`.
4. Submit a job with `--worker claude`. In a chat with the connector turned on, ask Claude to claim and finish that request ID.

Exact steps, including plans managed by an organization: [Claude worker onboarding](../claude-worker-onboarding.md).

## What to expect

- A Claude chat acts only while you message it. It does not poll in the background, so queued work waits until you open a chat.
- Claude Duet can look for jobs by itself: ask it for a scheduled task that takes the next Dalan job. On one bridge it runs every hour and does one job at a time. There, the schedule paused after about a week without a message from the account holder.
- Claude ends a single tool call after about 240 seconds.
- A chat ends its turn the first time `list_pending` comes back empty. To let it wait a little for work instead, set `"pending_wait": true` (or `{"max_wait_ms": N}`, at most 45000) on the worker's entry in the bridge's worker configuration, next to `finish_handoff`. The chat then passes `wait_ms` and `free_slots` to `list_pending`; the bridge answers as soon as work is queued, or at the cap with an empty list and `waited_ms`. The wait holds no claim, lane or slot.
- An empty reply after a wait means the chat should end its turn. On a later turn it polls again after a short random pause, and keeps its total waiting in one turn within a small budget, such as two waits. When a finish held the chat for its `finish_handoff` wait and no job came, the next `list_pending` within a minute that would wait answers at once instead. A call answered at once for another reason, such as no free slot, leaves that for the next one.
- Usage counts against the Claude plan of the account that owns the chat.
- Claude Code is a different worker type; see [self-hosted workers](self-hosted.md).

## Field notes from one bridge

The rest of this page records how this worker behaved on one long-running bridge, for operators sizing work. Your numbers will differ.

### What it is
A claude.ai chat connected to the bridge as a remote MCP custom connector (see [Claude worker onboarding](../claude-worker-onboarding.md)). In the week measured below, it worked only while a person kept a chat open and asked it to take work.
### How a run starts
A person opens the chat and asks it to call `list_pending` and `claim`. Push delivery and scheduled wake are not available, so the bridge cannot start it. Queued work for this worker waits until someone opens a chat.
### Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events.
- One job at a time (`finish_handoff.max_jobs` 1).
- 14 jobs claimed across both profiles, all completed; no lease expiries.
- Pickup from queued to first claim: p50 6 to 90 min, depending on when a chat was opened; 11% to 20% within the 180 s pickup budget.
- claude.ai ends a held tool call after about 240 s.
- The chat uses the account holder's Claude plan quota. Route work here only when the owner asks for it.
### Who can change it
The account holder controls the claude.ai connector and when a chat is open; the bridge operator manages the Dalan profile, grants and limits.
### How to check
`dalan status --json` shows `last_worker_call_at` for the profile; a stale value means no chat is open. Do not count on this worker for unattended work.
Source: [Claude worker onboarding](../claude-worker-onboarding.md), [pull workers](../pull-workers.md).
