# Opt-in bridge telemetry

Dalan uses the OpenTelemetry API only. It starts no collector, opens no network exporter, and does nothing unless the approved Node environment has registered a tracer provider. The bridge starts from an empty tracing context, not caller baggage. Dalan's emitted identifiers are one-way job/attempt/delivery correlations; they are not owner capabilities. Phases and outcomes use closed labels; attributes contain neither data, input/output, command, file, destination, secret, nor message or exception strings.

A job span parents attempt, callback delivery and cleanup spans. A worker session explicitly reported in an authoritative finish is an invoke_agent child of the corresponding attempt; it is marked worker-reported, not a provider trace. Accepting a claim proves an attempt, not execution. A late finish cannot close a replacement attempt, and a release/expiry doesn't prove process stop. Missing/evicted state is not reconstructed into invented parentage. Delivery and cleanup are separate from the result's authority. Exporter exceptions are isolated from bridge outcomes.

Run node --test src/bridge-telemetry.test.mjs, node scripts/telemetry-leak-canary-test.mjs, then the standard node scripts/phase-trace-test.mjs on an authorized host. [OpenTelemetry GenAI conventions](https://github.com/open-telemetry/semantic-conventions-genai).

## Allow-list gate and local export (schema `dalan.telemetry/1`)

Every span passes `src/telemetry-gate.mjs` before any tracer sees it. Only the span names and attribute names listed there are kept; a string longer than `MAX_ATTRIBUTE_VALUE_LENGTH` (64) or a non-scalar value is dropped; events, links, exception records and status messages are never passed. Each span carries `dalan.telemetry.schema`. Changing the list changes the schema identifier. `scripts/telemetry-leak-canary-test.mjs` sends a unique string through a real bridge and fails if it appears in any export.

To observe it with no network and no collector, set `DALAN_TELEMETRY_FILE=<absolute path>` in the bridge environment and restart. Finished spans append as JSON lines; at 1 MiB the file moves to `<path>.1` (one generation kept). This is separate from `DALAN_METRICS_DISABLED=1`, which only refuses the owner's metrics report (a read-only computation that can stall the bridge); leave it set.

## Allow-list gate and local export (schema `dalan.telemetry/1`)

Every span passes `src/telemetry-gate.mjs` before any tracer sees it. Only the span names and attribute names listed there are kept; a string longer than `MAX_ATTRIBUTE_VALUE_LENGTH` (64) or a non-scalar value is dropped; events, links, exception records and status messages are never passed. Each span carries `dalan.telemetry.schema`. Changing the list changes the schema identifier. `scripts/telemetry-leak-canary-test.mjs` sends a unique string through a real bridge and fails if it appears in any export.

To observe it with no network and no collector, set `DALAN_TELEMETRY_FILE=<absolute path>` in the bridge environment and restart. Finished spans append as JSON lines; at 1 MiB the file moves to `<path>.1` (one generation kept). This is separate from `DALAN_METRICS_DISABLED=1`, which only refuses the owner's metrics report (a read-only computation that can stall the bridge); leave it set.
