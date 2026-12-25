# Job format versions: discovery and refusal

Problem. A client built for another Dalan job format cannot ask a bridge which versions it accepts, and a refused job gives it no code to act on. The checks were `schema_version!==1` in four places with free-text refusals.

## Design

- One source: `src/contract-versions.mjs` exports `SUPPORTED_ASSIGNMENT_VERSIONS` (`[1, 2]`), the Dalan release (`package.json`) and the refusal builder. The submit route, the policy submit route and the `dalan_work_offer`/`follow`/`correct` route all use it. Unrelated `schema_version` fields (service receipts, evidence plans, read-API cursors, the SQLite schema) are separate formats and are untouched.
- Refusal `assignment_version_unsupported`: `supported_versions`, `sent_version` (a safe integer or null; hostile values are never echoed), `dalan_version`, `fix`. A newer version gets "update it with `dalan service update`"; an older or missing one gets "send schema_version 2". HTTP 400 with `request_certainty: declined`; on the MCP work route `not_sent` before any credential is read. The CLI passes the fields through in `--json` and prints the fix in text. This is a flat typed body like the other requester refusals; the catalog on branch `gap/refusals-and-upgrade-safety` (#951) can take the code as one more entry when it lands.
- Discovery: `GET /status` and `dalan status --json` (so `dalan_status`) carry `supported_assignment_versions` and `version`; `dalan --version --json` prints both; the OpenAPI submit schema and the tool schema list the versions. The worker-facing server already reports the release in `serverInfo.version`; workers never submit assignments, so it gets no new field.
- MCP's own `initialize` already negotiates `protocolVersion` (server answers with a version it supports; mismatch error carries `supported`). That is the protocol, not Dalan's job format, and is unchanged.

## Prior art (read)

- MCP lifecycle spec: client sends its version, server replies with the same or another it supports; the example error names `supported` and `requested`. Same shape as our refusal.
- GitHub REST `X-GitHub-Api-Version`: an unsupported version gets `410 Gone` (docs give no body text). We add what GitHub's docs omit: the supported list in the body.
- Stripe: the version is pinned per account or per request (`Stripe-Version`) and upgraded deliberately. We pin per assignment, via `schema_version`. The page read does not describe the refusal body.

## Expect it to work because

All checks read one constant, so discovery and refusal cannot disagree. The refusal runs before the job is rendered or stored, so nothing is queued. Tests cover versions 3, 0, 99, a string and a missing field over HTTP, versions 3 and 0 over the MCP work route and the real CLI path, version 1 still accepted, and the status and `--version --json` output. Likeliest wrong assumption: some client relied on the old message text; the only repo test that matched it was updated.

## Not built

Version 2 differs from 1 only in that it requires a named consumer (see dalan-design.md), so there is no translation layer and no per-account default version. No `Dalan-Version` header: the field already lives in the assignment. No new initialize field on the worker server.

## Work operations and receipts (CS-20, CS-24)

One versioned contract covers every continuing work operation: offer, inspect and recover, answer, correct, follow-up, withdraw, fetch result and record use. The version is `WORK_CONTRACT_VERSION` in `src/contract-versions.mjs` (1). A use receipt carries it as `contract_version`.

`dalan_work_use` (arguments `subagent_id`, `request_id`, `use`, optional `reason`) records what the requester did with a finished result. `use` is the closed decision set of `dalan decide`: accepted, applied, useful_no_change, useful_negative, not_useful. It uses the owner credential of the handle, like recover and follow, and a wrong owner or handle gets the same `owner_access_unavailable` refusal. It writes through the one decision path, so the stale-revision fence and the delegated-use receipt apply unchanged. The reply is a typed receipt (`request_id`, `subagent_id`, `use`, `reason`, `recorded_at`, `contract_version`, `duplicate`). The same use and reason again returns the original receipt and records nothing; a different use is a new receipt and the latest wins. Each recorded use appends a `requester_use` continuing event (`detail` `use:<use>`).

The harness contract (`integrations/harnesses/shared/contract.json`) lists the child agent's tools. Recording use is a requester decision made by the parent, so `dalan_work_use` is not added there, as with withdraw, correct and artifact.

### Seven separately observed facts

| Fact | Observed as | Where |
| --- | --- | --- |
| Stop | `interrupt_foreground` and `detach` control events with `outcome` (unknown until confirmed); `abandoned`; `compute_stopped` in the cancel reply | `lifecycle_events`, `Store.recordControl`, `stopReport` |
| Withdrawal | `withdraw_work` then `cancelled` events; keyed receipt `offer_withdraw_receipts` | `cancelInTransaction`, `cancelIfQueued` |
| Provider timeout | `provider_timeout` continuing event (`detail` `send:<kind>`), once per claim and operation, when the A2A provider call hits its deadline | `continuing_events`, `a2a-worker-adapter.mjs` |
| Credential revocation | `revoke_grant` control event (requester side); `credential_revoked` continuing event (`detail` `connection_not_live`) once per claim when the claim holder's own connection is no longer live at a claim mutation | `continuing_events`, `Store.assertMutationConnection` |
| Delivery | `delivery_sent`, `delivery_uncertain`, `reconciled` events; `notifications` state | `lifecycle_events`, `notifications` |
| Verification | `check_started`, `check_passed`, `check_failed`, `check_skipped` events; `check_runs` | `lifecycle_events`, `check_runs` |
| Requester use | `requester_use` continuing event and `requester_use_receipts` row, over the `decisions` row | `continuing_events`, `requester_use_receipts`, `decisions` |

Consumption (the named consumer read the result) is a separate receipt in `consumption_receipts`; it is none of the seven and none of them stands in for it.

The two new continuing kinds are observation only. The revocation event is written after the refused change is rolled back (`Store.afterRollback`), so the refusal and every other effect are unchanged. Neither kind is part of the W2 return stream.

### Not observed

- Provider timeout on the get, cancel and reconcile calls of the A2A adapter: those calls surface their error to the caller and have no claim-bound record to attach to; only the send (offer and answer) call, whose timeout leaves acceptance unresolved, is recorded.
- Revocation of a grant (OAuth) while a claim runs: the authorization server revokes it in its own store with no job reference. It is seen only at the next claim mutation, as `credential_revoked`.
- Lent-run wall-clock timeouts are a tool run's own state (`lent_runs.state='timed_out'`, `cause` `wall_limit`), not a provider fact, and are left there.
