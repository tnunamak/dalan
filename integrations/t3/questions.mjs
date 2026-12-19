// Foreground ACP question route. Detached parent questions require T3 external admission.
import fs from 'node:fs';
import path from 'node:path';
import { answerThroughJournal, journalPath, readJournal } from '../../src/answer-journal.mjs';
import { detachedQuestionRefusal } from '../../src/detached-question-route.mjs';

export { DETACHED_QUESTION_ROUTE_SETTING, DETACHED_QUESTION_ROUTE_UNAVAILABLE, resolveDetachedQuestionRoute, checkDetachedQuestionRouteSetting, detachedQuestionRefusal } from '../../src/detached-question-route.mjs';

// Replay prepared attempts before checking whether a question is still open. A committed
// answer can already be consumed (or the job finished) when its reply was lost.
export async function recoverAnswers({ctl, receiptsDir, call, readRow}) {
  const rid=ctl.pending.rid;
  if (!fs.existsSync(path.join(receiptsDir,`${rid}.answers`))) return;
  const questions=(await call(`/questions?id=${encodeURIComponent(rid)}`,rid)).questions ?? [];
  for (const q of questions) {
    if (ctl.cancelled) return;
    if ((q.purpose ?? 'clarification') !== 'clarification') continue;
    const saved=readJournal(journalPath(receiptsDir,rid,q.question_id),rid,q.question_id);
    if (!saved || saved.state === 'committed') continue;
    await answerThroughJournal({receiptsDir,job:rid,questionId:q.question_id,text:saved.text,
      readRevision:async()=> (await readRow(rid)).protocol_revision ?? null,
      post:payload=>call('/answer',rid,{method:'POST',payload}),
      readQuestion:async()=> (await call(`/questions?id=${encodeURIComponent(rid)}`,rid)).questions.find(item=>item.question_id===q.question_id)});
  }
}

export async function handleQuestions({sessionId, ctl, say, elicit, notice, receiptsDir, call, readRow}) {
  await recoverAnswers({ctl,receiptsDir,call,readRow});
  const rid = ctl.pending.rid;
  const listQuestions = async () => (await call(`/questions?id=${encodeURIComponent(rid)}`, rid)).questions ?? [];
  // Read the question again before each step: the parent may take minutes, and meanwhile the job can finish, be claimed
  // again, or get the answer elsewhere. Only an open question of an open job under the current claim is live.
  const live = async questionId => {
    const q = (await listQuestions()).find(item => item.question_id === questionId), row = await readRow(rid);
    if (!q || ['finished','cancelled'].includes(row.status) || q.answered_at || q.answer != null) return null;
    return row.claim && (q.epoch !== row.claim.epoch || q.claim_id !== row.claim.claim_id) ? null : q;
  };
  const questions = await listQuestions();
  for (const listed of questions) {
    const q = await live(listed.question_id);
    if (!q) continue;
    const purpose = q.purpose ?? 'clarification';
    const expectedRespondent = purpose === 'clarification' ? 'parent_agent' : 'human_owner';
    const identity = {work_id:rid, question_id:q.question_id, purpose, expected_respondent:expectedRespondent};
    if (expectedRespondent === 'human_owner') {
      if (!ctl.humanNotices?.has(q.question_id)) {
        (ctl.humanNotices ??= new Set()).add(q.question_id);
        await say('agent_message_chunk', `${JSON.stringify(identity)}: ${q.text}. This question requires the human owner; it cannot be answered by the parent agent.\n\n`);
      }
      continue;
    }
    // An answer saved before a restart is sent again as saved; the parent is not asked a second time.
    const saved = readJournal(journalPath(receiptsDir, rid, q.question_id), rid, q.question_id);
    let text = saved && saved.state !== 'committed' ? saved.text : null;
    if (text === null) {
      if (saved || ctl.askedQuestions?.has(q.question_id)) continue;
      (ctl.askedQuestions ??= new Set()).add(q.question_id);
      const response = await elicit({
        sessionId, mode:'form', message:`${JSON.stringify(identity)}\n${q.text}`,
        requestedSchema:{type:'object', properties:{answer:{type:'string', title:q.question_id, description:q.text}}, required:['answer']},
      });
      if (ctl.cancelled) return;
      if (response.action !== 'accept') {
        await say('agent_message_chunk', `Work ${rid}: you declined to answer question ${q.question_id}. The question is still open and the job waits for an answer (child turn held).\n\n`);
        continue;
      }
      if (!await live(q.question_id)) {
        await say('agent_message_chunk', `Work ${rid}: question ${q.question_id} was answered or closed while you decided, so your answer was not sent.\n\n`);
        continue;
      }
      text = response.content?.answer;
    }
    await answerThroughJournal({receiptsDir, job:rid, questionId:q.question_id, text,
      readRevision:async () => (await readRow(rid)).protocol_revision ?? null,
      post:payload => call('/answer',rid,{method:'POST',payload}),
      readQuestion:async () => (await call(`/questions?id=${encodeURIComponent(rid)}`,rid)).questions.find(item => item.question_id === q.question_id)});
    await say('agent_message_chunk', `Answer recorded for work ${rid}, question ${q.question_id}.\n\n`);
  }
  if (!questions.length && notice.blocker_text && ctl.lastBlocker !== notice.blocker_text) {
    ctl.lastBlocker = notice.blocker_text;
    await say('agent_message_chunk', `Work ${rid}: ${notice.blocker_text} (waiting; child turn held).\n\n`);
  }
}

// A detached clarification ask (no held foreground turn) while the route is off:
// a typed refusal the requester can read, returned to the caller. This never
// elicits to the parent agent, never sends a legacy message wake, never creates
// a remoteChild, and never reuses the running child task node as a question
// node; elicit/say/call are accepted only so callers can prove they stay unused.
// Human-only purposes are refused the same way, detached or not. The foreground
// path above (handleQuestions/recoverAnswers) behaves exactly as before.
export async function handleDetachedQuestion({workId,questionId,purpose='clarification',setting=undefined,
    t3ExternalAdmission=undefined,nativeJob=undefined,elicit=undefined,say=undefined,call=undefined}={}) {
  void elicit; void say; void call;
  return detachedQuestionRefusal({purpose,setting,t3ExternalAdmission,nativeJob,workId,questionId});
}
