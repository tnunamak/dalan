# Adapter qualification

A worker profile may name an `adapter`: `mcp`, `protocol-v0`, or `registry-questions-v1`. Omission means unqualified. This field is independent of the `t3` authority grant and of Gozar tunnel routes.

Records follow [the adapter schema](../contracts/adapter-qualification.schema.json), copied from the handoff schema with adapter naming. `yes` with a passing observation maps to `verified`; `no` with a passing observation maps to `unsupported`; everything else maps to `unknown`. Unknown capabilities never satisfy a submission requirement.

`protocol-v0` qualifies identified question/answer/consume behavior through the local real-server fixture and applies only with the `protocol-v0` catalog profile. `registry-questions-v1` qualifies the keyed question path in the authenticated `batch-claim-v1` fixture. Admission requires current write grants for both `ask_question` and `consume_answer`. Its catalog fingerprint covers the granted registry tools returned to the fixture worker. `mcp` makes no verified capability claims. The records cover local fixtures. Hosted models, native session continuity, activation, and worker sandboxes remain unqualified. The source pins identify the probe baselines.

Run `node scripts/qualification-gate-test.mjs` to validate the records, compare them with the runtime capability table, and rerun their observations. The gate refuses missing observations, failed probes, mismatched values, duplicate or missing capability names, and unbound evidence. Run `node scripts/adapter-qualification-test.mjs` to exercise actual `/submit` admission and inspect SQLite after refusals. `node scripts/pull-catalog-hash-test.mjs` pins the unchanged worker catalog for all profiles with T3 tools on and off.

For `execution=none` or `worker`, required capabilities must be verified by the worker's declared adapter. For `execution=host`, sandbox requirements still use the host backend; adapter requirements also need the worker adapter. Existing immutable retries retain their original admission and binding. Policy submissions reject `required_capabilities` rather than silently dropping it.

To add an adapter, add its record, register its strict identifier in `src/execution.mjs`, and add a probe whose passing output measures each declared value. Do not promote a hosted capability from documentation alone.

## Route records

Adapter records say what a protocol fixture proved. Route records (`qualification/routes/*.json`, `record_kind` `draft_internal_route_qualification_record_not_wire_protocol`) say whether a named client route works end to end: ChatGPT Dots, Muse, a Claude Code terminal requester and a Codex lane requester (target-architecture-v3, "Route records and live proof"). Each route starts `not_run` with no receipts. A record carries the product surface, client version and source pin, transport and negotiated MCP revision, feature flags, auth mode, adapter version, activation claim, input/stop/recovery behavior, the exact serving release and its unresolved assumptions. Source, fixture and live outcomes stay separate.

A receipt names its issuer, date, evidence reference, scenario, paired route, and the work and attempt it saw. `qualificationDecision` in `route-records.mjs` qualifies a route only when all of this holds:

- every required scenario (submit, end turn, recover, clarification, restart and recovery) has a passing live receipt, and no live receipt failed, was blocked or was inconclusive;
- each receipt's work id is in `assignments`, its attempt id is a continuing-event attempt of that work, and a live receipt's work targets the route's own worker (checked against the bridge database read-only, then stamped `bridge_db_readonly`);
- the packet and the pairing are fixed in `route-records.mjs` (every requester with every worker), so a record cannot shrink its own scope; the exact serving release id is recorded;
- if the route claims activation, a live receipt shows an activated run (wake enabled) on the original submitted work and the claimed target. Polling and recovery receipts give no activation credit.

Fixture receipts (`fixture_db_copy`, issuer `fixture:...`) are recorded and never counted. `scripts/qualification-gate-test.mjs` validates every record and refuses a record whose state claims more or less than its receipts earn; set `DALAN_BRIDGE_DB` to re-read each receipt against a bridge database.

`node scripts/live-trial/route-wave.mjs --plan` prints the packet for the four requester/worker pairings. `--dry-run` runs `t3-wake-fence-e2e` and `durability-e2e`, writes fixture receipts into a scratch directory and shows that no route qualifies. `--ingest OBSERVATIONS.json --db BRIDGE_DB` turns the observations of the live wave into receipts. `--live` is refused: the wave runs once, after result-return wiring lands.

`scripts/check-release-route-claims.mjs` (run by `scripts/publish-dalan.sh`) fails when the release notes for the package version call one of these routes supported or qualified (also "support", "qualify", markdown or line breaks inside the name, "Claude" or "ChatGPT" alone) while its record lacks the receipts. A route whose record is marked qualified is believed only if `DALAN_BRIDGE_DB` is set and the receipts re-read from it; otherwise the claim fails. A denial in the same clause ("not supported", "unqualified") is fine. Receipts are append-only. `activation_claimed` is declared by the record; whether Dots and Muse claim activation is still an open decision, and a receipt's paired route is the issuer's statement (the database proves the work and its worker, not the requester).
