# W1 question route: Dalan recovery and the T3 admission gap

An agent can answer a remote worker's clarification through the foreground ACP facade. This change also reconciles a saved answer after its remote commit succeeded but the reply was lost. Detached questions on the parent's own thread remain blocked on T3 external admission. This is not a claim that W1 is complete.

## Gap table

The inspected T3 distribution is `0.1.12-nightly.20261124.5191`. No T3 checkout was located in the searched local paths. Its embedded JavaScript was inspected with `strings ~/.t3/runtime/versions/0.1.12-nightly.20261124.5191/t3`; line numbers below labeled **bundle** refer to that output, not TypeScript source. The corresponding source anchors were read from upstream commit `e11c2fdca7d1e67b0a9ada3bdbd87314efa78557`, the handoff pin. They are not evidence that the installed binary has that commit SHA.

| Requirement | Already shipped / missing in T3 | Dalan core | Dalan T3 adapter |
|---|---|---|---|
| One keyed worker-question event | No generic external admission: bundle command switch 1358425–1358431 has local/remote task commands only | `Store.progress`, `protocolEventInTransaction`: one `questioned` fact under the native job and question IDs, inside the command receipt transaction | Reads `/questions`; ACP foreground elicitation retained |
| Answer once with receipt | `t3_pending_request` list/read/respond exists: bundle 1577065–1577094; pinned [apps/server/src/mcp/toolkits/thread/handlers.ts:229][t3-source-1] | `Store.answerQuestion` and `executeProtocolOwnerCommand` persist keyed receipts and reject a second answer | Existing answer journal saves the exact native envelope before send |
| External parent request | Missing: bundle 1125703–1125714 accepts only live/message/not_resumable; pinned [packages/contracts/src/orchestrationV2.ts:1231][t3-source-2] | No T3 additions required or made | ACP callback during the held child turn; no invented external API |
| Separate question node | Node shape exists, but no external admission creates it; pinned contracts `:760`; bundle reactor 1477671 rejects null childThreadId | No T3 node or thread identity belongs here | Blocked for detached parent questions; the running child task must never be used as the question node |
| Parent alert after original turn ends | Missing generic external path: bundle reactor 1477760–1477784 derives parent from child lineage; pinned [DelegatedTaskQuestionReactor.ts:29][t3-source-3] | Native questions persist independently of requester activity | No second parent scheduler or legacy-message wake added |
| Pending-question restart | Existing recovery converts eligible live questions to message: bundle 1447918–1447921; pinned [ProviderRuntimeRecoveryService.ts:241][t3-source-4] | Native question survives Store reopen | Foreground session/turn recovery retained; detached external recovery blocked |
| Answered-before-receipt restart | T3 needs durable external answer effect, separate from provider response | Native receipt replay already persists across reopen | Fixed: replay original saved envelope even if the question is already answered/consumed; run recovery before `/wait`, including timeout/finished |
| Delivery shape | No new route invented | Existing `{adapter,address,adapter_version}` contract retained; persistence column remains `delivery_adapter_version` | No schema rename |
| Human decision / authentication / permission | External admission must preserve respondent policy | Existing question purposes and server authorization retained | Human-only purposes are never elicited to the parent agent |

Expect it to work because the native question, mutation revision, receipt and requester journal already exist. The new adapter recovery sends the stored attempt through the same owner-authenticated `/answer` endpoint. It does not select another answer or refresh a revision. The real Store test settles the most likely failure: remote commit followed by reply loss and adapter restart.

## Required T3 change, not applied

The following diff is a proposed **schema and answer-dispatch seam**, against the pinned source. It is not a complete or compiled T3 implementation. External task admission, binding authentication, generation fences and effect execution must be implemented upstream before enabling this route. Merely adding the schema literal would lose answers.

`packages/contracts/src/orchestrationV2.ts`, `OrchestrationV2RuntimeRequest.responseCapability`:

```diff
     Schema.Struct({ type: Schema.Literal("message") }),
+    Schema.Struct({
+      type: Schema.Literal("external"),
+      taskId: NodeId,
+      bindingId: Schema.String,
+    }),
     Schema.Struct({ type: Schema.Literal("not_resumable"), reason: Schema.String }),
```

`apps/server/src/orchestration-v2/EffectOutbox.ts`, effect request schema union:

```diff
+  Schema.Struct({
+    type: Schema.Literal("external-answer.deliver"),
+    requestId: RuntimeRequestId,
+    taskId: NodeId,
+    bindingId: Schema.String,
+  }),
   Schema.Struct({
     type: Schema.Literal("runtime-request.respond"),
```

