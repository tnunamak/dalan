# Job format versions: discovery and refusal

Problem. A client built for another Dalan job format cannot ask a bridge which versions it accepts, and a refused job gives it no code to act on. The checks were `schema_version!==1` in four places with free-text refusals.

## Design

- One source: `src/contract-versions.mjs` exports `SUPPORTED_ASSIGNMENT_VERSIONS` (`[1, 2]`), the Dalan release (`package.json`) and the refusal builder. The submit route, the policy submit route and the `dalan_work_offer`/`follow`/`correct` route all use it. Unrelated `schema_version` fields (service receipts, evidence plans, read-API cursors, the SQLite schema) are separate formats and are untouched.
- Refusal `assignment_version_unsupported`: `supported_versions`, `sent_version` (a safe integer or null; hostile values are never echoed), `dalan_version`, `fix`. A newer version gets "update it with `dalan update`"; an older or missing one gets "send schema_version 2". HTTP 400 with `request_certainty: declined`; on the MCP work route `not_sent` before any credential is read. The CLI passes the fields through in `--json` and prints the fix in text. This is a flat typed body like the other requester refusals; the catalog on branch `gap/refusals-and-upgrade-safety` (#951) can take the code as one more entry when it lands.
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
