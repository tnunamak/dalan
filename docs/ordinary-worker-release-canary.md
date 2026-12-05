# Post-cutover receipt probes without optional connector metadata

Use after an explicitly authorized release activation only. Do not let the installer automatically create work. Both built-in workers must remain enabled for this two-worker release gate. A single healthy route, an old release, an unclaimed probe, or timeout is not qualified.

Put the exact current serving release ID from trusted private owner status and the independently recorded activation UTC time in a private local JSON file. Under `principals`, use the exact built-in keys `dot` and `muse`; each entry takes `subject` from that worker's verified authenticated registration and `connection_id` where known. These are identity references, not credentials. Never substitute the local principal or copy an expected subject from an untrusted result.

    node scripts/worker-probe-canary.mjs submit-authorized PRIVATE_PLAN.json
    node scripts/worker-probe-canary.mjs verify PRIVATE_PLAN.json

The first explicit command offers one read-only, repository-less job per target with the ordinary submit path. The expected release never goes in the job brief. If a reply is lost, use the same file and command for one exact replay; the request IDs and payloads do not change. If still uncertain, use the original IDs and stop; do not create another job. The second command only reads the current owner receipts/authorized sealed reports, rechecks serving activation, and fails unless both worker bindings and distinct terminal results report the exact observed stamp. It neither echoes a value for a worker nor changes a connector. Metadata echo remains richer optional evidence, not a requirement of this ordinary-probe route.

Unobserved current hosted behavior remains unqualified. Keep the owner plan, artifacts and configuration private. A worker's authored report proves it returned a value under the authenticated job binding; it does not prove it followed instructions internally or refreshed the connector schema automatically.
