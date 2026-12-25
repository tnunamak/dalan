import { defaultPath } from './paths.mjs';
import { readEnv } from './env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { writeAtomic } from './as-files.mjs';
import { parseExecution, ADAPTER_QUALIFICATIONS } from './execution.mjs';

const fail=message=>{throw new Error(`workers: ${message}`);};
const object=(v,keys)=>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).some(k=>!keys.includes(k))) fail(`expected object with keys ${keys.join(', ')}`);};
const text=v=>{if(typeof v!=='string'||!v||v.length>2048) fail('connection fields must be non-empty strings');return v;};
// The built-in legacy worker is the hosted worker, which holds its own GitHub access.
const legacyWorker={connections:[],capabilities:new Set(['t3']),guidance:'resume',unmediatedEffects:true};
// Enrollment never revives an ended relationship. A new relationship requires an explicit future transition.
export function ensureWorkerRelationship(db,worker,pattern='outbound_only') {
  db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM relationships WHERE counterpart_ref=?)`)
    .run(`rel_${randomUUID()}`,JSON.stringify(['requester']),worker,pattern,'unknown','none',new Date().toISOString(),worker);
}
// The explicit transition enrollment must never perform (R-29): a human-confirmed
// pairing approval (connect approve) for a worker whose relationship ended starts
// a NEW relationship row with a new id under that pairing's standing scope. The
// ended row, its ended_at and any revocation are never changed or reused. A worker
// with a live relationship keeps it; approving again creates nothing.
export function startWorkerRelationshipAfterApproval(db,worker,pattern='outbound_only') {
  db.prepare(`INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at)
    SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM relationships WHERE counterpart_ref=? AND ended_at IS NULL)`)
    .run(`rel_${randomUUID()}`,JSON.stringify(['requester']),worker,pattern,'unknown','none',new Date().toISOString(),worker);
}
// finish_handoff: true | {wait_ms, max_jobs, idle_lease_ms, lease, only_when_empty, on_poll}.
// idle_lease_ms (1000..120000, default 120000) is how long a handed job may stay untouched before it returns to the queue.
// max_jobs (1..8, default 1) is how many jobs one finish may hand over: it refills every lane the finish frees, up to the free lanes.
// declaredMaxJobs is present only when max_jobs was written explicitly: it is the worker's declared bound for route width (M-084);
// finish_handoff:true or an object without max_jobs declares nothing, so the default 1 must not narrow a route.
// only_when_empty (default false): hand a job over only when nothing was queued at the finish, that is, after the wait. With work queued the
// reply is the plain list hint, and the worker claims for itself. A worker that lists and claims by itself after every finish ignores a handed
// job most of the time, and the ignored claim hides the job for idle_lease_ms.
// ChatGPT documents no tool-call timeout and users report about 60 s, so the wait stays well below that.
export const FINISH_HANDOFF_WAIT_MS=20000, FINISH_HANDOFF_MAX_WAIT_MS=45000, FINISH_HANDOFF_MAX_JOBS=8, FINISH_HANDOFF_MIN_IDLE_LEASE_MS=1000, FINISH_HANDOFF_MAX_IDLE_LEASE_MS=120000;
function parseFinishHandoff(value,name) {
  if(value===undefined||value===false) return null;
  if(value===true) return {waitMs:FINISH_HANDOFF_WAIT_MS,maxJobs:1,idleLeaseMs:FINISH_HANDOFF_MAX_IDLE_LEASE_MS};
  object(value,['wait_ms','max_jobs','idle_lease_ms','only_when_empty','lease','on_poll']);
  const lease=value.lease===undefined?'idle':value.lease;
  if(lease!=='idle'&&lease!=='working') fail(`${name}.finish_handoff.lease must be 'idle' or 'working'`);
  if(lease==='working'&&value.idle_lease_ms!==undefined) fail(`${name}.finish_handoff.idle_lease_ms cannot be used with lease 'working'`);
  const waitMs=value.wait_ms===undefined?FINISH_HANDOFF_WAIT_MS:value.wait_ms;
  if(!Number.isInteger(waitMs)||waitMs<0||waitMs>FINISH_HANDOFF_MAX_WAIT_MS) fail(`${name}.finish_handoff.wait_ms must be an integer from 0 to ${FINISH_HANDOFF_MAX_WAIT_MS}`);
  const maxJobs=value.max_jobs===undefined?1:value.max_jobs;
  if(!Number.isInteger(maxJobs)||maxJobs<1||maxJobs>FINISH_HANDOFF_MAX_JOBS) fail(`${name}.finish_handoff.max_jobs must be an integer from 1 to ${FINISH_HANDOFF_MAX_JOBS}`);
  const idleLeaseMs=value.idle_lease_ms===undefined?FINISH_HANDOFF_MAX_IDLE_LEASE_MS:value.idle_lease_ms;
  if(!Number.isInteger(idleLeaseMs)||idleLeaseMs<FINISH_HANDOFF_MIN_IDLE_LEASE_MS||idleLeaseMs>FINISH_HANDOFF_MAX_IDLE_LEASE_MS) fail(`${name}.finish_handoff.idle_lease_ms must be an integer from ${FINISH_HANDOFF_MIN_IDLE_LEASE_MS} to ${FINISH_HANDOFF_MAX_IDLE_LEASE_MS}`);
  if(value.only_when_empty!==undefined&&typeof value.only_when_empty!=='boolean') fail(`${name}.finish_handoff.only_when_empty must be true or false`);
  if(value.on_poll!==undefined&&typeof value.on_poll!=='boolean') fail(`${name}.finish_handoff.on_poll must be true or false`);
  if(value.on_poll&&lease!=='working') fail(`${name}.finish_handoff.on_poll requires lease 'working'`);
  return {waitMs,maxJobs,...(value.max_jobs!==undefined?{declaredMaxJobs:maxJobs}:{}),...(lease==='working'?{lease}:{idleLeaseMs,...(value.idle_lease_ms!==undefined?{declaredIdleLeaseMs:idleLeaseMs}:{})}),...(value.only_when_empty?{onlyWhenEmpty:true}:{}),...(value.on_poll?{onPoll:true}:{})};
}
// pending_wait: true or {max_wait_ms}. Lets list_pending wait up to its wait_ms argument (capped here) for work when nothing is listed,
// so a chat worker is not ended by its first empty listing. Chat clients end a held tool call after about 60 s to 240 s, so the cap is 45 s.
export const PENDING_WAIT_DEFAULT_MS=20000, PENDING_WAIT_MAX_MS=45000;
function parsePendingWait(value,name) {
  if(value===undefined||value===false) return null;
  if(value===true) return {maxWaitMs:PENDING_WAIT_DEFAULT_MS};
  object(value,['max_wait_ms']);
  const maxWaitMs=value.max_wait_ms===undefined?PENDING_WAIT_DEFAULT_MS:value.max_wait_ms;
  if(!Number.isInteger(maxWaitMs)||maxWaitMs<1||maxWaitMs>PENDING_WAIT_MAX_MS) fail(`${name}.pending_wait.max_wait_ms must be an integer from 1 to ${PENDING_WAIT_MAX_MS}`);
  return {maxWaitMs};
}
const repoPart=/^[A-Za-z0-9_.-]+$/;
function validRepoName(repo) {
  if(typeof repo!=='string'||repo.split('/').length!==2) return false;
  return repo.split('/').every(part=>repoPart.test(part)&&part!=='.'&&part!=='..'&&!part.includes('..'));
}
export function parseRepoPattern(pattern) {
  if(typeof pattern!=='string'||!pattern) fail('repos must contain exact OWNER/REPO entries');
  if(!validRepoName(pattern)) fail(`invalid repository "${pattern}"; use exact OWNER/REPO (wildcards are unsupported)`);
  return pattern;
}
function normalizeRepoSettings(config,name) {
  if(Object.hasOwn(config,'repo_access')) fail(`${name}.repo_access is unsupported; use an exact repos list`);
  if(Object.hasOwn(config,'denied_repos')) fail(`${name}.denied_repos is unsupported; use an exact repos list`);
  const hasRepos=Object.hasOwn(config,'repos');
  if(hasRepos&&(!Array.isArray(config.repos)||config.repos.some(r=>typeof r!=='string'))) fail(`${name}.repos must be an array of exact OWNER/REPO entries`);
  const repos=hasRepos?config.repos.map(parseRepoPattern):[];
  if(repos&&new Set(repos.map(r=>r.toLowerCase())).size!==repos.length) fail(`${name}.repos must not contain duplicate repositories`);
  return {repos};
}
function repoMatches(pattern,repo) {
  if(!validRepoName(repo)) return false;
  const [owner,name]=repo.split('/'),[allowedOwner,allowedName]=pattern.split('/');
  return owner.toLowerCase()===allowedOwner.toLowerCase()&&name.toLowerCase()===allowedName.toLowerCase();
}
// Only configuration loading chooses legacy semantics; claims record the returned lane scope as a fact.
export const LEGACY_PROFILE={legacy:true,workers:new Map([['dot',legacyWorker]]),resolve:()=> 'dot',laneScope:'subject',defaultExecution:'host',
  allowsRepo:()=>false,repoPolicy:worker=>worker==='dot'?{mode:'exact',repos:[]}:null};
// An existing install is a database that already carries a schema. An empty or schema-less bridge.db (a touched file,
// a restore step) is not one. The check opens read-only, so it never creates or modifies the file.
export function hasInstalledDatabase(file) {
  let db;
  try {
    if(!fs.statSync(file).size) return false;
    db=new DatabaseSync(file,{readOnly:true});
    return db.prepare('PRAGMA user_version').get().user_version>0;
  } catch { return false; }
  finally { try { db?.close(); } catch {} }
}
// `dalan init --legacy` writes this file next to the generated authorization-server files. The server treats it as the
// owner's explicit choice of the single-worker legacy profile, so a first start needs no environment variable.
export const LEGACY_MARKER_FILE='legacy-profile';
export const legacyMarkerPath=configDir=>path.join(configDir,LEGACY_MARKER_FILE);
export function writeLegacyMarker(configDir) { writeAtomic(legacyMarkerPath(configDir),'legacy\n'); }
export function parseWorkers(value,{builtin=false,builtinConnectionIds}={}) {
  object(value,['workers','default_execution']); object(value.workers,Object.keys(value.workers??{}));
  const workers=new Map();
  for(const [name,config] of Object.entries(value.workers)) {
    if(name==='pool'||name==='unknown') fail(`worker name "${name}" is reserved and unsupported`);
    if(!/^[a-z][a-z0-9_-]{0,31}$/.test(name)) fail('invalid worker name');
    if(Object.hasOwn(config??{},'pool')) fail(`${name}.pool is not supported`);
    object(config,['connections','capabilities','guidance','repos','repo_access','denied_repos','destination','workspaceAllowed','adapter','finish_handoff','pending_wait','auto_implementation','max_concurrent','publish','unmediated_effects','worker_push']);
    // worker_push (v3 Amendment 12): the owner lets Dalan's job guidance tell this worker it may push a branch under its own
    // access. Off unless exactly true; `publish` above no longer grants any guidance and is kept only so old files still load.
    if(config.worker_push!==undefined&&typeof config.worker_push!=='boolean') fail(`${name}.worker_push must be boolean`);
    if(config.publish!==undefined&&!['patch','draft_pr'].includes(config.publish)) fail(`${name}.publish must be "patch" or "draft_pr"`);
    const finishHandoff=parseFinishHandoff(config.finish_handoff,name);
    const pendingWait=parsePendingWait(config.pending_wait,name);
    if(Object.hasOwn(config,'max_concurrent')&&(!Number.isSafeInteger(config.max_concurrent)||config.max_concurrent<1||config.max_concurrent>8)) fail(`${name}.max_concurrent must be an integer from 1 to 8`);
    if(Object.hasOwn(config,'adapter')&&(typeof config.adapter!=='string'||!Object.hasOwn(ADAPTER_QUALIFICATIONS,config.adapter))) fail(`${name}.adapter must name a qualified adapter: ${Object.keys(ADAPTER_QUALIFICATIONS).join(', ')}`);
    const repoSettings=normalizeRepoSettings(config,name);
    if(config.guidance!==undefined&&config.guidance!=='resume') fail(`${name}.guidance may only be "resume"`);
    if(builtin&&config.connections!==undefined&&!(Array.isArray(config.connections)&&!config.connections.length)) fail(`${name}.connections must be absent in built-in mode; connections are recorded by dalan connect approve`);
    if(!builtin&&(!Array.isArray(config.connections)||!config.connections.length)) fail(`${name} needs connections`);
    const connections=(builtin?[]:config.connections).map(record=>{
      object(record,['issuer','subject','client_id','connection_id']);
      const result=Object.fromEntries(Object.entries(record).map(([k,v])=>[k,text(v)]));
      text(result.issuer);
      // The operator names the principal. connection_id and client_id only narrow it, so a record without a subject would
      // let any other allowed subject that presents the same pin become this worker.
      if(!result.subject) fail(`${name}: every connection record needs a subject; add "subject" (the token's sub claim) to the record`);
      text(result.subject);
      if(!result.connection_id) text(result.client_id);
      return result;
    });
    if(config.workspaceAllowed!==undefined&&typeof config.workspaceAllowed!=='boolean') fail(`${name}.workspaceAllowed must be boolean`);
    // auto_implementation: the owner lets the bridge pick this worker for implementation work that names no worker.
    if(config.auto_implementation!==undefined&&typeof config.auto_implementation!=='boolean') fail(`${name}.auto_implementation must be boolean`);
    // unmediated_effects: the owner declares whether this worker can act outside Dalan with its own credentials (for
    // example push to GitHub). A missing entry counts as true: that is the cautious value, and the job's record says so.
    if(config.unmediated_effects!==undefined&&typeof config.unmediated_effects!=='boolean') fail(`${name}.unmediated_effects must be boolean`);
    const caps=config.capabilities??[];
    if(!Array.isArray(caps)||caps.some(c=>c!=='t3')) fail('capabilities may only contain t3');
    workers.set(name,{connections,...(config.publish!==undefined?{publish:config.publish}:{}),workerSelfPush:config.worker_push===true,capabilities:new Set(caps),...(config.adapter!==undefined?{adapter:config.adapter}:{}),...(config.workspaceAllowed!==undefined?{workspaceAllowed:config.workspaceAllowed}:{}),...(config.auto_implementation===true?{autoImplementation:true}:{}),...(config.guidance?{guidance:config.guidance}:{}),...(finishHandoff?{finishHandoff}:{}),...(pendingWait?{pendingWait}:{}),...(config.max_concurrent!==undefined?{maxConcurrent:config.max_concurrent}:{}),unmediatedEffects:config.unmediated_effects??true,...repoSettings,
      ...(Object.hasOwn(config,'destination')?{destination:parseDestinationDeclaration(config.destination)}:{})});
  }
  if(!workers.size) fail('workers must not be empty');
  const defaultExecution=value.default_execution===undefined?'none':parseExecution(value.default_execution,'workers: default_execution');
  return {workers,...(builtin&&builtinConnectionIds?{builtinConnectionIds}:{}),laneScope:'worker',defaultExecution,allowsRepo(worker,repo){
    const setting=workers.get(worker);
    if(!setting||!validRepoName(repo)) return false;
    return setting.repos.some(pattern=>repoMatches(pattern,repo));
  },repoPolicy(worker){
    const setting=workers.get(worker);
    if(!setting) return null;
    return {mode:'exact',repos:[...setting.repos]};
  },resolve:principal=>{
    if(principal.local&&workers.has('dot')) return 'dot';
    const matches=[];
    for(const [name,worker] of workers) for(const record of worker.connections)
      if(Object.entries(record).every(([key,v])=>principal[key]===v)) matches.push(name);
    if(matches.length!==1) {
      const code=matches.length?'conflicting_connection':'unknown_connection';
      throw Object.assign(new Error(code),{code});
    }
    return matches[0];
  }};
}

