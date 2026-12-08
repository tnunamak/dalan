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

Host qualification (installed Goose, not a mock): with the approved Goose
CLI (>= 1.25.0, for Summon) and `dalan` on PATH and a Goose provider/model
configured, run from a Dalan checkout:

```sh
DALAN_GOOSE_QUALIFY=1 DALAN_GOOSE_PROVIDER_CONFIGURED=1 \
  node --test scripts/native-goose-qualification.test.mjs
```

It starts a disposable loopback Dalan service, pairs a deterministic
fixture worker, installs this recipe alone, and requires native Summon
delegation, the exact original result with worker and handle, and a
distinct linked follow-up. Without the opt-in it only checks the recipe
contract and runner logic; a mock transcript cannot qualify the route.
