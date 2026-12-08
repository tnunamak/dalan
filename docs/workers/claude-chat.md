# Claude chat worker profile

## What it is
A claude.ai chat connected to the bridge as a remote MCP custom connector (see [Claude worker onboarding](../claude-worker-onboarding.md)). It works only while a person keeps a chat open and asks it to take work. Example profiles on one bridge: `duet-default`, `duet-dondo`.
## How a run starts
A person opens the chat and asks it to call `list_pending` and `claim`. Push delivery and scheduled wake are not available, so the bridge cannot start it. Queued work for this worker waits until someone opens a chat.
## Measured limits
Measured on one bridge over the 7 days to 2026-12-08, from lifecycle events.
- One job at a time (`finish_handoff.max_jobs` 1).
- 14 jobs claimed across both profiles, all completed; no lease expiries.
- Pickup from queued to first claim: p50 6 to 90 min, depending on when a chat was opened; 11% to 20% within the 180 s pickup budget.
- claude.ai ends a held tool call after about 240 s.
- The chat uses the account holder's Claude plan quota. Route work here only when the owner asks for it.
## Who can change it
The account holder controls the claude.ai connector and when a chat is open; the bridge operator manages the Dalan profile, grants and limits.
## How to check
`dalan status --json` shows `last_worker_call_at` for the profile; a stale value means no chat is open. Do not count on this worker for unattended work.
Source: [Claude worker onboarding](../claude-worker-onboarding.md), [pull workers](../pull-workers.md).
