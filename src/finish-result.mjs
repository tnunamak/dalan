const PILE_REVIEW_FOOTER='Only supplied pinned evidence reviewed; no commands, tests, edits, or releases.';
const FIX='send concrete result text or an appropriate blocked report, then call finish again with the same claim_id';
export function checkFinishResult(result,summary,{allowExplicitEmpty=false,allowLegacyReplay=false}={}) {
  const problem=code=>new Error(JSON.stringify({error:code,message:FIX}));
  if(typeof result!=='string') throw problem(result===undefined?'finish_result_required':'invalid_finish_result');
  const normalized=result.replace(/\r\n/g,'\n').trim();
  if(!normalized&&!(allowExplicitEmpty&&result===''&&typeof summary==='string'&&summary.trim()))
    throw problem('finish_result_required');
  if(!allowLegacyReplay&&((normalized==='undefined'&&(typeof summary!=='string'||!summary.trim()||summary.trim()==='undefined'))||
    normalized==='undefined\n\n'+PILE_REVIEW_FOOTER))throw problem('finish_result_required');
}
