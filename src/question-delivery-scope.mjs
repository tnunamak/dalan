// A human question belongs in the authenticated inbox, not in a model turn.
// Old queued bodies may omit purpose; consult the exact persisted question where available.
export function questionDeliveryRefusal(store,item) {
  if(item.kind!=='blocker') return null;
  let body;
  try { body=JSON.parse(item.body); } catch { return null; } // The destination refuses malformed bodies.
  if(body?.purpose!==undefined&&body.purpose!=='clarification') return 'inbox_only:human_question';
  if(typeof body?.question_id!=='string'||typeof store.questionPurpose!=='function') return null;
  let current;
  try { current=store.questionPurpose(item.request_id,body.question_id); } catch {}
  if(!current) return 'inbox_only:question_scope_unavailable';
  return current==='clarification'?null:'inbox_only:human_question';
}
