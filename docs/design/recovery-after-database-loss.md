# Dalan after a lost database

Separate design only. The ordinary restore still refuses an unreadable live Store or any newer live history. This is not part of 0.9.96. The owner uses it only after genuine loss; it never runs automatically.

**First gate: the independent record.** The current witness can be stored beside the database home. It proves a particular backup checkpoint, not each accepted action, and a sibling directory on the same disk does not survive disk loss. The qualified Ubuntu system service needs a root-controlled recovery witness on an independently retained device or externally administered durable service. It stores the instance ID, monotonic authority generation, transaction receipt, highest witnessed acknowledgments and external-effect intents/receipts. Its updates are atomic, durable and independently checked. It cannot be part of the same restore or rollback as the Store. Test the isolation by losing the actual Store and verifying the surviving witness location and its last authority. If that proof or witness key is unavailable, stop: archive-only review is available, but the bridge must not recover authority from an old database alone.

## 1. What the owner sees and confirms

The owner opens a distinct maintenance action, **Recover after database loss**, through the enrolled administrator path in restricted boot. First close enrolled ingress and workers, and establish independently that the live database is lost or corrupt. A readable healthy live database redirects to ordinary restore. A missing mount, permissions problem, open user process or unproved diagnosis stops this action; it is not evidence of loss.

Verify the backup against the independent witness, exact instance, covered range, and supported reader. State the elapsed gap from that checkpoint to the last trustworthy observation, and the outage interval when known. Compare independent request and delivery logs, acknowledgments, artifacts, receipts, wake events and provider records. Count known missing acknowledged work by logical ID; say what coverage prevented counting the rest. A missing receipt never establishes that an effect did not happen. List confirmed versus possible loss without printing private payloads. Show unresolved revocations and deletions separately.

Exact prompt (placeholders are filled using authenticated receipts):

> The live Dalan database for {instance} is lost or corrupt. The verified backup ends at {time}; the last independent observation was {time or unknown}. The uncovered interval is {duration or unknown}. At least {count} acknowledged items are not in this backup; {other amount or unknown} may also be missing. {count or unknown} outside effects need review. Old workers and approvals will stop; nothing uncertain will be sent again. This action opens a new recovery generation, not the old database.

Require the enrolled owner to type **RECOVER {instance} FROM {backup receipt} AS {new generation}** at the restricted console. Bind it to the displayed evidence digest and immutable transaction ID. If the gap, backup or authority changed, show it again. An old but genuinely verified backup has a larger visible gap and needs the same explicit decision. An unverified backup never supplies a live Store or authority. Starting empty after abandoning an unverified backup is a different authorized action.

## 2. Old claims and workers

Seal the new authority generation in the independent witness before opening the recovered Store; there is no rollback to the old generation afterward. Every connection, bearer/session authorization at the endpoint, claim, lease, answer and wake must be bound to the current enrolled generation. Check it at admission and immediately before mutation, including on a connection that was open before the loss. Rotate/revoke old ingress and worker credentials with the current authorization store, close old routes, and keep old clients that cannot prove generation disconnected.

Refuse unknown and known pre-loss claims the same way: **“This recovery ended your old claim. Do not retry it. Reconnect and request current work.”** A late result is recorded only as quarantined evidence if its identity can still be verified; it never finishes or reacquires a job. A parked answer requires a fresh authorized decision. A recovered backup with stale approvals is a source of facts, not live approvals. Apply independently witnessed revocations and verified deletion tombstones; when coverage is missing leave affected grants, data and external deliveries denied or quarantined. No approval, deleted content or key becomes active by default.

## 3. Effects already made outside Dalan

Use a new-generation reconciliation ledger. Preserve the old stable operation ID and provider evidence, never a fresh retry ID for an ambiguous old operation. Mark each item **confirmed sent/applied**, **proved not applied**, or **unresolved: held**.

| Effect | Evidence and control |
|---|---|
| Pull request | Look up repository, PR identity and immutable operation receipt. Link an exact existing PR; if missing or ambiguous, hold; no duplicate PR. |
| Branch push | Read authenticated remote ref and recorded commit/source intent. Do not force-push to impose an older state. A later ref or missing custody means hold. |
| Wakes | Compare durable event IDs, provider delivery/ack logs and current ingress generation. Settle old confirmed wakes; a stale credential or event never admits a job. |
| Messages and notifications | Check provider message/delivery IDs and destination-bound receipts. Dedupe confirmed sends. A missing receipt or expired provider idempotency window means hold, not resend. |

If provably absent and still wanted, arrange a fresh action with current authority and a recorded disposition; never silently replay. If a provider supports an unexpired original idempotency key, it is evidence/control under that provider's actual scope, not universal proof. Ambiguous or irreversible actions await the owner in a separate review queue.

## 4. If the old database turns up

Recognize it with the original instance, old selected generation and witnessed checkpoint/lineage. Treat a missing or unverifiable identity as foreign. Preserve bytes in a write-blocked, separately named archive with no admitted endpoints. Old binaries cannot get the enrolled listener, Store path, generation or credentials. An isolated private archive viewed locally is not a production bridge. Mark the old generation retired in the independent witness; it is never an eligible selector again.

Show a read-only comparison keyed by original job/effect IDs. Recovered information can augment the reconciliation ledger with independently verified evidence. There is no byte-level merge of active Stores, revival of grants or approvals, replay of external effects, or auto-import of previously deleted data. Fresh jobs, if explicitly chosen, use current authorization.

## Crash and repeated recovery

Use a durable state machine: evidence prepared, owner accepted, independent generation sealed and old routes fenced, read-only staged, ambiguous effects quarantined, authority selected, admitted. A crash before sealing keeps all enrolled authorities held during a confirmed loss. A crash after sealing resumes only that transaction and generation; never fall back to the old Store. Repeating the action with the same transaction ID returns its receipt. A second loss starts above the independently witnessed current generation and repeats the same checks; it does not reuse the first recovery receipt to prove a different gap.

Ubuntu systemd/APPArmor can enforce confinement for managed units and the persistent restricted boot gate. It is not proof that an arbitrary old private binary cannot run. Gate the production socket and ingress with the independent witness anyway. Leave the desktop available in its bridge-held recovery mode if evidence is insufficient.

## Prior art

- [PostgreSQL PITR timelines](https://www.postgresql.org/docs/current/continuous-archiving.html#BACKUP-TIMELINES) preserve the fork and parent history; [failover](https://www.postgresql.org/docs/current/warm-standby-failover.html) still needs old-primary exclusion. Copy lineage and explicit fencing; a timeline does not recover unknown work.
- [etcd snapshot recovery](https://etcd.io/docs/v3.6/op-guide/recovery/) uses a new logical cluster identity and revision bump/watch invalidation. Copy identity change and cache/connection invalidation, not a claim that the bump represents replayed events.
- [Kafka producer fencing](https://kafka.apache.org/40/javadoc/org/apache/kafka/clients/producer/KafkaProducer.html#initTransactions()) and [ZooKeeper leadership epochs](https://zookeeper.apache.org/doc/r3.9.4/zookeeperInternals.html) work when the authority storing the durable epoch actually refuses old writers. Copy that check at each sink, not an epoch kept only in a log beside the lost database.
- [Stripe idempotency and failures](https://docs.stripe.com/error-low-level) binds the original request and key within a retention window. Copy durable operation identity and held ambiguity; a restored database does not reset the provider clock.

Independent review and VM qualification must prove the actual witness lives outside the failure domain, the old route/credential is fenced, and each enabled connector reports safe receipts. The model cannot prove those platform and provider properties.
