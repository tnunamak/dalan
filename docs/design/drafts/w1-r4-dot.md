# W1-R4 draft design

By job dalan-design-w1-r4-dot-1213. Under independent review; not yet adopted.

The W1 design keeps claims within the tenant and credential scope of the worker slot. It gives owners an auditable way to handle a permanently uncertain claim without calling it stopped, releasing a physical limit, or repeating the original job.

P1-1: separate job terminal settlement from conservative charge. A named optional retirement needs authenticated current operator and affected owner decisions, exact fenced old rights, enforced ceilings and independent successor, cooldown, cutoff, audit, and bounded allowance. Missing/denied approvals retain the charge visibly; no automatic retirement or same-effect-lineage replay. P1-2: one tenant-bound hard partition with no implicit borrowing; exact, batch, pull and finish paths share the compatible tenant/route domain and one H,H,H,L service pointer. After bounded discovery, 4(b+1) compatible opportunities suffice under stated assumptions; committed retries get a new service sequence without losing original arrival history. No unconditional wall-clock claimant guarantee.

P2: durable fallback alert creator and episode re-arm rules; provider hold independent of exchange expiry; all charged mutations guarded in Store; bounded trusted-time restart reconciliation, no duration renewal on clock disagreement. P3: qualified hosted start budgets, exact re-baselining and no hidden aging rule. Included the review crosswalk, source basis, state ownership, fail-closed cases, conditional proof, and five named offline build gates.

One docs-only insertion in docs/design/target-architecture-v3.md before Requester harness. Verified exact pin, final artifact and matching canonical workspace digest 3079b799b19c954389ec5935eb12f7a16b09f08976779af887440d8371af0d3f; 25,777 bytes, no omissions. The earlier seal is superseded. No runtime/check deployment, owner-policy change, PR, or push.
