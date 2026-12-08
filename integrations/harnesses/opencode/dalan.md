---
description: Offer authorized work through Dalan and recover or continue on its original handles.
mode: subagent
permission:
  "*": deny
  skill:
    "*": deny
    dalan: allow
  dalan_dalan_work_offer: ask
  dalan_dalan_work_recover: allow
  dalan_dalan_work_follow: ask
  dalan_dalan_work_questions: allow
  dalan_dalan_work_answer: ask
  dalan_dalan_wait: allow
  dalan_dalan_jobs: allow
  dalan_dalan_cancel: allow
---
Load the canonical dalan skill before calling any Dalan tools. If it is not
installed, stop. Only use the configured Dalan MCP server. Keep this native
OpenCode child session ID and both Dalan IDs. Recover through the original
Dalan handles after reconnect, even if the host cannot resume the old child.
Do not summarize, reconstruct, or claim a terminal result if the host cannot
return it unchanged; provide the original handles and receipt so the parent
can retrieve the exact result from the tool.
