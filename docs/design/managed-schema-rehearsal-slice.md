# Isolated managed upgrade rehearsal and receipts (slice 3)

These are private dormant helpers. They never start a service, accept traffic, perform owner/worker delivery, clear a fence, select a generation, deploy a package, make rollback decisions, or change the production custody gate. No live operator command is installed.

## Inputs and observations

The protected roots, existing owner-held update lock, frozen source, encrypted set, key root, separately retained recovery witness, and each isolated destination must be supplied by a qualified coordinator. Linux subtree mounts, path aliases, mismatched inodes and unqualified state are refused. Physical independence and complete writer exclusion still require host qualification; distinct path identities are not proof of either.

The Store catalog is derived from the real in-memory Store initializer. Its tables, columns (including hidden/generated columns), named and implicit indexes, foreign keys, triggers, and views must match. The named assignment-count table and three triggers introduced by the 91→92 migration are projected out at schema 90/91 and required at 92. No other historical difference is grandfathered. The schema-90 fixture starts from the real production schema with that projection removed. It is not the installed historical package or a full-size historical archive.

Each of two different empty restore generations must be a slice-2 allocation recorded under the same live owner lock; a byte-identical sibling cannot substitute. Each is independently reopened and read entirely, compared to the exact bundle and frozen source, and attested under a separate Ed25519 key and run ID. Signed observations name owner/home, issuer, configuration, retained body/association inventory, receipt/ACK bytes, protected logical Store facts, and the authenticated external witness. Receipt publication checks current bytes and authentic observations again. Keys are supplied in a private independent root, all roles are distinct, and no private bytes or raw product facts are put in proofs. This slice does not provision production signer custody.

## Isolated migration

The verifier clones one of the recorded restored generations, verifies the exact pre-migration inventory again, and runs the existing Store forward migration only on that scratch database. Any routine pre-migration copy made by Store stays in scratch. It runs no listener, delivery path, full product, OAuth initialization, model calls or network. It checks the new catalog/schema, SQLite integrity, encrypted subscription readback, assignment-count projection against actual rows, and old protected facts before describing rehearsal health. The result binds the source restore ID/inode, clone ID/pre-image, resulting database digest, candidate and schema pair.

The candidate ID in this isolated protocol is a deterministic readback of the running package source distribution plus package metadata and the dependency lock; it is not accepted merely from a caller label. No npm archive, deployed binary or installed dependency tree qualification is inferred. Proving exact release packaging and independent host qualification is a later operational gate.

## Spend without cutover

The authenticated receipt is private and published exclusively after file sync; repeat publication of the same exact signed proof only re-verifies it. An independent signer attests the global capture ordinal and fence epoch for the same authenticated manifest, local capture marker and witness. A local stage sequence is not a global capture serial. Neither global value is taken from an unsigned caller claim or used to infer the other. Both capture and fence watermarks must strictly advance from the remembered tuple, and the independent witness head must stay current. Spend records retain the prior tuple. The private SQLite transaction and separately signed durable spend head must agree; a tear or missing head is a refusal, not a rollback or automatic reprovisioning. An out-of-date witness during spend refuses any continuation and keeps the spent tuple. There is no reset on abort and no selector authority in the return value.

This slice's test fixture issues separate keys and uses a real signed witness in separate private roots. It does not establish independent hosts, trusted deployment signing custody, a production epoch allocator, an installed 0.9.92 migration, full-size budgets, or restart recovery of a torn spend. No new upgrade path is enabled.
