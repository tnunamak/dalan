# Gemini CLI remote Dalan subagent

Use [Gemini CLI's remote-subagent profile](https://geminicli.com/docs/core/remote-agents/).
Copy the example to the trusted project's `.gemini/agents/dalan.md` or to
your user agents directory and replace the inert card URL with the owner's
exact Dalan HTTPS card URL. The configured bearer is an existing Dalan-issued
credential for the explicitly pinned connection. Do not embed it in the
profile. The selected client must support authenticated card discovery and
ordinary non-streaming A2A task polling. No real Gemini invocation or
native background continuation is qualified by the fixtures.

On an existing HTTPS Dalan bridge with built-in auth, the owner explicitly
configures `DALAN_A2A_REQUESTER_WORKER`, `DALAN_A2A_REQUESTER_CONNECTION`
(one exact existing current connection), and `DALAN_A2A_REQUESTER_TARGET`
(a separate known Dalan worker for the limited text-only lane).
The card and tasks are unavailable by default and require that approved
existing bearer. The target must be approved for this workflow and must not
require an additional destination approval the A2A profile cannot supply.
There is no new OAuth flow, relay destination, file access, or public
anonymous job endpoint. Reports come from the original Dalan job.
The connector can poll using the original task ID; a second text job needs
the same context ID and a distinct message ID after the prior task finishes.

Run the fixture offline: `node --test src/a2a-requester.test.mjs`. Then the
operator can qualify the exact running bridge with an approved synthetic task
and verify the original receipt. Preserve the canonical shared Dalan skill for
ordinary native MCP routes; this remote A2A profile uses A2A handles, not the
MCP tool names.
