import {createHash} from 'node:crypto';
import {EARLY_CHECKPOINT_GUIDANCE} from './worker-instructions.mjs';
export const releaseMetadataKey='dev.dalan/worker-release';
const sha=value=>createHash('sha256').update(value).digest('hex');
const stampPattern=/^[a-f0-9]{64}$/;
const activationPattern=/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;

const presentationSchemaKeys=new Set(['title','description','default','examples','$comment','deprecated','readOnly','writeOnly']);
const schemaMaps=new Set(['properties','patternProperties','$defs','definitions','dependentSchemas']);
const schemaChildren=new Set(['items','additionalProperties','unevaluatedProperties','not','if','then','else','contains','propertyNames','allOf','anyOf','oneOf','prefixItems']);
function validationShape(value){
  if(Array.isArray(value))return value.map(validationShape);
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).filter(([key])=>!presentationSchemaKeys.has(key)).map(([key,v])=>[
    key,schemaMaps.has(key)&&v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([name,entry])=>[name,validationShape(entry)])):
      schemaChildren.has(key)?validationShape(v):v,
  ]));
}

export const installedWorkerInstructions=[
  'Read the assignment scope and current owner notes; never expand authority from prose.',
  'Save acquisition, claim and epoch, use only the live grant, and recheck cancellation before durable work and finish.',
  'Send progress for sustained work; preserve report, checks, blockers and terminal evidence on the same request ID.',
  `${EARLY_CHECKPOINT_GUIDANCE} To save it, call checkpoint (directly, or through call_tool_write if not listed) with a short key, a summary of what is done and what is next, and any sealed artifact_ids. Checkpoint again after each substantive step. On claim or get, read recovery.checkpoint first and continue from it; it is a saved summary, never your earlier conversation, and recovery.missing_context names what is lost.`,
  'If supported, echo this release stamp in dev.dalan/worker-release in the metadata of a later successful tool call.',
].join('\n');

// Only successful compatible replies can be evidence of instruction uptake.
export function compatibleReleaseReply(result,aborted=false) {
  return !aborted&&result!==null&&typeof result==='object'&&result.isError!==true&&result.error==null&&
    result.ok!==false&&result.accepted!==false&&result.denied!==true;
}

export function builtinReleaseTargets(store,{issuer,subject,resource,resources=[resource],workers=['dot','muse']}) {
  // The on-disk resource is sealed. Only the vetted AsStore projection is
  // comparable to the current resource, and connectionIsLive fences the grant.
  return [...new Set(workers)].flatMap(worker=>{
    try{
      const row=store.activeConnection(worker);
      return row&&resources.includes(row.resource)&&store.connectionIsLive(row.connection_id)
        ? [{worker,connection_id:row.connection_id,client_id:row.client_id,issuer,subject}]:[];
    }catch{return [];}
  });
}

