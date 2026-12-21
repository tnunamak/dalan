# Dalan after a lost database

Separate design only. The ordinary restore still refuses an unreadable live Store or any newer live history. This is not part of 0.9.96. The owner uses it only after genuine loss; it never runs automatically.

**First gate: the independent record.** The current witness can be stored beside the database home. It proves a particular backup checkpoint, not each accepted action, and a sibling directory on the same disk does not survive disk loss. The qualified Ubuntu system service needs a root-controlled recovery witness on an independently retained device or externally administered durable service. It stores the instance ID, monotonic authority generation, transaction receipt, highest witnessed acknowledgments and external-effect intents/receipts. Its updates are atomic, durable and independently checked. It cannot be part of the same restore or rollback as the Store. Test the isolation by losing the actual Store and verifying the surviving witness location and its last authority. If that proof or witness key is unavailable, stop: archive-only review is available, but the bridge must not recover authority from an old database alone.

## 1. What the owner sees and confirms

The owner opens a distinct maintenance action, **Recover after database loss**, through the enrolled administrator path in restricted boot. First close enrolled ingress and workers, and establish independently that the live database is lost or corrupt. A readable healthy live database redirects to ordinary restore. A missing mount, permissions problem, open user process or unproved diagnosis stops this action; it is not evidence of loss.

Verify the backup against the independent witness, exact instance, covered range, and supported reader. State the elapsed gap from that checkpoint to the last trustworthy observation, and the outage interval when known. Compare independent request and delivery logs, acknowledgments, artifacts, receipts, wake events and provider records. Count known missing acknowledged work by logical ID; say what coverage prevented counting the rest. A missing receipt never establishes that an effect did not happen. List confirmed versus possible loss without printing private payloads. Show unresolved revocations and deletions separately.

Exact prompt (placeholders are filled using authenticated receipts):

> The live Dalan database for {instance} is lost or corrupt. The backup ends at {time}; the last independent observation was {time or unknown}. The uncovered interval is {duration or unknown}. At least {count} acknowledged items are missing; more may be uncountable. {scope} remains held. Old Dalan claims are ended. A worker or old server with its own access can still act outside Dalan until that access is taken away or provably expires. We cannot undo anything it already did. Nothing uncertain will be sent again by this recovery. The new generation does not reopen the old database.

Require the enrolled owner to type **RECOVER {instance} FROM {backup receipt} AS {new generation}** at the restricted console. Bind that decision to the exact verified backup, evidence digest, proposed scope and transaction ID. Reread the authoritative evidence and compare under the same serialization fence that publishes the seal. A changed backup, receipt, loss count, scope or authority invalidates the screen; show a new one. Evidence discovered after sealing is new evidence: keep affected work held and reconcile, never roll back the seal. A verified older backup needs the same explicit decision for its larger gap. An unverified backup cannot supply live authority.

## 2. Old claims and workers

Record a new authority generation in the independent witness, and separately complete and verify old route fencing before selecting or admitting a writer. Check generation at connection admission and each mutation, including existing connections; a cache or an old positive result is not authority. Rotate managed ingress and worker credentials, close old routes and disconnect clients unable to prove generation. A seal alone is not a route fence.

Refuse unknown and known pre-loss claims the same way: **“This recovery ended your old claim. Do not retry it. Reconnect and request current work.”** A late result is recorded only as quarantined evidence if its identity can still be verified; it never finishes or reacquires a job. A parked answer requires a fresh authorized decision. A recovered backup with stale approvals is a source of facts, not live approvals. Apply independently witnessed revocations and verified deletion tombstones; when coverage is missing leave affected grants, data and external deliveries denied or quarantined. No approval, deleted content or key becomes active by default.

## 3. Effects already made outside Dalan

Before a Dalan-managed outside call, durably record the stable operation ID, provider, account/destination and intended effect in the independent record. After the call, durably record its observed receipt or unresolved status before acknowledging it. A lost response is not failure. If the independent record is unavailable, do not start outside calls or acknowledge effects; already in-flight calls may have applied and stay held. The extra durable round trips trade throughput and availability for a surviving record.

Reconcile into **confirmed applied**, **proved not applied**, or **unresolved: held**. Candidates come from independent intents/receipts, the backup's unfinished or unknown work, and verified provider or delivery records. If those sources cannot enumerate the gap because the operation is in none and the provider cannot search, hold every potentially equivalent action for the affected provider/account/resource scope, not merely IDs visible in the backup. Unknown scope means hold the whole affected provider lane. Do not infer absence from an empty list.