const destinationFields=['operator','provider','data_categories','retention','training','terms','region'];
// Both documented legacy spellings and the short spellings are understood.
// Map only for coverage; never rewrite the recorded approval declaration.
export const DESTINATION_DATA_CATEGORIES=Object.freeze({
  assignment:'assignment',assignments:'assignment',repository:'repository',result:'result',results:'result',
});
function categoryWarnings(categories) {
  // Keep the owner-facing string contract and give this warning a stable code.
  return categories?.some(category=>!Object.hasOwn(DESTINATION_DATA_CATEGORIES,category))
    ?['unknown_destination_data_category: Custom data labels do not count toward coverage. Review the worker destination configuration.']
    :[];
}
const missingDestinationDeclaration='No destination declaration: provider, data categories, retention and training are unverified.';
export function destinationSubmissionWarnings(disclosure) {
  return disclosure==null?[missingDestinationDeclaration]:[...disclosure.data_flow_warnings??[]];
}
export function workerDestinationWarnings(profile) {
  return Object.fromEntries([...profile.workers].map(([worker,config])=>[worker,config.destination===undefined
    ?destinationSubmissionWarnings(null):categoryWarnings(config.destination.data_categories)])
    .filter(([,warnings])=>warnings.length));
}
function parseDestinationDeclaration(value) {
  object(value,destinationFields);
  const result={};
  for(const field of destinationFields) {
    const entry=value[field]??null;
    if(field==='data_categories') {
      if(entry!==null&&(!Array.isArray(entry)||entry.length>32||entry.some(x=>typeof x!=='string'||!x.trim()||x.length>256)))
        fail('destination.data_categories must be null or at most 32 nonempty strings');
      result[field]=entry===null?null:[...new Set(entry)].sort();
    } else {
      if(entry!==null&&(typeof entry!=='string'||!entry.trim()||entry.length>2048))
        fail('destination.'+field+' must be null or a nonempty string of at most 2048 characters');
      // An omitted or null region must leave old, approved revisions unchanged.
      if(field!=='region'||entry!==null) result[field]=entry;
    }
  }
  return result;
}
// Read-only owner view. Do not derive declarations from names, connections, or permissions.
export function workerDestinationDeclarations(profile) {
  return Object.fromEntries([...profile.workers].map(([worker,config])=>[
    worker,Object.fromEntries(destinationFields.map(field=>[field,config.destination?.[field]??'undeclared'])),
  ]));
}
// The digest of the connections a worker has now. A retry compares it with the approved snapshot without a full disclosure.
export function connectionsDigest(profile,worker) {
  const connections=profile.builtinConnectionIds
    ? [...new Set(profile.builtinConnectionIds(worker).map(text))].sort()
    : (profile.workers.get(worker).connections??[]).map(connection=>
    JSON.stringify([connection.issuer??null,connection.subject??null,connection.client_id??null,connection.connection_id??null])).sort();
  return 'sha256:'+createHash('sha256').update(JSON.stringify(connections)).digest('hex');
}
// Identity covers the normalized declaration, worker, execution and connection identities.
// Repository policy is a separate current restriction, not part of destination identity.
export function destinationDisclosure(profile,worker,execution,assignment={},{repoConfirmed=()=>false}={}) {
  if(!profile?.workers||!profile.workers.has(worker))throw new Error('destination configuration unavailable for worker '+worker);
  const declaration=profile.workers.get(worker).destination;
  if(declaration===undefined)return null;
  // Built-in mode records connections through dalan connect approve, so a
  // worker's configured connections are always empty there; the live set can
  // only come from the callback. Without it the disclosure would silently bind
  // the digest of the empty set, so refuse loudly instead. External-OAuth
  // workers always carry non-empty configured connections, so they never hit
  // this branch.
  if(typeof profile.builtinConnectionIds!=='function'&&(profile.workers.get(worker).connections??[]).length===0)
    throw new Error('destination live-connection callback required for worker '+worker+' in built-in mode');
  const connections_digest=connectionsDigest(profile,worker);
  const identity={schema_version:1,worker,execution,connections_digest,declaration:parseDestinationDeclaration(declaration)};
  const revision='sha256:'+createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  const repositories=(assignment.inputs??[]).filter(input=>input?.github_repo!==undefined).map(input=>input.github_repo);
  // Advisory only, deliberately outside identity/revision: warn the owner when
  // the declared data flow does not cover what this job sends, without
  // invalidating existing approvals or blocking older workers.
  const jobCategories=['assignment',...(repositories.length?['repository']:[])];
  const declared=identity.declaration;
  const canonicalCategories=new Set(declared.data_categories
    ?.filter(category=>Object.hasOwn(DESTINATION_DATA_CATEGORIES,category))
    .map(category=>DESTINATION_DATA_CATEGORIES[category]));
  const data_flow_warnings=[
    ...categoryWarnings(declared.data_categories),
    ...(declared.data_categories===null
      ?['data_categories undeclared: cannot confirm this worker may receive '+jobCategories.join(', ')+' data']
      :jobCategories.filter(c=>!canonicalCategories.has(c))
        .map(c=>'data category not declared for this worker: '+c)),
    ...['provider','retention','training'].filter(f=>declared[f]==null)
      .map(f=>f+' undeclared for this worker'),
  ];
  return {...identity,revision,data_flow_warnings,
    assurance:{worker:'checked',execution:'checked',...Object.fromEntries(destinationFields.map(field=>[field,identity.declaration[field]==null?'unknown':'declared']))},
    policy:{assurance:'checked',allowed:repositories.every(repo=>profile.allowsRepo(worker,repo)||repoConfirmed(repo)),repositories}};
}
export function destinationDifferences(approved,current) {
  const fields=['worker','execution','connections_digest',...destinationFields];
  return fields.flatMap(field=>{
    const before=destinationFields.includes(field)?approved?.declaration?.[field]??null:approved?.[field]??null;
    const after=destinationFields.includes(field)?current?.declaration?.[field]??null:current?.[field]??null;
    return JSON.stringify(before)===JSON.stringify(after)?[]:[{field,approved:before,current:after}];
  });
}
export function destinationError(details) {
  return Object.assign(new Error(JSON.stringify(details)),{destination:details});
}