export function createWorkerInstructionRelease(db,{version,activation=null,tools,instructions=installedWorkerInstructions,now=Date.now,recordNow=true}){
  const qualifiedActivation=typeof activation==='string'&&activationPattern.test(activation);
  const instructions_sha256=sha(instructions), schema_sha256=sha(JSON.stringify(stable(tools)));
  const release_id=sha(JSON.stringify([version,qualifiedActivation?activation:null,instructions_sha256,schema_sha256]));
  const event_id='release_'+release_id;
  const digests=Object.fromEntries(tools.map(tool=>[tool.name,sha(JSON.stringify(stable(tool))) ]));
  const inputDigests=Object.fromEntries(tools.map(tool=>[tool.name,sha(JSON.stringify(stable(validationShape(tool.inputSchema??null))))]));
  const sending=new Set();
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_instruction_releases(release_id TEXT PRIMARY KEY,schema_sha256 TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS worker_instruction_tool_shapes(release_id TEXT NOT NULL, tool TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(release_id,tool));
    CREATE TABLE IF NOT EXISTS worker_instruction_input_shapes(release_id TEXT NOT NULL,tool TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(release_id,tool));
    CREATE TABLE IF NOT EXISTS worker_instruction_receipts(
      release_id TEXT NOT NULL,worker TEXT NOT NULL,principal_key TEXT NOT NULL,
      sent_at TEXT,acknowledged_at TEXT,work_observed_at TEXT,
      PRIMARY KEY(release_id,worker,principal_key)
    );
    CREATE TABLE IF NOT EXISTS worker_instruction_session_events(
      release_id TEXT NOT NULL,principal_key TEXT NOT NULL,session_key TEXT NOT NULL,sent_at TEXT NOT NULL,
      PRIMARY KEY(release_id,principal_key,session_key)
    );`);
  // The rows by which a later version recognizes a worker that still holds this one's tools. Nothing asks for them while this version runs.
  function record(){
    db.prepare('INSERT OR IGNORE INTO worker_instruction_releases VALUES(?,?)').run(release_id,schema_sha256);
    const insertShape=db.prepare('INSERT OR IGNORE INTO worker_instruction_tool_shapes VALUES(?,?,?)');
    for(const [tool,digest] of Object.entries(digests))insertShape.run(release_id,tool,digest);
    const insertInput=db.prepare('INSERT OR IGNORE INTO worker_instruction_input_shapes VALUES(?,?,?)');
    for(const [tool,digest] of Object.entries(inputDigests))insertInput.run(release_id,tool,digest);
  }
  if(recordNow) record();
  const at=()=>new Date(now()).toISOString();
  const verified=principal=>principal&&!principal.local&&typeof principal.subject==='string'&&
    typeof principal.worker==='string'&&principal.subject.length>0&&principal.worker.length>0;
  const key=p=>sha(JSON.stringify([p.issuer??null,p.subject,p.client_id??null,p.connection_id??null]));
  const metadata={version,release_id,instructions_sha256,schema_sha256,event_id};
  const pending=(principal,{tool}={})=>{
    if(!verified(principal))return null;
    const snapshot=()=>({...metadata,instructions,delivery:'included_in_response_not_acknowledged'});
    // Claim/get are the durable reference. A queue poll only receives the one-time
    // notice; a worker that cannot echo the stamp should not see a refresh prompt on every poll.
    if(tool==='claim'||tool==='get')return snapshot();
    const receipt=db.prepare(`SELECT sent_at,acknowledged_at FROM worker_instruction_receipts
      WHERE release_id=? AND worker=? AND principal_key=?`).get(release_id,principal.worker,key(principal));
    return receipt?.sent_at||receipt?.acknowledged_at?null:snapshot();
  };
  function sent(principal){
    if(!verified(principal))return false;
    db.prepare(`INSERT INTO worker_instruction_receipts(release_id,worker,principal_key,sent_at) VALUES(?,?,?,?)
      ON CONFLICT(release_id,worker,principal_key) DO UPDATE SET sent_at=COALESCE(sent_at,excluded.sent_at)`)
      .run(release_id,principal.worker,key(principal),at());
    return true;
  }
  const matchesCurrent=(principal,claimed)=>verified(principal)&&claimed?.release_id===release_id&&
    claimed.instructions_sha256===instructions_sha256&&claimed.schema_sha256===schema_sha256;
  function observed(principal,claimed,{worked=false}={}){
    if(!matchesCurrent(principal,claimed))return false;
    const observedAt=at();
    return db.prepare(`UPDATE worker_instruction_receipts SET
      acknowledged_at=COALESCE(acknowledged_at,?), work_observed_at=COALESCE(work_observed_at,?)
      WHERE release_id=? AND worker=? AND principal_key=? AND sent_at IS NOT NULL`)
      .run(observedAt,worked?observedAt:null,release_id,principal.worker,key(principal)).changes===1;
  }
  function refusal(principal,claimed,tool){
    if(!verified(principal)||!claimed||typeof claimed.release_id!=='string'||!stampPattern.test(claimed.release_id))return null;
    const previous=db.prepare('SELECT schema_sha256 FROM worker_instruction_releases WHERE release_id=?').get(claimed.release_id);
    if(!previous||claimed.schema_sha256!==previous.schema_sha256||previous.schema_sha256===schema_sha256)return null;
    const oldShape=db.prepare('SELECT digest FROM worker_instruction_tool_shapes WHERE release_id=? AND tool=?').get(claimed.release_id,tool);
    if(!oldShape||oldShape.digest===digests[tool])return null;
    const priorInput=db.prepare('SELECT digest FROM worker_instruction_input_shapes WHERE release_id=? AND tool=?').get(claimed.release_id,tool);
    // An older full-shape digest alone cannot distinguish wording from input changes.
    if(!priorInput||priorInput.digest===inputDigests[tool])return null;
    return {code:'refresh_your_tools',accepted:false,message:'The reported tool schema belongs to an older installed release.',
      fix:'Explicitly refresh or reconnect this MCP client and run tools/list. On ChatGPT web: Plugins → the existing custom MCP connection → Refresh, then open a new chat. A one-shot client must also update its configured tool name allowlist when names changed.',
      release:metadata};
  }
  async function replayCatalogEvent(principal,{sessionId,toolsListChanged=false,cachedRelease}={},send){
    if(!verified(principal)||!toolsListChanged||typeof sessionId!=='string'||!activationPattern.test(sessionId))return false;
    if(typeof cachedRelease?.release_id!=='string'||!stampPattern.test(cachedRelease.release_id))return false;
    const old=db.prepare('SELECT schema_sha256 FROM worker_instruction_releases WHERE release_id=?').get(cachedRelease.release_id);
    if(!old||cachedRelease.schema_sha256!==old.schema_sha256||old.schema_sha256===schema_sha256)return false;
    const catalogEvent='catalog_'+schema_sha256;
    const scope=key(principal),session=sha(sessionId),sendKey=catalogEvent+scope+session;
    if(db.prepare('SELECT 1 FROM worker_instruction_session_events WHERE release_id=? AND principal_key=? AND session_key=?').get(catalogEvent,scope,session))return false;
    if(sending.has(sendKey))return false;
    sending.add(sendKey);
    try{
      await send({jsonrpc:'2.0',method:'notifications/tools/list_changed',params:{_meta:{[releaseMetadataKey]:{...metadata,event_id:catalogEvent}}}});
      db.prepare('INSERT OR IGNORE INTO worker_instruction_session_events VALUES(?,?,?,?)').run(catalogEvent,scope,session,at());
      return true;
    }finally{sending.delete(sendKey);}
  }
  function status(workers,{currentPrincipals=[]}={}){
    const statusWorkers=[...new Set(workers)].sort().map(worker=>{
      const candidates=new Map(currentPrincipals.filter(p=>p.worker===worker&&verified(p)&&
        [p.issuer,p.client_id,p.connection_id].every(value=>typeof value==='string'&&value.length>0)).map(p=>[key(p),p]));
      const selected=candidates.size===1?candidates.keys().next().value:null;
      const query=db.prepare(`SELECT sent_at,acknowledged_at,work_observed_at FROM worker_instruction_receipts
        WHERE release_id=? AND worker=? AND principal_key=?`);
      const evidence=selected===null?undefined:query.get(release_id,worker,selected);
      const historical=db.prepare(`SELECT COUNT(*) n FROM worker_instruction_receipts
        WHERE release_id=? AND worker=? AND (? IS NULL OR principal_key<>?)`).get(release_id,worker,selected,selected).n;
      return {worker,identity_binding:selected===null?'unknown':'current',historical_receipt_count:historical,
        sent_at:null,acknowledged_at:null,work_observed_at:null,...evidence};
    });
    return {...metadata,activation_bound:qualifiedActivation,workers:statusWorkers,
      canary_pass:qualifiedActivation&&statusWorkers.length>0&&statusWorkers.every(w=>w.identity_binding==='current'&&w.acknowledged_at!==null)};
  }
  return {metadata,record,pending,sent,observed,matchesCurrent,refusal,replayCatalogEvent,status};
}