Add the `NodeId` import and register the new effect in the outbox's effect-type list. The effect identifies the authoritative saved answer; it must not carry a second independently editable answer.

`apps/server/src/orchestration-v2/Orchestrator.ts`, `dispatchRuntimeRequestRespond`, after the existing runtime-request/node/turn-item resolution events and before the `message` branch:

```diff
+      if (runtimeRequest.responseCapability.type === "external") {
+        const { taskId, bindingId } = runtimeRequest.responseCapability;
+        yield* Ref.update(effects, (existing) => [...existing, {
+          id: `effect:${command.commandId}:external-answer.deliver:${command.requestId}`,
+          commandId: command.commandId,
+          threadId: command.threadId,
+          request: {
+            type: "external-answer.deliver",
+            requestId: command.requestId,
+            taskId,
+            bindingId,
+          },
+        } satisfies PendingOrchestrationEffectV2]);
+        return;
+      }
       if (runtimeRequest.responseCapability.type === "message") {
```

Before emitting resolution events, this function must reject external decline/cancel and invalid/missing answers without resolving the native question, validate the authenticated task binding and current parent generation, and require `requestNode.id !== taskId`. Its existing node-completion path at pinned [Orchestrator.ts:9490][t3-source-5] completes `runtimeRequest.nodeId`: admission must allocate a distinct `user_input_request` node with `countsForRun:false`, nullable run/provider turn IDs, and a matching question turn item. The task node remains active. This guard and admission are necessary companions to the dispatch diff.

Upstream must also add trusted `delegated_task.external.request`, `.question.observe`, and `.complete` commands using existing task/event/receipt transactions. The observation carries native job/question/claim epoch/input revision plus authenticated binding and parent generation; dedup precedes notification. `DelegatedTaskQuestionReactor.make.handle` and `parentOf` must route external requests directly on their bound parent, and `wakeParent` must use the parent request address instead of requiring `task.childThreadId`. Reuse deterministic message IDs and parent continuation. Do not manufacture `remoteChild`.

`ProviderRuntimeRecoveryService` must leave external requests external, preserve their separate nodes, and recover resolved external requests lacking a delivery receipt. The external effect executor reads the saved T3 answer, prepares the native immutable envelope before any network call, and replays it unchanged after ambiguous failure. Withdrawal/stop must fence parent wakes by generation; interruption alone is not withdrawal. These companion changes are specified here, but a full apply-ready upstream patch and its F1/F2 tests are **not supplied or validated** by this Dalan change. No T3 source was edited.

## Evidence and limits

Keyed `questioned` facts and exact native answer receipts apply to protocol-v0 jobs. The current ACP submission path still creates legacy jobs; it uses the existing journal and answer readback rather than gaining protocol-v0 receipt guarantees from this change. The adapter recovery is tested against protocol-v0 here, while the maintained ACP fixtures cover its legacy foreground path. Enabling the future external binding must require the native protocol-v0 job, as the handoff specifies.

The failing test was committed before the fix as `dd458f4`. Its assertion was: `restart must reconcile the saved attempt even when the question is already answered`, actual `prepared`, expected `committed`.

`scripts/w1-question-route-test.mjs` uses the real native Store, question events, owner answer transaction and journal. It checks pending Store restart, one keyed ask event, a durable attempt before every send, remote commit with all replies lost, Store reopen with fresh adapter state, replay of the original receipt and unchanged revision, rejection of a second answer, saved-but-unsent recovery, human-only questions and declined answers. Existing process-level lifecycle and ACP tests provide complementary coverage. It does not run hosted workers or prove detached parent-node admission. T3 F1/F2 cannot pass until upstream implements the missing route.

[t3-source-1]: https://github.com/pingdotgg/t3code/blob/e11c2fdca7d1e67b0a9ada3bdbd87314efa78557/apps/server/src/mcp/toolkits/thread/handlers.ts#L229
[t3-source-2]: https://github.com/pingdotgg/t3code/blob/e11c2fdca7d1e67b0a9ada3bdbd87314efa78557/packages/contracts/src/orchestrationV2.ts#L1231
[t3-source-3]: https://github.com/pingdotgg/t3code/blob/e11c2fdca7d1e67b0a9ada3bdbd87314efa78557/apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts#L29
[t3-source-4]: https://github.com/pingdotgg/t3code/blob/e11c2fdca7d1e67b0a9ada3bdbd87314efa78557/apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts#L241
[t3-source-5]: https://github.com/pingdotgg/t3code/blob/e11c2fdca7d1e67b0a9ada3bdbd87314efa78557/apps/server/src/orchestration-v2/Orchestrator.ts#L9490