export function loadWorkers(file=readEnv('DALAN_WORKERS_FILE')||defaultPath(os.homedir(),'.config/dot-bridge/workers.json'),options={}) {
  try {
    if((fs.statSync(file).mode&0o777)!==0o600) fail('file must be mode 0600');
    const {auditGrants=false,...parseOptions}=options;
    const profile=parseWorkers(JSON.parse(fs.readFileSync(file,'utf8')),parseOptions);
    if(auditGrants) auditProfileGrants(file,profile,parseOptions);
    return profile;
  } catch(error) {if(error.code==='ENOENT') return legacyRepoProfile(file,options.auditGrants===true);throw error;}
}
export function loadOwnerWorkers(file=readEnv('DALAN_WORKERS_FILE')||defaultPath(os.homedir(),'.config/dot-bridge/workers.json')) {
  try {
    if((fs.statSync(file).mode&0o777)!==0o600) fail('file must be mode 0600');
    return parseOwnerWorkers(JSON.parse(fs.readFileSync(file,'utf8')));
  } catch(error) { if(error.code==='ENOENT') return legacyRepoProfile(file);throw error; }
}
// Read-only effective policy for export/migration. Never reconcile or checkpoint the source.
export function loadEffectiveOwnerWorkers(file) {
  const profile=loadOwnerWorkers(file);
  const current=new Map([...profile.workers.keys()].map(name=>[name,profile.repoPolicy(name).repos]));
  const {applied,unaudited}=evaluateGrants(file,current,false,null);
  return {...profile,deniedRepoGrants:unaudited,
    repoPolicy(worker) {return profile.workers.has(worker)?{mode:'exact',repos:[...(applied.get(worker)??[])]}:null;},
    allowsRepo(worker,repo) {return (applied.get(worker)??[]).some(pattern=>repoMatches(pattern,repo));},
  };
}
function parseOwnerWorkers(value) {
  const entries=Object.values(value?.workers??{});
  // Built-in profiles permit both absent and empty connection arrays. Only persisted records imply external OAuth.
  const external=entries.some(worker=>Array.isArray(worker?.connections)&&worker.connections.length>0);
  return parseWorkers(value,{builtin:!external});
}
// Both worker transport and delegated outbound execution use this role
// exclusion before their existing per-connection/per-claim checks.
export function canUseWorkerConnection(worker,connection,{requesterOnly,requesterConnections}={}) {
  return !requesterConnections?.has(connection)&&
    !(requesterOnly&&(worker===requesterOnly.worker||connection===requesterOnly.connection));
}
export function resolveWorker(profile,principal,authority) {
  const name=principal.builtin?principal.connection?.worker:profile.resolve(principal);
  if(!canUseWorkerConnection(name,principal.connection_id,authority))
    throw Object.assign(new Error('requester_only_connection'),{code:'requester_only_connection'});
  if(principal.builtin&&(typeof name!=='string'||!profile.workers.has(name)))
    throw Object.assign(new Error('unknown_connection'),{code:'unknown_connection'});
  return name;
}
export const visibleTargets=(profile,worker)=>profile.workers.has(worker)?[worker]:[];
export const canSee=(profile,worker,target)=>profile.workers.has(worker)&&worker===target;
// The workers Dalan may choose for a job whose sender named none, never one made for a lender. Once the owner marked any
// worker auto_implementation, implementation work goes only to the marked ones, at the first choice and at every hand-over.
export const choosableWorkers=(profile,scope)=>{
  const names=ownWorkers(profile), marked=names.filter(name=>profile.workers.get(name).autoImplementation===true);
  return scope==='implementation'&&marked.length?marked:names;
};
export const hasCapability=(profile,worker,capability)=>profile.workers.get(worker)?.capabilities.has(capability)===true;
export function assertTarget(profile,worker) {
  if(worker==='pool') throw new Error('worker "pool" is not supported');
  if(!profile.workers.has(worker)) {
    const names=ownWorkerNames(profile);
    throw new Error(`unknown worker "${worker}"; ${names===null?`${unreadLenders}, so it lists none`:`configured workers: ${names.join(', ')}. Leave out the worker, or name one of these.`}`);
  }
  return worker;
}
// What a new entry declares until the owner says otherwise: treat the worker as able to act outside Dalan with its own
// credentials, as a missing entry also counts. Written out so that the owner sees the setting.
export const NEW_WORKER=Object.freeze({unmediated_effects:true});
// One source of truth for a fresh generic host: one named worker, no t3 capability, no host execution. Never overwrites.
export function writeGenericProfile(file,name,{workspaceAllowed=false}={}) {
  parseWorkers({workers:{[name]:{}}},{builtin:true});
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  try { fs.writeFileSync(file,`${JSON.stringify({workers:{[name]:{repos:[],...NEW_WORKER,...(workspaceAllowed?{workspaceAllowed:true}:{})}},default_execution:'none'},null,2)}\n`,{mode:0o600,flag:'wx'}); }
  catch(error) { if(error.code==='EEXIST') throw new Error(`${file} already exists; init does not overwrite a worker profile`); throw error; }
  fs.chmodSync(file,0o600);
  return file;
}
// One private journal commits the seed and its audit together. Profile publication is
// restartable; an interrupted migration reuses this seed instead of scanning again.
export const workerRepoMigrationFile = file => path.join(path.dirname(file), path.basename(file, '.json') + '-repos.json');
function readRepoMigration(file) {
  const journal=workerRepoMigrationFile(file);
  let stat;
  try {stat=fs.lstatSync(journal);} catch(error) {if(error.code==='ENOENT')return null;throw error;}
  if(!stat.isFile()||(stat.mode&0o777)!==0o600||(typeof process.getuid==='function'&&stat.uid!==process.getuid()))fail('repository migration journal must be an owned mode-0600 regular file');
  let value;try {value=JSON.parse(fs.readFileSync(journal,'utf8'));} catch {fail('repository migration journal is not valid JSON');}
  object(value,['version','entries']);
  if(value.version!==1||!Array.isArray(value.entries))fail('invalid repository migration journal');
  const seen=new Set();
  for(const entry of value.entries) {
    object(entry,['worker','kind','repos','complete','event','queued_repositories']);
    if(!/^[a-z][a-z0-9_-]{0,31}$/.test(entry.worker)||seen.has(entry.worker)||!['legacy','profile'].includes(entry.kind)||typeof entry.complete!=='boolean')fail('invalid repository migration entry');
    seen.add(entry.worker);
    normalizeRepoSettings({repos:entry.repos},entry.worker);
    object(entry.event,['event_id','at','actor','worker','before','after']);
    object(entry.event.actor,['host_uid']);object(entry.event.before,['mode','repos']);object(entry.event.after,['mode','repos']);
    if(typeof entry.event.at!=='string'||!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(entry.event.at)||!Number.isFinite(Date.parse(entry.event.at))||!entry.event.actor||!(entry.event.actor.host_uid===null||Number.isSafeInteger(entry.event.actor.host_uid)&&entry.event.actor.host_uid>=0))fail('invalid repository migration audit identity');
    if(entry.event?.worker!==entry.worker||entry.event.before?.mode!=='legacy-any'||entry.event.before.repos!==null||entry.event.after?.mode!=='exact'||!Array.isArray(entry.event.after.repos)||entry.event.after.repos.some(repo=>!validRepoName(repo))||!/^[0-9a-f-]{36}$/.test(entry.event.event_id))fail('invalid repository migration audit');
    if(entry.queued_repositories!==undefined) {
      if(!Array.isArray(entry.queued_repositories))fail('invalid queued repository evidence');
      for(const queued of entry.queued_repositories) {
        object(queued,['repo','request_ids']);
        if(!validRepoName(queued.repo)||!entry.event.after.repos.some(repo=>repo.toLowerCase()===queued.repo.toLowerCase()))fail('queued repository is not in the original seed');
        if(!Array.isArray(queued.request_ids)||!queued.request_ids.length||queued.request_ids.some(id=>typeof id!=='string'||!id)||new Set(queued.request_ids).size!==queued.request_ids.length)fail('invalid queued repository job IDs');
      }
    }
  }
  return value;
}
function legacyRepoProfile(file,auditGrants=false) {
  const entry=readRepoMigration(file)?.entries.find(item=>item.worker==='dot'&&item.kind==='legacy');
  if(!entry)return LEGACY_PROFILE;
  const repos=auditGrants?(reconcileGrants(file,()=>new Map([['dot',readRepoMigration(file)?.entries.find(item=>item.worker==='dot'&&item.kind==='legacy')?.repos??[]]])).applied.get('dot')??[]):entry.repos;
  return {...LEGACY_PROFILE,allowsRepo:(worker,repo)=>worker==='dot'&&repos.some(pattern=>repoMatches(pattern,repo)),
    repoPolicy:worker=>worker==='dot'?{mode:'exact',repos:[...repos],source:'admitted-history'}:null};
}
// Grants that stand in the configuration with no audit record. The audit trail is the migration journal's events followed
// by workers-audit.jsonl; a worker's audited list is the `after` list of its latest event (empty when it has none).
// A hand edit of workers.json (or of the legacy journal) is not a CLI change and writes no event itself.
//
// The audit log is append-only text that a same-user process can delete. Every append therefore also records a checkpoint
// (byte length and SHA-256 of the log, last event id) in a private SQLite file beside it, and that file doubles as the
// lock that serializes every writer of the audit. A log that is missing, shorter than its checkpoint, or whose recorded
// prefix changed fails closed: no event from that history can establish grant authority until an owner recovers it.
// Without a checkpoint (an install that was never audited), the existing list is recorded once. A same-user actor who
// deletes the checkpoint file and the log together leaves an install that looks never-audited; that actor can equally
// rewrite workers.json and the queue, so this check detects accidents and one-sided tampering, not a full compromise.
const auditFileOf=workersFile=>path.join(path.dirname(workersFile),'workers-audit.jsonl');
const checkpointFileOf=workersFile=>path.join(path.dirname(workersFile),'workers-audit-checkpoint.sqlite');
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const CHECKPOINT_SQL='CREATE TABLE IF NOT EXISTS checkpoint(id INTEGER PRIMARY KEY CHECK(id=1),size INTEGER NOT NULL,sha256 TEXT NOT NULL,last_event_id TEXT)';
export const AUDIT_INTEGRITY_HINT='The failed checkpoint makes every existing grant untrusted. Repository changes are paused until a verified matching audit log and checkpoint are restored. Preserve both files for diagnosis.';
// Serializes read, compare and append for every writer of the audit (loaders and the worker allow/deny commands).
export function withAuditLock(workersFile,fn) {
  if(!fs.existsSync(path.dirname(workersFile))) return fn(null);
  const sidecar=checkpointFileOf(workersFile);
  try {fs.closeSync(fs.openSync(sidecar,'wx',0o600));} catch(error) {if(error.code!=='EEXIST')throw error;}
  const stat=fs.lstatSync(sidecar);
  if(!stat.isFile()||(stat.mode&0o777)!==0o600||(typeof process.getuid==='function'&&stat.uid!==process.getuid())) throw new Error('audit checkpoint file is not an owned mode-0600 regular file');
  const db=new DatabaseSync(sidecar);
  try {
    db.exec('PRAGMA busy_timeout=30000');
    db.exec('BEGIN EXCLUSIVE');
    let result;
    try {db.exec(CHECKPOINT_SQL);result=fn(db);} catch(error) {try {db.exec('ROLLBACK');} catch {/* report the original error */}throw error;}
    db.exec('COMMIT');
    return result;
  } finally {db.close();}
}
// null: no checkpoint (never audited). {error}: present but unreadable, which fails closed like a mismatch.
function readCheckpoint(workersFile,db) {
  const read=handle=>handle.prepare('SELECT size,sha256,last_event_id FROM checkpoint WHERE id=1').get()??null;
  if(db) return read(db);
  const sidecar=checkpointFileOf(workersFile);
  if(!fs.existsSync(sidecar)) return null;
  let handle;
  try {
    handle=new DatabaseSync(sidecar,{readOnly:true});
    handle.exec('PRAGMA busy_timeout=30000');
    if(!handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkpoint'").get()) return null;
    return read(handle);
  } catch {return {error:'the audit checkpoint cannot be read'};}
  finally {handle?.close();}
}
function recordCheckpoint(db,auditFile) {
  if(!db) return;
  const bytes=fs.readFileSync(auditFile),lines=bytes.toString('utf8').split('\n').filter(Boolean);
  let last=null;try {last=JSON.parse(lines.at(-1)??'null')?.event_id??null;} catch {/* torn tail; the next load reports it */}
  db.prepare('INSERT OR REPLACE INTO checkpoint(id,size,sha256,last_event_id) VALUES (1,?,?,?)').run(bytes.length,sha256(bytes),last);
}
// One hash per history object: the bytes in memory do not change, the checkpoint is read again each time.
const prefixHashes=new WeakMap();
function prefixHash(history,size) {
  const known=prefixHashes.get(history);
  if(known?.size===size) return known.hash;
  const hash=sha256(history.raw.subarray(0,size));
  prefixHashes.set(history,{size,hash});
  return hash;
}
// The log may be longer than the checkpoint (an append whose checkpoint did not commit), never shorter or different.
function integrityFailure(history,checkpoint) {
  if(!checkpoint) return null;
  const where='the audit log workers-audit.jsonl';
  if(checkpoint.error) return checkpoint.error;
  if(!history.raw) return `${where} is missing or unreadable, but audit events were recorded`;
  if(history.raw.length<checkpoint.size) return `${where} is shorter than its recorded checkpoint (truncated)`;
  if(prefixHash(history,checkpoint.size)!==checkpoint.sha256) return `${where} does not match its recorded checkpoint (changed)`;
  return null;
}
// The service asks for the repository policy on nearly every call, and the log only grows. Reading it again each time
// blocked everybody else for longer than the call itself, so an unchanged log is read once. "Unchanged" is the kernel's
// word (inode, size and change time, which a program cannot set back), and only counts once the last change is older than
// one step of the file system's clock could hide. A decision under the lock always reads the files.
const SETTLED_NS=2_000_000_000n;
let lastHistory=null;
function fileIdentity(file) {
  try {const s=fs.lstatSync(file,{bigint:true});return {key:[s.dev,s.ino,s.mode,s.uid,s.size,s.mtimeNs,s.ctimeNs].join(':'),changed:s.ctimeNs};}
  catch(error) {return error.code==='ENOENT'?{key:'absent',changed:0n}:null;}
}
function historyIdentity(files) {
  const ids=files.map(fileIdentity),now=BigInt(Date.now())*1_000_000n;
  if(ids.some(id=>!id||now-id.changed<SETTLED_NS)) return null;
  return [...files,...ids.map(id=>id.key)].join('\n');
}
function fullRepoHistory(auditFile,workersFile,fresh) {
  const files=[auditFile,workerRepoMigrationFile(workersFile)],read=()=>readWorkerRepoHistory(auditFile,{workersFile,maxBytes:Infinity,keepRaw:true});
  const before=fresh?null:historyIdentity(files);
  if(!before) return read();
  if(lastHistory?.identity===before) return lastHistory.history;
  const history=read();
  // Keep only a sound log that did not change while it was read; a failure is looked at again on the next call.
  lastHistory=history.complete&&!history.error&&historyIdentity(files)===before?{identity:before,history}:null;
  return history;
}
function auditedRepoState(workersFile,db) {
  const auditFile=auditFileOf(workersFile);
  const history=fullRepoHistory(auditFile,workersFile,Boolean(db));
  const checkpoint=readCheckpoint(workersFile,db);
  const integrity_error=integrityFailure(history,checkpoint);
  // A pending seed is also in history.events. If its checkpoint fails, an older seed cannot prove that no later
  // revocation exists in the untrusted log, so discard every event as grant authority until owner recovery.
  const events=integrity_error?[]:history.events;
  const state=new Map();
  for(const event of events) if(event.after.mode==='exact') state.set(event.worker,event.after.repos);
  return {auditFile,history,state,checkpoint,integrity_error};
}
const repoKey=repo=>repo.toLowerCase();
const diffRepos=(from,to)=>{const keys=new Set(from.map(repoKey));return to.filter(repo=>!keys.has(repoKey(repo)));};
function evaluateGrants(workersFile,current,write,db) {
  const {auditFile,history,state,checkpoint,integrity_error}=auditedRepoState(workersFile,db);
  const applied=new Map(),unaudited=[];
  let needsWrite=false;
  for(const [worker,repos] of current) {
    const audited=state.get(worker)??[];
    const added=diffRepos(audited,repos),removed=diffRepos(repos,audited);
    if(!added.length&&!removed.length) {applied.set(worker,[...repos]);continue;}
    let recorded=false;
    if(write&&history.complete&&!integrity_error) {
      needsWrite=true;
      if(db) {
        try {appendWorkerRepoAudit(auditFile,worker,{mode:'exact',repos:audited},{mode:'exact',repos},'config-reconcile',db);recorded=true;}
        catch {/* fail closed below */}
      }
    }
    // A grant takes effect only once its audit event exists. A removal needs no event to be safe.
    applied.set(worker,recorded?[...repos]:repos.filter(repo=>!added.some(grant=>repoKey(grant)===repoKey(repo))));
    if(added.length&&!recorded)unaudited.push({worker,repos:added});
  }
  // Bind an unbound log (no checkpoint yet), or a log longer than its checkpoint, before anything else relies on it.
  if(write&&history.complete&&!integrity_error&&history.raw&&(!checkpoint||checkpoint.size!==history.raw.length)) {
    needsWrite=true;
    if(db) recordCheckpoint(db,auditFile);
  }
  return {applied,unaudited,history,integrity_error,needsWrite};
}
// `readCurrent` returns the current grants per worker. It runs again inside the lock, so a decision never rests on a
// view that a concurrent allow, deny or load has since replaced.
function reconcileGrants(workersFile,readCurrent,{write=true}={}) {
  const first=evaluateGrants(workersFile,readCurrent(),write,null);
  if(!write||!first.needsWrite) return first;
  try {return withAuditLock(workersFile,db=>evaluateGrants(workersFile,readCurrent(),true,db));}
  catch {
    // The lock is unusable: fail closed and apply none of this load's unaudited additions.
    const denied=new Map(first.unaudited.map(item=>[item.worker,item.repos.map(repoKey)]));
    return {...first,applied:new Map([...first.applied].map(([worker,repos])=>[worker,repos.filter(repo=>!(denied.get(worker)??[]).includes(repoKey(repo)))]))};
  }
}
function auditProfileGrants(file,profile,parseOptions) {
  const readCurrent=()=>{
    const fresh=parseWorkers(JSON.parse(fs.readFileSync(file,'utf8')),parseOptions);
    return new Map([...fresh.workers].map(([name,setting])=>[name,setting.repos]));
  };
  const {applied}=reconcileGrants(file,readCurrent);
  for(const [name,setting] of profile.workers) setting.repos=applied.get(name)??[];
}
// Read-only view for doctor and worker list: grants that have no audit record yet, and grants the bridge recorded itself.
export function inspectGrantAudit(file) {
  const readCurrent=()=>{const profile=loadOwnerWorkers(file);return new Map([...profile.workers.keys()].map(name=>[name,profile.repoPolicy(name).repos]));};
  const {unaudited,history,integrity_error}=reconcileGrants(file,readCurrent,{write:false});
  const recorded=history.events.filter(event=>event.source==='config-reconcile'&&diffRepos(event.before.repos??[],event.after.repos??[]).length)
    .map(event=>({event_id:event.event_id,at:event.at,worker:event.worker,repos:diffRepos(event.before.repos??[],event.after.repos??[])}));
  return {unaudited,recorded,history_error:history.error,integrity_error:integrity_error??null};
}
function canonicalMigrationTime(value) {
  const ms=typeof value==='string'?Date.parse(value):NaN;
  if(!Number.isFinite(ms)||new Date(ms).toISOString()!==value) fail('invalid repository migration time: expected canonical UTC timestamp');
  return value;
}

function syncAndRenameWorkerPolicy(temp,file) {
  const fd=fs.openSync(temp,'r');
  try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  fs.renameSync(temp,file);
  const dir=fs.openSync(path.dirname(file),'r');
  try {fs.fsyncSync(dir);} finally {fs.closeSync(dir);}
}

export function seedWorkerRepos(file,db,{existingInstall=true,migrationNow=new Date().toISOString()}={}) {
  let journal=readRepoMigration(file);
  if(!journal) {
    const raw=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
    const names=raw?Object.keys(raw.workers):['dot'];
    const entries=[];
    // One instant for the whole migration, so a job cannot expire between two workers' scans.
    migrationNow=canonicalMigrationTime(migrationNow);
    if(existingInstall)for(const worker of names) {
      if(raw&&Object.hasOwn(raw.workers[worker],'repos'))continue;
      const repos=new Map(),queuedRepositories=new Map();
      // Prior claims and live queued jobs preserve old grants. An expired queued row is no longer live evidence; the
      // service may be offline, so its expiry sweep has not necessarily changed its status yet.
      for(const {request_id,repo,status} of db.prepare(`SELECT a.request_id,json_extract(a.payload,'$.inputs[0].github_repo') AS repo,a.status FROM assignments a
        WHERE a.target_worker=? AND (
          (a.status<>'queued' AND EXISTS (SELECT 1 FROM claims c WHERE c.request_id=a.request_id)) OR
          (a.status='queued' AND a.cancelled_at IS NULL AND (a.valid_until IS NULL OR a.valid_until>? OR
            (COALESCE(a.valid_until_source,'')='queue_p90' AND EXISTS (SELECT 1 FROM claims c WHERE c.request_id=a.request_id))))
        ) ORDER BY repo COLLATE NOCASE,a.request_id`).all(worker,migrationNow)) {
        if(!validRepoName(repo))continue;
        const key=repo.toLowerCase();
        if(!repos.has(key))repos.set(key,repo);
        if(status==='queued') {
          const queued=queuedRepositories.get(key)??{repo,request_ids:[]};
          queued.request_ids.push(request_id);
          queuedRepositories.set(key,queued);
        }
      }
      const exact=[...repos.values()].sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()));
      const queuedExact=[...queuedRepositories.values()].sort((a,b)=>a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()));
      const event={event_id:randomUUID(),at:new Date().toISOString(),actor:{host_uid:typeof process.getuid==='function'?process.getuid():null},worker,
        before:{mode:'legacy-any',repos:null},after:{mode:'exact',repos:exact}};
      // Keep the one-time causal evidence so migrate-repos can show which queued rows justified each repository grant.
      entries.push({worker,kind:raw?'profile':'legacy',repos:exact,complete:!raw,event,queued_repositories:queuedExact});
    }
    const value={version:1,entries},journalFile=workerRepoMigrationFile(file),temp=journalFile+'.'+randomUUID()+'.tmp';
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    try {
      writeAtomic(temp,JSON.stringify(value,null,2)+'\n');
      try {fs.linkSync(temp,journalFile);} catch(error) {if(error.code!=='EEXIST')throw error;}
      const fd=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    } finally {fs.rmSync(temp,{force:true});}
    journal=readRepoMigration(file);
  }
  for(const entry of journal.entries) {
    if(entry.kind!=='profile'||entry.complete)continue;
    // Never overwrite an explicit list, even after a crash between the two publications.
    if(!fs.existsSync(file))fail('worker profile disappeared during repository migration');
    const raw=JSON.parse(fs.readFileSync(file,'utf8'));
    const worker=raw.workers[entry.worker];
    if(worker&&!Object.hasOwn(worker,'repos')) {
      worker.repos=[...entry.repos];
      parseOwnerWorkers(raw);
      // Preserve an operator's existing workers.json symlink.
      writeAtomic(fs.realpathSync(file),JSON.stringify(raw,null,2)+'\n');
    }
    entry.complete=true;
    writeAtomic(workerRepoMigrationFile(file),JSON.stringify(journal,null,2)+'\n');
  }
  return {workers:journal.entries.map(entry=>{
    const queued=new Map((entry.queued_repositories??[]).map(row=>[row.repo.toLowerCase(),row.request_ids]));
    return {worker:entry.worker,mode:'exact',repos:entry.repos,source:'admitted-history',
      seeded_repositories:entry.event.after.repos.map(repo=>({repo,queued_request_ids:queued.get(repo.toLowerCase())??[]}))};
  })};
}
// A grant is recorded before it takes effect, so a grant never stands without its audit event. A removal takes effect
// first: failing closed is safe, and the error then says that the audit event is missing.
function commitRepoPolicyChange(action,auditFile,name,before,after,apply,db) {
  if(action!=='allow') {
    apply();
    try { appendWorkerRepoAudit(auditFile,name,before,after,undefined,db); }
    catch(error) { throw new Error(`repository policy was updated, but ${error.message}`); }
    return;
  }
  try { appendWorkerRepoAudit(auditFile,name,before,after,undefined,db); }
  catch(error) { throw new Error(`repository grant not applied: ${error.message}`); }
  try { apply(); }
  catch(error) {
    // The event now describes a grant that did not happen; add the reverse event so the history stays true.
    try { appendWorkerRepoAudit(auditFile,name,after,before,undefined,db); } catch { /* report the original error */ }
    throw error;
  }
}
// The one rule for a worker name: workers.json, the audit and `dalan service install --worker` all use it.
export const validWorkerName=name=>typeof name==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(name)&&!['pool','unknown'].includes(name);
// Nothing may be appended to an audit that cannot be trusted or whose last record is unfinished: the append would bless it.
function assertAuditAppendable(file,db) {
  const audited=auditedRepoState(file,db);
  if(audited.integrity_error) fail(AUDIT_INTEGRITY_HINT);
  if(!audited.history.complete&&!audited.history.raw) fail('Repository changes are paused because the audit cannot be read.');
  // Do not turn an unfinished audit record into a complete event by adding a separator.
  if(audited.history.raw?.length&&audited.history.raw.at(-1)!==10) fail('Repository changes are paused because the audit has an unfinished last record.');
  return audited;
}
function readWorkersForEdit(file) {
  if(!fs.existsSync(file)) fail(`no ${file}; create the worker profile first with dalan init --worker NAME`);
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()) fail('workers file must be a regular file');
  if((stat.mode&0o777)!==0o600) fail('file must be mode 0600');
  const raw=JSON.parse(fs.readFileSync(file,'utf8'));
  return {raw,profile:parseOwnerWorkers(raw)};
}
// Keep the previous file as workers.json.bak (mode 0600), then replace it atomically.
function writeWorkersWithBackup(file,raw) {
  const backup=`${file}.bak`;
  fs.rmSync(backup,{force:true});
  fs.writeFileSync(backup,fs.readFileSync(file),{mode:0o600,flag:'wx'});
  const temp=`${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp,`${JSON.stringify(raw,null,2)}\n`,{mode:0o600,flag:'wx'});
    fs.chmodSync(temp,0o600);
    syncAndRenameWorkerPolicy(temp,file);
  } finally { fs.rmSync(temp,{force:true}); }
}
// Add `name` with the entry `dalan service install --worker` writes (no repository is granted), and `settings` that narrow
// it. Returns false when the name already exists. The audit line has equal before/after grants and source 'worker-add'.
// `beforeWrite` runs once the entry is certain to be written: not for a name that is configured already, and not for a bad one.
export function addWorker(file,name,settings={},beforeWrite=()=>{}) {
  if(!validWorkerName(name)) fail('invalid worker name');
  return withAuditLock(file,db=>{
    assertAuditAppendable(file,db);
    const {raw,profile}=readWorkersForEdit(file);
    if(profile.workers.has(name)) return false;
    raw.workers[name]={repos:[],...NEW_WORKER,...settings};
    parseOwnerWorkers(raw);
    beforeWrite([...profile.workers.keys()]);
    writeWorkersWithBackup(file,raw);
    const empty={mode:'exact',repos:[]};
    try { appendWorkerRepoAudit(auditFileOf(file),name,empty,empty,'worker-add',db); }
    catch(error) { throw new Error(`worker ${name} was added, but ${error.message}`); }
    return true;
  });
}
// Remove `name`; its repository grants go with it, and the audit line records them as the `before` list so a later add of the
// same name starts from none. Removal never waits for the worker's claimed jobs: the service fences them when told (v3 W6.1).
// `before` gets the owner's own workers, the named one included, just before the removal is written.
export function removeWorker(file,name,authDir,before=()=>{}) {
  if(!validWorkerName(name)) fail('invalid worker name');
  const lenders=authDir?lenderNames(authDir):new Set();
  if(lenders===null) fail(`worker ${name} is not removed: ${unreadLenders}, so it cannot tell whether this is your last one. Run dalan doctor, then try again`);
  return withAuditLock(file,db=>{
    assertAuditAppendable(file,db);
    const {raw,profile}=readWorkersForEdit(file);
    // A lender's name is not a worker of the owner's (app-approval.mjs), so it does not count as another one.
    const own=[...profile.workers.keys()].filter(other=>!lenders.has(other));
    if(!profile.workers.has(name)) fail(`unknown worker "${name}"; configured workers: ${own.join(', ')}`);
    if(profile.workers.size===1||own.length===1&&own[0]===name) fail('cannot remove the only worker; add another first');
    const had={mode:'exact',repos:profile.repoPolicy(name).repos};
    before(own);
    delete raw.workers[name];
    parseOwnerWorkers(raw);
    writeWorkersWithBackup(file,raw);
    try { appendWorkerRepoAudit(auditFileOf(file),name,had,{mode:'exact',repos:[]},'worker-remove',db); }
    catch(error) { throw new Error(`worker ${name} was removed, but ${error.message}`); }
    return true;
  });
}
// Lets every worker that has not decided otherwise use repository tools. A worker the owner set to false stays refused. The audit
// log records repository grants only, so this writes no audit event. `takeBack` names workers that an earlier call changed: they
// are left undecided again.
export function setWorkspaceAllowed(file,takeBack) {
  return withAuditLock(file,()=>{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()) fail('workers file must be a regular file');
    if((stat.mode&0o777)!==0o600) fail('file must be mode 0600');
    const raw=JSON.parse(fs.readFileSync(file,'utf8'));
    parseOwnerWorkers(raw);
    const changed=[];
    for(const [name,setting] of Object.entries(raw.workers)) if(takeBack?takeBack.includes(name)&&setting.workspaceAllowed===true:setting.workspaceAllowed===undefined) {
      setting.workspaceAllowed=takeBack?undefined:true; changed.push(name);
    }
    if(changed.length) {
      parseOwnerWorkers(raw);
      const temp=`${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp,`${JSON.stringify(raw,null,2)}\n`,{mode:0o600,flag:'wx'});
        fs.chmodSync(temp,0o600);
        syncAndRenameWorkerPolicy(temp,file);
      } finally { fs.rmSync(temp,{force:true}); }
    }
    return {workers:changed};
  });
}
// v3 Amendment 12: the owner turns worker push on or off for one worker, next to its repository allowlist in the same file.
// Owner-only like allow and deny: it edits the owner's 0600 file and nothing a requester or worker can reach. The audit log
// records repository grants only, so this writes no audit event.
export function setWorkerSelfPush(file,name,value) {
  if(!validWorkerName(name)) fail('invalid worker name');
  if(typeof value!=='boolean') fail('worker push must be on or off');
  return withAuditLock(file,()=>{
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()) fail('workers file must be a regular file');
    if((stat.mode&0o777)!==0o600) fail('file must be mode 0600');
    const raw=JSON.parse(fs.readFileSync(file,'utf8'));
    const profile=parseOwnerWorkers(raw);
    if(!profile.workers.has(name)) failUnknownWorker(file,profile,name);
    const before=raw.workers[name].worker_push===true;
    if(before!==value) {
      raw.workers[name].worker_push=value;
      parseOwnerWorkers(raw);
      const temp=`${file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp,`${JSON.stringify(raw,null,2)}\n`,{mode:0o600,flag:'wx'});
        fs.chmodSync(temp,0o600);
        syncAndRenameWorkerPolicy(temp,file);
      } finally { fs.rmSync(temp,{force:true}); }
    }
    return {worker:name,worker_push:value,changed:before!==value};
  });
}
export function updateWorkerRepoPolicy(file,name,action,repo) {
  // Validate before taking the lock, then hold it across the read, the audit append and the config write.
  if(!validWorkerName(name)) fail('invalid worker name');
  if(!['allow','deny'].includes(action)) fail('invalid repository policy action');
  if(repo==='--any') fail('--any is unsupported; provide an exact OWNER/REPO');
  parseRepoPattern(repo);
  return withAuditLock(file,db=>{
    assertAuditAppendable(file,db);
    const {applied}=evaluateGrants(file,currentGrants(file),Boolean(db),db);
    return applyWorkerRepoPolicy(file,name,action,repo,db,applied.get(name)??[]);
  });
}
// The grants now in the configuration per worker, read without any loader (so no second lock).
function currentGrants(file) {
  if(fs.existsSync(file)) {
    const profile=parseOwnerWorkers(JSON.parse(fs.readFileSync(file,'utf8')));
    return new Map([...profile.workers].map(([name,setting])=>[name,setting.repos]));
  }
  const journal=readRepoMigration(file);
  return new Map((journal?.entries??[]).filter(entry=>entry.kind==='legacy').map(entry=>[entry.worker,entry.repos]));
}
// Raw configuration retains owner intent; the audit transition carries effective authority only.
export function planWorkerRepoPolicyChange(rawRepos,effectiveRepos,action,repo) {
  const change=repos=>{
    const updated=new Map(repos.map(value=>[repoKey(value),value]));
    if(action==='allow') updated.set(repoKey(repo),repo); else updated.delete(repoKey(repo));
    return [...updated.values()];
  };
  const raw=change(rawRepos);
  const baseline=new Set(effectiveRepos.map(repoKey));
  const before={mode:'exact',repos:rawRepos.filter(value=>baseline.has(repoKey(value)))};
  const after={mode:'exact',repos:change(before.repos)};
  const sameList=(a,b)=>a.length===b.length&&a.every((value,index)=>value===b[index]);
  return {raw,before,after,changed:!sameList(rawRepos,raw)||!sameList(before.repos,after.repos)};
}
function applyWorkerRepoPolicy(file,name,action,repo,db,effectiveRepos) {
  if(!fs.existsSync(file)) {
    const journal=readRepoMigration(file),entry=journal?.entries.find(item=>item.worker===name&&item.kind==='legacy');
    if(!entry)fail('no workers.json and no seeded repos-only policy; see docs/operations.md#legacy-repository-policy-migration (existing installs: dalan worker migrate-repos; new installs: dalan init --worker NAME)');
    const {raw,before,after,changed}=planWorkerRepoPolicyChange(entry.repos,effectiveRepos,action,repo);
    if(!changed)return after;
    entry.repos=raw;
    commitRepoPolicyChange(action,path.join(path.dirname(file),'workers-audit.jsonl'),name,before,after,
      ()=>writeAtomic(workerRepoMigrationFile(file),JSON.stringify(journal,null,2)+'\n'),db);
    return after;
  }
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()) fail('workers file must be a regular file');
  if((stat.mode&0o777)!==0o600) fail('file must be mode 0600');
  const raw=JSON.parse(fs.readFileSync(file,'utf8'));
  const parseProfile=()=>parseOwnerWorkers(raw);
  const profile=parseProfile();
  if(!profile.workers.has(name)) failUnknownWorker(file,profile,name);
  const selected=raw.workers[name];
  const {raw:rawRepos,before,after,changed}=planWorkerRepoPolicyChange(normalizeRepoSettings(selected,name).repos,effectiveRepos,action,repo);
  if(!changed)return after;
  selected.repos=rawRepos;
  parseProfile();
  commitRepoPolicyChange(action,path.join(path.dirname(file),'workers-audit.jsonl'),name,before,after,()=>{
    const temp=`${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp,`${JSON.stringify(raw,null,2)}\n`,{mode:0o600,flag:'wx'});
      fs.chmodSync(temp,0o600);
      syncAndRenameWorkerPolicy(temp,file);
    } finally { fs.rmSync(temp,{force:true}); }
  },db);
  return after;
}
function appendWorkerRepoAudit(auditFile,worker,before,after,source,db) {
  const event={event_id:randomUUID(),at:new Date().toISOString(),actor:{host_uid:typeof process.getuid==='function'?process.getuid():null},worker,before,after,...(source?{source}:{})};
  try {
    const flags=fs.constants.O_APPEND|fs.constants.O_CREAT|fs.constants.O_WRONLY|(fs.constants.O_NOFOLLOW??0);
    const fd=fs.openSync(auditFile,flags,0o600);
    try {
      if(!fs.fstatSync(fd).isFile()) throw new Error('audit path is not a regular file');
      fs.fchmodSync(fd,0o600);
      const bytes=Buffer.from(JSON.stringify(event)+'\n');
      for(let offset=0;offset<bytes.length;) {
        const written=fs.writeSync(fd,bytes,offset,bytes.length-offset);
        if(!Number.isSafeInteger(written)||written<=0||written>bytes.length-offset) throw new Error('audit append made no valid progress');
        offset+=written;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const dirfd=fs.openSync(path.dirname(auditFile),'r');try{fs.fsyncSync(dirfd);}finally{fs.closeSync(dirfd);}
    recordCheckpoint(db,auditFile);
  } catch(error) { throw new Error(`its audit event could not be written to ${auditFile}: ${error.message}`); }
}
// A bounded snapshot of history must never make the current policy unavailable.
export function readWorkerRepoHistory(file,{workersFile=path.join(path.dirname(file),'workers.json'),maxBytes=1024*1024,keepRaw=false}={}) {
  let seeded=[],seedError=null;
  try {seeded=readRepoMigration(workersFile)?.entries.map(entry=>entry.event)??[];} catch {seedError='repository migration audit unavailable';}
  let fd;
  try {
    if(fs.lstatSync(file).isSymbolicLink()) throw new Error('unsafe audit file');
    fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||(stat.mode&0o777)!==0o600||(typeof process.getuid==='function'&&stat.uid!==process.getuid())) throw new Error('unsafe audit file');
    const offset=Math.max(0,stat.size-maxBytes),bytes=Buffer.alloc(stat.size-offset);
    let read=0;
    while(read<bytes.length) {const n=fs.readSync(fd,bytes,read,bytes.length-read,offset+read);if(!n)break;read+=n;}
    let text=bytes.subarray(0,read).toString('utf8'),complete=offset===0&&read===bytes.length,error=null;
    if(offset>0)text=text.slice(text.indexOf('\n')+1);
    if(text&&!text.endsWith('\n')) {text=text.slice(0,text.lastIndexOf('\n')+1);complete=false;error='incomplete audit record; history counts are unknown';}
    const events=[];
    const snapshot=value=>value&&typeof value==='object'&&(
      (value.mode==='legacy-any'&&value.repos===null)||
      (value.mode==='exact'&&Array.isArray(value.repos)&&value.repos.every(validRepoName)));
    for(const line of text.split('\n').filter(Boolean)) {
      try {
        const event=JSON.parse(line);
        if(!/^[0-9a-f-]{36}$/.test(event?.event_id)||typeof event.at!=='string'||!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(event.at)||!Number.isFinite(Date.parse(event.at))||
          !/^[a-z][a-z0-9_-]{0,31}$/.test(event.worker)||!event.actor||!(event.actor.host_uid===null||Number.isSafeInteger(event.actor.host_uid)&&event.actor.host_uid>=0)||!snapshot(event.before)||!snapshot(event.after)) throw new Error('invalid record');
        const project=value=>({mode:value.mode,repos:value.repos});
        events.push({event_id:event.event_id,at:event.at,actor:{host_uid:event.actor.host_uid},worker:event.worker,before:project(event.before),after:project(event.after),...(['config-reconcile','worker-add','worker-remove'].includes(event.source)?{source:event.source}:{})});
      } catch {complete=false;error='invalid audit record; history counts are unknown';}
    }
    return {events:[...seeded,...events],complete:complete&&!seedError,error:error??seedError,...(keepRaw&&offset===0?{raw:bytes.subarray(0,read)}:{})};
  } catch(error) {
    return error.code==='ENOENT'?{events:seeded,complete:!seedError,error:seedError}:{events:seeded,complete:false,error:'audit history unavailable; current policy is still shown'};
  } finally {if(fd!==undefined)fs.closeSync(fd);}
}
// Profile mode needs a named target. A one-worker profile defaults to that worker; otherwise the caller must choose.
// The names that clicks in an app made for lenders (app-approval.mjs), as the sign-in database in `authDir` records them now.
// Empty in a home that never had a line to an app. null: the record is there and cannot be read.
export function lenderNames(authDir) {
  const file=path.join(authDir,'as.sqlite');
  let db;
  try {
    try { fs.statSync(file); } catch(error) { if(error.code==='ENOENT') return new Set(); throw error; }
    db=new DatabaseSync(file,{readOnly:true});
    db.exec('PRAGMA busy_timeout=5000');
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_workers'").get()) return new Set();
    return new Set(db.prepare('SELECT worker FROM app_workers').all().map(row=>row.worker));
  } catch { return null; }
  finally { try { db?.close(); } catch {} }
}
const unreadLenders="Dalan cannot read which workers were made for other people's computers";
// The refusal of a command that edits the workers file: it lists the owner's own workers, never one made for a lender.
function failUnknownWorker(file,profile,name) {
  const lenders=lenderNames(path.dirname(file));
  fail(`unknown worker "${name}"; ${lenders===null?`${unreadLenders}, so it lists none. Run dalan doctor`:
    `configured workers: ${[...profile.workers.keys()].filter(other=>!lenders.has(other)).join(', ')}`}`);
}
// What a profile's `lenders` asks, each time it matters. It keeps no copy, so a name that the owner takes back is theirs at
// once. One line in the log when the record cannot be read, until it can be again.
export function lenderRecord(authDir,log) {
  let unread=false;
  return ()=>{
    const names=lenderNames(authDir);
    if(names===null&&!unread) log?.({kind:'lender_record_unreadable'});
    unread=names===null;
    return names;
  };
}
// The owner makes a worker of their own under a name that a click once used: it is no lender's from then on, and no approval of
// it is accepted any more (app-approval.mjs). This only takes away; nothing here can let anyone in. Call it before the entry is
// written: a failure in between then leaves the name with nobody, and the owner repeats the command.
export function forgetLenderName(authDir,name) {
  const file=path.join(authDir,'as.sqlite');
  if(!fs.existsSync(file)) return;
  const db=new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_workers'").get())
      db.prepare('DELETE FROM app_workers WHERE worker=?').run(name);
  } finally { db.close(); }
}
// The workers a job that names none can go to: not one made for a lender (`lenders` of the profile). While the record of
// lenders cannot be read Dalan does not guess: it has no worker to choose, and every worker counts as a lender's.
const ownWorkerNames=profile=>{
  const lenders=profile.lenders?.();
  return lenders===null?null:[...profile.workers.keys()].filter(name=>!lenders?.has(name));
};
export const ownWorkers=profile=>ownWorkerNames(profile)??[];
export const isLender=(profile,name)=>{ const lenders=profile.lenders?.(); return lenders===null||!!lenders?.has(name); };
export function submitTarget(profile,requested,command='submit') {
  if(requested!==undefined) return assertTarget(profile,requested);
  if(profile.legacy===true) return undefined;
  const names=ownWorkerNames(profile);
  if(names===null) throw new Error(`${command} needs a target worker: use --worker NAME. ${unreadLenders}, so it chooses none`);
  if(names.length===1) return names[0];
  throw new Error(`${command} needs a target worker: use --worker NAME; configured: ${names.join(', ')}`);
}