**Rule for worker-owned access.** Dalan cannot stop a disconnected worker or an old server that holds independent provider access. Require the owner to confirm provider-side removal or rotation and evidence that prior sessions, grants and renewal paths cannot act for the affected scope. A documented, observed deadline substitutes only if every old authorization really becomes unusable and cannot renew. Until then, keep equivalent effects held even if the owner requests a fresh try. Disabling the Dalan claim alone is insufficient.

| Effect | Evidence and control |
|---|---|
| Pull request | Look up repository, PR identity and immutable operation receipt. Link an exact existing PR; if missing or ambiguous, hold; no duplicate PR. |
| Branch push | Read authenticated remote ref and recorded commit/source intent. Do not force-push to impose an older state. A later ref or missing custody means hold. |
| Wakes | Compare durable event IDs, provider delivery/ack logs and current ingress generation. Settle old confirmed wakes; a stale credential or event never admits a job. |
| Messages and notifications | Check provider message/delivery IDs and destination-bound receipts. Dedupe confirmed sends. A missing receipt or expired provider idempotency window means hold, not resend. |

After exclusion, recheck the provider immediately before any equivalent effect. Only an authoritative proof of non-application or an atomic retry under the original still-valid provider idempotency identity can permit it, with current authority and durable intent. A fresh ID must not clear old ambiguity. If the provider cannot establish either condition, keep it held even after credential removal. The common failure is a provider or worker holding a renewable grant not included in the inventory; require provider readback and an independent revocation drill with a previously offline worker at each permitted sink. A manual action outside that control is outside the guarantee.

## 4. If the old database turns up

Recognize its original instance, generation and checkpoint, or treat it as foreign. Preserve it read-only off the live route with no admission. Rotate/remove any outside grants still usable by the old program as part of fencing, not after reopening equivalent work. Mark the old generation retired in the independent witness; it can never be selected again, even if its bytes are intact.

Show a read-only comparison keyed by original job/effect IDs. Recovered information can augment the reconciliation ledger with independently verified evidence. There is no byte-level merge of active Stores, revival of grants or approvals, replay of external effects, or auto-import of previously deleted data. Fresh jobs, if explicitly chosen, use current authorization.

## Crash and repeated recovery

Use separate durable writes: evidence prepared, owner accepted, generation seal, route and managed credential fence, staged copy, held reconciliation, selected writer, admission. An incomplete write never counts. After a crash reread both seal and fence. Before sealing keep the original loss held; after sealing only that generation or a higher one can proceed, with a new confirmation for any second loss or changed evidence. Try a second loss and an offline worker in every phase. A repeated exact transaction returns its receipt, not another admission.

**One machine, one disk.** A witness in another directory, partition or volume on the same failed disk is gone too. Without an independently verified witness, the owner can inspect detached backups read-only, but cannot safely continue the same authority. The smallest option is a second retained device with independently synchronized writes: simple but must survive the same host incident. A separate NAS is easier to keep attached and monitor; common credentials or whole-site loss can still take both. A separately administered durable remote record survives host/site loss but adds network availability, credentials and cost. Qualify failure and rollback isolation rather than simply moving a path.

Ubuntu systemd/APPArmor can enforce confinement for managed units and the persistent restricted boot gate. It is not proof that an arbitrary old private binary cannot run. Gate the production socket and ingress with the independent witness anyway. Leave the desktop available in its bridge-held recovery mode if evidence is insufficient.

## Prior art

- [PostgreSQL PITR timelines](https://www.postgresql.org/docs/current/continuous-archiving.html#BACKUP-TIMELINES) preserve the fork and parent history; [failover](https://www.postgresql.org/docs/current/warm-standby-failover.html) still needs old-primary exclusion. Copy lineage and explicit fencing; a timeline does not recover unknown work.
- [etcd snapshot recovery](https://etcd.io/docs/v3.6/op-guide/recovery/) uses a new logical cluster identity and revision bump/watch invalidation. Copy identity change and cache/connection invalidation, not a claim that the bump represents replayed events.
- [Kafka producer fencing](https://kafka.apache.org/40/javadoc/org/apache/kafka/clients/producer/KafkaProducer.html#initTransactions()) and [ZooKeeper leadership epochs](https://zookeeper.apache.org/doc/r3.9.4/zookeeperInternals.html) work when the authority storing the durable epoch actually refuses old writers. Copy that check at each sink, not an epoch kept only in a log beside the lost database.
- [Stripe idempotency and failures](https://docs.stripe.com/error-low-level) binds the original request and key within a retention window. Copy durable operation identity and held ambiguity; a restored database does not reset the provider clock.

Independent review and VM qualification must prove the actual witness lives outside the failure domain, the old route/credential is fenced, and each enabled connector reports safe receipts. The model cannot prove those platform and provider properties.
