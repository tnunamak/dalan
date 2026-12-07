# Dalan for Goose

A Goose user can delegate permitted background work to their owner-configured
Dalan bridge from a named `dalan` subagent recipe and get the exact result back.

Install: copy `dalan.yaml` alone to a directory on `GOOSE_RECIPE_PATH`, with
the `dalan` command on PATH. Then ask Goose to use the "dalan" recipe.
Subagents require Goose autonomous permission mode. The recipe is generated
by `../generate-portable.mjs` and embeds the exact canonical shared skill, so
it works installed alone in any project; its one `dalan` extension selects
only the six canonical tools via `available_tools`.

Honest limits: Goose recipes are the native named-agent point; there is no
persistent same-instance resume. Follow-up is a new recipe run using
`dalan_work_follow` with the saved `subagent_id` and `prior_request_id`.
Canonical behavior lives in `../shared/SKILL.md` / `../shared/contract.json`
and is embedded into the generated recipe; regenerate after changing either.
No hooks.

Source: https://goose-docs.ai/docs/guides/context-engineering/subagents/
Check: `node --test integrations/harnesses/goose/dalan-contract.test.mjs`
