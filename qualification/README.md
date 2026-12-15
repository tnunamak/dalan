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
- the packet and the pairing are fixed in `route-records.mjs` (every requester with every worker, except a reserved route: while Codex callers are reserved (v3 Amendment 10), Dots and Muse are proven with the Claude Code caller, and the Codex lane stays unqualified with that reason first in its `limits`), so a record cannot shrink its own scope; the exact serving release id is recorded;
- if the route claims activation, a live receipt shows an activated run (wake enabled) on the original submitted work and the claimed target. Polling and recovery receipts give no activation credit.

- every receipt carries `scenario_id`, the v3 T-ID its scenario exercises (`SCENARIO_T_IDS` in `route-records.mjs`: submit T1, end turn T5, recover T9, clarification T7, restart and recovery T9, activation T14; v3 does not assign these, so the map is a named default). A live receipt also carries `red_mutation` (`scenario_id`: the same T-ID as the receipt; `description`: what was broken so the case fails; `evidence_ref`: where that red run is recorded, apart from the passing run). A receipt without either is refused;
- the route record lists `adapter_cases`, the adapter-specific cases its adapter record declares (`qualification/<adapter_id>.json`: a capability declared `yes` is an observation case, `no` a refusal case, `unknown` is no case). The list is pinned in code like the packet: a record that omits, adds or renames a case is refused, and each listed case needs a passing live receipt with `adapter_case` set. A case receipt never stands in for a packet scenario. The `mcp` adapter declares no case today, so its routes list none.

Fixture receipts (`fixture_db_copy`, issuer `fixture:...`) are recorded and never counted. `scripts/qualification-gate-test.mjs` validates every record and refuses a record whose state claims more or less than its receipts earn; set `DALAN_BRIDGE_DB` to re-read each receipt against a bridge database.

`node scripts/live-trial/route-wave.mjs --plan` prints the packet for the four requester/worker pairings. `--dry-run` (its fixture receipts carry `scenario_id` and a null `red_mutation`) runs `t3-wake-fence-e2e` and `durability-e2e`, writes fixture receipts into a scratch directory and shows that no route qualifies. `--ingest OBSERVATIONS.json --db BRIDGE_DB` turns the observations of the live wave into receipts. `--live` is refused: the wave runs once, after result-return wiring lands.

`scripts/check-release-route-claims.mjs` (run by `scripts/publish-dalan.sh`) fails when the release notes for the package version call one of these routes supported or qualified (also "support", "qualify", markdown or line breaks inside the name, "Claude" or "ChatGPT" alone) while its record lacks the receipts. A route whose record is marked qualified is believed only if `DALAN_BRIDGE_DB` is set and the receipts re-read from it; otherwise the claim fails. A denial in the same clause ("not supported", "unqualified") is fine. A surface with no route record (`UNRECORDED_SURFACES`: every `dalan setup` client without a record, plus Devin, the Muse gadget and the other v3 Rv3-A hosts) stays unqualified for this release (v3:284), so any present support or qualification claim naming one fails; a test keeps every setup client in that list. Receipts are append-only. `activation_claimed` is declared by the record; Dots declares a verified-subscription Events wake and needs T14; Muse is poll-only and neither requires nor earns T14. A receipt's paired route is the issuer's statement (the database proves the work and its worker, not the requester).

### Requester route records and capabilities

Four more requester routes have records: `t3-child-worker-a` and `t3-child-worker-b` (the ACP facade bound to one hosted worker, so each pairs with that worker only), `mcp-stdio` (`dalan mcp` driven by a scripted client) and `cli` (`dot-worker` submit, wait, get). They run the same packet, so the wave is ten pairings. Each lists only the capabilities its code delivers today (`ROUTE_CAPABILITIES`), declared `yes` and `not_tested`, with a `path:line` source reference and a probe script. `capabilityProblems` refuses a name outside the route's list, a missing or dead reference, and `passed` without a live receipt for the packet scenario that shows it (`CAPABILITY_SCENARIOS`); cancel, progress, waiting, accept and native Tasks have no packet scenario and stay `not_tested`. The first-wave routes declare no capabilities. `route-wave.mjs --probes [--route ID]` runs the cited probe scripts once each; a pass is source evidence and qualifies nothing.

### Observation file for `--ingest`

One file per wave. `wave_id`, `issuer`, `observed_on` (YYYY-MM-DD), `serving_release_id` (64 hex, the release serving the bridge) and `runs` are required. Each run is one job: one `requester` route, one `worker` route, one `scenario`, its own `work_id` (a request id in `assignments`; one job cannot back two scenarios), the `attempt_id` from that job's continuing events, `outcome` (`passed`, `failed`, `blocked` or `inconclusive`), an `evidence_ref` and, for a passing outcome, a `red_mutation` (`{description, evidence_ref, scenario_id?}`). Ingest fills an omitted red T-ID from the scenario and refuses a mismatch. A run may add `scenario_id` (it must equal the scenario's T-ID) and `adapter_case` (the capability name: the run then becomes a receipt on each route that lists the case). The `clarification` job must have an answered row in `job_questions`. An `activation` run also sets `wake_enabled: true` and `activated_run: {work_id, attempt_id, target}`, naming the original submitted work. `routes.<route_id>` carries the per-route facts (`client_version`, `mcp_revision`, `auth_mode`, `catalog_fingerprint`, `requester_ref`, `worker_host_ref`, `activation`). Two pairings (the Claude Code caller with each worker; Codex callers are reserved, Amendment 10) times five scenarios make ten runs.

```json
{
  "wave_id": "wave-2026-12-16", "issuer": "operator-name", "observed_on": "2026-12-16",
  "serving_release_id": "<64 hex>", "dalan_commit": "<40 hex>",
  "runs": [
    {"requester": "claude-code-terminal", "worker": "chatgpt-dots", "scenario": "submit", "work_id": "req_...", "attempt_id": "run_...", "outcome": "passed", "evidence_ref": "log or url", "wake_enabled": false, "red_mutation": {"scenario_id": "T1", "description": "Disable the submit path in the red case", "evidence_ref": "separate red run"}}
  ],
  "routes": {
    "claude-code-terminal": {"client_version": "x.y.z", "mcp_revision": "2025-11-25", "auth_mode": "oauth", "catalog_fingerprint": "<64 hex>", "requester_ref": "...", "worker_host_ref": "...", "activation": {"claimed": false}},
    "chatgpt-dots": {"client_version": "...", "mcp_revision": "...", "auth_mode": "...", "catalog_fingerprint": "<64 hex>", "requester_ref": "...", "worker_host_ref": "...", "activation": {"claimed": true, "mechanism": "worker re-wake", "target": "dot", "kind": "native_endpoint"}}
  }
}
```

The database proves the work exists, the attempt belongs to it, the job targets the route's own worker and, for the clarification step, that a question was asked and answered. The other scenario labels (end turn, recover, restart and recovery) and the requester side of each pairing are the issuer's statement, backed by the evidence reference.

### Old parity rows

v3 requires a route record for any broad host behavior an old parity row claims. `parityRowProblems` in `route-records.mjs` (run by `scripts/design-docs-test.mjs`) reads the v2 section 1.1 table. For rows 1, 3, 4, 5, 6, 7 and 11 (`HOST_PARITY_ROWS`: the call, wake on result, wake on question, steering, cancel, progress and recovery, each tied to a named host) whose gap kind is V2 or NATIVE, the closing cell must cite a route id in backticks or say "unqualified". Today those cells say unqualified.
