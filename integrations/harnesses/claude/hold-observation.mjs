// A deliberately small projection of a local operator's host observations.
// Tool messages and usage are different kinds of observation.
export function observeClaudeHold(rows){
  const launch=rows.filter(r=>r.event==='native_launch'&&r.agent_type==='dalan:dalan');
  if(launch.length!==1||!launch[0].parent_id||!launch[0].child_id||launch[0].parent_id===launch[0].child_id)
    throw Error('one parent and one distinct native child required');
  const {parent_id,child_id}=launch[0];
  const child=rows.filter(r=>r.actor_id===child_id);
  const offers=child.filter(r=>r.event==='offer_receipt');
  if(offers.length!==1||!offers[0].request_id||!offers[0].subagent_id)throw Error('one durable job required');
  const {request_id,subagent_id}=offers[0];
  const waits=child.filter(r=>r.event==='mcp_wait_started');
  if(!waits.length||waits.some(r=>r.request_id!==request_id||!Number.isFinite(r.at_ms)))
    throw Error('wait must refer to the original job');
  const final=rows.filter(r=>r.event==='native_terminal'&&r.actor_id===parent_id&&r.child_id===child_id);
  if(final.length!==1||final[0].request_id!==request_id||!Number.isFinite(final[0].at_ms))
    throw Error('parent terminal observation required');
  const from=Math.min(...waits.map(r=>r.at_ms));
  if(!['timeout','completed','interrupted'].includes(final[0].status)||final[0].at_ms<from)
    throw Error('invalid native terminal observation');
  const window=child.filter(r=>r.at_ms>=from&&r.at_ms<=final[0].at_ms);
  const coverage=rows.some(r=>r.event==='coverage'&&r.actor_id===child_id&&r.family==='model_turn'&&r.complete===true);
  const counts=rows.filter(r=>r.event==='usage_total'&&r.actor_id===child_id);
  const tokenCount=counts.length===1&&Number.isSafeInteger(counts[0].total_tokens)&&counts[0].total_tokens>=0?counts[0].total_tokens:null;
  return {request_id,subagent_id,waits:waits.length,elapsed_ms:final[0].at_ms-from,status:final[0].status,
    wrapper_turns:coverage?window.filter(r=>r.event==='model_turn_started').length:null,
    wrapper_tokens:tokenCount,parent_terminal_observed:true};
}