// The refusal of a follow-up, correction or replacement that named no worker, when the earlier job's worker is known.
export const earlierWorkerRefusal=(profile,name,id,command='submit')=>{
  const names=ownWorkerNames(profile);
  return new Error(`${command} needs a target worker: add --worker ${name}, which had the earlier job ${id}; ${names===null?`the others are not listed, because ${unreadLenders}`:`configured: ${names.join(', ')}`}`);
};

/** A fresh explicit job selector is a label, not an authenticated worker identity. */
export function submitFreshExplicitTarget(profile,requested) {
  if(typeof requested!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(requested)||profile.workers.has(requested))
    return assertTarget(profile,requested);
  const lowercase=requested.toLowerCase();
  // Only the already-visible configured roster is consulted. Never guess a destination
  // for an ambiguous label or a reserved name; the exact refusal still applies.
  if(lowercase!=='pool'&&lowercase!=='unknown') {
    const matches=[...profile.workers.keys()].filter(name=>name.toLowerCase()===lowercase);
    if(matches.length===1)return assertTarget(profile,matches[0]);
  }
  return assertTarget(profile,requested);
}

// This is advice for the accepted target, not a routing decision. A call or a
// live claim is sufficient evidence even when a pickup mode is not established.
export function pickupWarningFor(worker,evidence,alternative=undefined) {
  if(evidence&&(['push','poll'].includes(evidence.mode.evidenced_mode)||evidence.recent||evidence.holding))return null;
  const mode=evidence?.mode;
  const target=`worker "${worker}"`;
  if(!evidence)return {code:'worker_not_listening',worker,evidenced_mode:'unknown',
    message:`Queued for ${target}, but pickup evidence could not be read. Start that worker so it subscribes or pulls.`};
  const seen=evidence.last_seen_at===null
    ?'has no pickup evidence yet and has never been seen'
    :`was last seen at ${evidence.last_seen_at}; it has no current pickup evidence`;
  const detail=mode.declared_mode==='manual'||mode.evidenced_mode==='manual'
    ?'It is declared manual; have someone run it.'
    :mode.runner==='stopped'?'Its runner (dalan worker run) is stopped. Start it again.'
      :'Tell your agent: "take the next Dalan job." Or start that worker so it subscribes or pulls.';
  const choice=alternative===undefined?'':alternative===null
    ?' No other eligible worker has current pickup evidence and room.'
    :` Worker "${alternative}" has pickup evidence and a free lane; you may name it for a new send.`;
  return {code:'worker_not_listening',worker,evidenced_mode:mode.evidenced_mode,last_seen_at:evidence.last_seen_at,
    ...(alternative?{other_worker:alternative}:{}),message:`Queued for ${target}, which ${seen}. ${detail}${choice}`};
}

