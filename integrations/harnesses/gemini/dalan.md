---
kind: remote
name: dalan
description: Offer scoped work through the approved Dalan bridge and recover its original result.
agent_card_url: https://dalan.example.invalid/a2a/agent-card
auth:
  type: http
  scheme: Bearer
  token: $DALAN_A2A_REQUESTER_BEARER
---
Use only the owner-configured Dalan destination. Preserve the A2A task ID,
context ID and receipt. Do not submit a replacement while acceptance is
uncertain. A follow-up is a new message ID on the same context, not another
independent assignment. Do not treat cancellation as proof of physical stop.
