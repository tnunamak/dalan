# Release crosswalk (Dalan v3 row CS-54)

v3 says: "Release only when the candidate crosswalk to P1-P8/T1-T17 and Rv3-A-I,
reviewer verdict, versioned serving identity, rollback proof and unresolved route
record are attached. Record fixture/observed/blocked/not observed with actual issuer
and input; never turn missing runtime evidence into a green badge."

Each package version has one file, `qualification/crosswalk/<version>.json`.
`scripts/publish-dalan.sh` runs `node scripts/check-release-crosswalk.mjs` against the
checked-out release ref before it packs or publishes. `--print` prints one summary
line per status. The check never upgrades a status. It refuses only false or missing
entries: an honest `not_observed` or `blocked` row passes.

```json
{
  "version": "0.9.80",
  "items": [{ "id": "P1", "status": "not_observed", "evidence": "", "issuer": null }],
  "reviewer_verdict": { "reviewer": "...", "head_sha": "...", "p1_count": 0 },
  "serving_identity": { "version": "0.9.80", "release_id": "..." },
  "rollback_proof": { "status": "observed", "evidence": "...", "issuer": "..." },
  "unresolved_routes": []
}
```

Statuses:

- `observed`: needs non-empty `evidence` (a receipt id, bridge DB row reference or log reference) and an `issuer` (who produced it).
- `fixture`: needs the test name in `evidence`.
- `blocked`, `not_observed`: allowed with no evidence. Use them when none exists.

The check fails when: the file is missing; an id is missing, duplicated or unknown;
a status is outside the four; `observed` lacks evidence or issuer; `fixture` lacks a
test name; `reviewer_verdict` has no reviewer or head_sha, or `p1_count` is not 0;
`serving_identity.version` or the file `version` differs from package.json, or the
serving identity has neither `release_id` nor `commit`; `rollback_proof` is missing or
its status is not one of the four; `unresolved_routes` is not an array. Values
"unknown", "todo", "tbd", "none" and "" count as missing.

## Ids (exactly 34)

- P1 Stable identity and scope
- P2 Explicit commitments
- P3 Recoverable uncertainty
- P4 Accurate control
- P5 Continuing interaction
- P6 Recoverable delivery
- P7 Mediated policy and provenance
- P8 Conditional progress
- T1 Lost admission reply
- T2 Shared-principal acquisition
- T3 Withdrawal race
- T4 Ambiguous stop
- T5 Dormant requester
- T6 Changed intent
- T7 Input authority
- T8 Timeout and late finish
- T9 Context loss
- T10 Shared session failure
- T11 False report
- T12 Auth and policy
- T13 Catalog drift
- T14 Activation
- T15 Capacity and usefulness
- T16 Protocol-era cancellation
- T17 Full capacity and existing work
- Rv3-A Native requester boundary
- Rv3-B Private context and answers
- Rv3-C MCP serving
- Rv3-D Identity, catch-up and interaction
- Rv3-E Public contracts and delivery
- Rv3-F Adapters and A2A
- Rv3-G Diagnostics without private content
- Rv3-H Worker release instructions
- Rv3-I Worker push wake and polling

## Seeded file

The file for the version in package.json at the time of seeding has every id
`not_observed` (evidence "", issuer null), which is honest. Its reviewer, serving
identity and rollback fields are `unknown` placeholders that FAIL the check. The
release owner must replace them with real values (and promote rows only with
evidence) before the release can publish. Each new version needs its own file.
