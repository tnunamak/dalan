# Continuing work: verification before release

Do not release based on a fixture pass. The same explicit owner decision must
still see its single existing job after reconnect, without gaining another
session's continuing relationship. Use a disposable checkout and bridge homes;
do not point these tests at a running bridge.

## Exact integration candidate

1. Record the fully integrated commit, exact PR base, package version, and clean
   checkout. `a5a9598224a69d709627d031388d8c7981d1e15a` contains three fixture
   repairs; it is not proof that the adapter compatibility patch has landed.
2. On the native-named Unix socket test host, use Node 24 and the same tool
   preparation as `.github/workflows/test.yml`, including its tracing and
   sandbox tooling. Install with `npm ci` at the candidate lockfile. Do not
   turn a socket or system tracing denial into a passing check.
3. Run each selector independently from that exact checkout and retain full
   output and exit status even when an earlier selector fails:

   ```sh
   node scripts/check-test-performance.mjs
   node scripts/worker-break-wait-test.mjs
   node scripts/acp-robustness-e2e.mjs
   node scripts/acp-regression-test.mjs
   node scripts/acp-e2e.mjs
   node scripts/d2-attach-admission-test.mjs
   node --test scripts/continuing-acp-authoritative.test.mjs
   node scripts/dalan-mcp-test.mjs --continuing-fixture-only
   ```

   If the compatibility patch's focused fixture is present, run
   `node --test scripts/continuing-decision-attachment.test.mjs` as well.
   Keep the exact hosted Tests and Public Scan checks required separately.
   Report ordinal coverage and audited outcome for the same candidate;
   neither local selector status nor a different SHA substitutes for CI.
4. Check the intended oracles in the output, not just the last line: worker
   break waits through outage and preserves cancel semantics; lost submit
   recovery uses one durable ID; resident load replays without starting a
   second turn; legacy explicit-decision attach sees literal and queued
   original work across a new session; the pre-upgrade D2 queued request
   attaches with its original queue position; foreign follow-up cannot take
   over another continuing handle. Check the real native recovery route, not
   just parser output. A missing result, failed binding, new replacement job,
   or disabled authority assertion blocks the release.

## Installed requester acceptance, after separately authorized cutover

- The release owner authorizes the exact version, commit, artifact integrity,
  intended bridge home and named worker, cutover window, backup, rollback
  decision owner, and who may perform the real smoke. Record the schema-75
  backup and old receipt before schema 76 activation; verify exact restore
  compatibility, don't point an older binary at the upgraded store.
- Verify the running package and serving bridge, then discover the six
  continuing-work tools in each intended installed caller. For the optional
  driver, require its exact tested revision. A dry run starts nothing; actual
  use requires explicit execution with canonical binary and home, expected
  version, worker, context root and an unchanged selected file/digest. Offer
  and follow-up use a named worker with execution none. No inherited fallback.
- Before the first offer, preserve its exact selected bytes, request ID and
  durable handle. A missing reply is unresolved, not permission to submit
  again. From a new caller process recover the exact IDs while the original
  is confirmed open; on the same handle submit a distinct linked successor.
  Use only ordinary questions and explicit answers for a bounded hold. Keep
  the earlier result separate from the new result. To prove real use, record
  the installed caller actually using the first result, not a simulated echo.
- Independently collect an authorized owner receipt matching both identities,
  link, terminal status, and SHA-256 of the returned original UTF-8 bytes.
  Hash the parsed result field directly, without a formatter's trailing
  newline. A driver projection/hash of the MCP response is not independent
  evidence. If its CLI receipt is unavailable, use the authenticated MCP
  recovery route and obtain independent owner corroboration. Record hashes
  and status, not secret values or selected text.