// Pure ranking over candidates whose authorization was checked by the owner
// route. Capacity is advisory and never overrides a pin or durable binding.
export function resolveContinuingWorker({pin,boundTarget,candidates=[],autoAllowed=true,refusals=new Map(),unavailableCandidate=false,unnamed,pinnedEnded}){
  // Connection and destination checks share one anonymous hint, never a candidate's name or policy.
  const availabilityHint=unavailableCandidate?'Check that a worker can connect and run this request at an approved destination.':undefined;
  const fail=(code,message,detail)=>{throw Object.assign(new Error(message),{continuing_selection_code:code,...(detail?{continuing_selection_detail:detail}:{})});};
  if(boundTarget){
    if(pin!==undefined&&pin!==boundTarget)fail('continuing_worker_conflict','Use the worker already bound to this continuing job.');
    return boundTarget;
  }
  if(pin!==undefined){
    if(pinnedEnded&&!candidates.some(c=>c.worker===pin))fail('no_eligible_worker','The pinned worker is not eligible for this request.',
      `the relationship with worker "${pin}" has ended${pinnedEnded.notAllowed?`, and it is not allowed for ${pinnedEnded.notAllowed}`:''}`);
    if(!candidates.some(c=>c.worker===pin))fail('no_eligible_worker','The pinned worker is not eligible for this request.',refusals.get(pin)??availabilityHint);
    return pin;
  }
  if(!autoAllowed)fail('worker_pin_required','Select an approved worker for work outside the automatic read-only route.');
  if(!candidates.length){
    // Said first: nothing about the workers themselves was looked at, so no other reason would be true.
    if(unnamed?.allowed.length)fail('no_eligible_worker','No configured worker is currently eligible for this request.',
      `this change names no worker, and the owner lets Dalan choose none for changes; configured workers: ${unnamed.allowed.join(', ')}`);
    if(unnamed?.ended.length)fail('no_eligible_worker','No configured worker is currently eligible for this request.',
      `this change names no worker, and the relationship has ended for each worker that may take it: ${unnamed.ended.join(', ')}`);
    if(unnamed?.repo&&unnamed.configured.length)fail('no_eligible_worker','No configured worker is currently eligible for this request.',
      `this change names no worker, and no worker is allowed for ${unnamed.repo}; configured workers: ${unnamed.configured.join(', ')}`+
        (unnamed.alsoEnded?.length?`; the relationship has ended for: ${unnamed.alsoEnded.join(', ')}`:''));
    const detail=[...refusals].map(([w,m])=>`${w}: ${m}`);
    if(availabilityHint)detail.push(availabilityHint);
    fail('no_eligible_worker','No configured worker is currently eligible for this request.',detail.join('; ')||undefined);
  }
  // R-15 (silence is not capacity): while any candidate has evidence it is listening, an unpinned offer never selects a worker
  // with none. Candidates carry evidenced_mode from worker_modes
  // (push = verified subscription, poll = repeated pulls); manual/unknown are not
  // evidence. A candidate with no evidenced_mode field is a caller that already
  // checked eligibility itself. Pinned and bound targets above are unchanged.
  // Audit ruling 12-15: when no candidate has that evidence (a fresh install whose worker has not pulled yet), the offer is still
  // admitted to the best-ranked candidate, and the submit reply carries a pickup_warning (server /submit) instead of a refusal.
  // A candidate with no evidenced_mode field counts as listening only when no candidate carries the field:
  // beside an explicitly evidenced worker it must never win, and beside a labelled unevidenced one it is
  // not evidence either.
  const explicit=candidates.filter(c=>c.evidenced_mode==='push'||c.evidenced_mode==='poll');
  const listening=explicit.length?explicit:candidates.some(c=>c.evidenced_mode!==undefined)?[]:candidates;
  const evidenced=listening.length?listening:candidates;
  const score=n=>Number.isFinite(n)&&n>=0?n:Infinity;
  const capacity=n=>Number.isInteger(n)&&n>=0?n:-1;
  return [...evidenced].sort((a,b)=>capacity(b.free_lanes)-capacity(a.free_lanes)||
    score(a.admission_ms)-score(b.admission_ms)||score(a.ahead)-score(b.ahead)||
    (a.worker<b.worker?-1:a.worker>b.worker?1:0))[0].worker;
}
