# Check evidence for an outbound worker

The offline evidence checker answers whether a recorded adapter run proves the
outbound A2A lifecycle you intend to claim. Compare it with a separately
verified adapter ID, revision, vetted resource fingerprint, SDK version and
A2A 1.0 JSON-RPC negotiation. Use source-reviewed receipts from the authorized
probe, not names asserted by a remote agent. The checker does not verify
signatures, enable a worker, or establish that an arbitrary export is true.

Record one scoped offer and corresponding accepted remote task, an identified
owner question, a sealed report and recovery of that original receipt/digest.
In a separate job, record both the stop request and an independently observed
physical stop. The stop case must differ from the work case in request,
remote task, remote context and lease alike; reusing any one of them makes
the binding non-independent and the record unqualified. A remote cancellation acknowledgement is not physical stop.
Missing, duplicate or cross-bound evidence remains unqualified. These are
offline worker-adapter facts, not a new wire protocol, host capability record
or admission override.

Run `node --test src/a2a-worker-adapter.test.mjs` for the synthetic controls.
