import { FORGE_OBSERVATION_CONTRACT_VERSION as version } from './contract-versions.mjs';
import { normalizeForgeObservation } from './forge-observation.mjs';

export function migrateForgeObservations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS forge_observations(
      seq INTEGER PRIMARY KEY, request_id TEXT NOT NULL, patch_sha256 TEXT NOT NULL,
      head_sha TEXT NOT NULL, observation_digest TEXT NOT NULL, contract_version INTEGER NOT NULL,
      repo TEXT NOT NULL, pr_url TEXT NOT NULL, branch TEXT NOT NULL, generation INTEGER,
      state TEXT NOT NULL CHECK(state IN ('pending','passed','failed','none','unreadable')),
      checks_json TEXT NOT NULL, reason TEXT, observed_at TEXT NOT NULL, recorded_at TEXT NOT NULL,
      is_stale INTEGER NOT NULL CHECK(is_stale IN (0,1)),
      observer_kind TEXT NOT NULL CHECK(observer_kind='owner'), observer_id TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source='gh_check_runs_status'),
      UNIQUE(request_id,patch_sha256,head_sha,observation_digest)
    );
    CREATE INDEX IF NOT EXISTS forge_observations_job ON forge_observations(request_id,recorded_at);
    CREATE INDEX IF NOT EXISTS forge_observations_head ON forge_observations(repo,head_sha);
    CREATE TRIGGER IF NOT EXISTS forge_observations_immutable BEFORE UPDATE ON forge_observations
    BEGIN SELECT RAISE(ABORT,'forge observations are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS forge_observations_retained BEFORE DELETE ON forge_observations
    BEGIN SELECT RAISE(ABORT,'forge observations are append-only'); END;
  `);
}

const terminal = state=>state==='passed'||state==='failed';
const refusal = code=>Object.assign(new Error(code),{code});

// This helper is not an authentication or publication path. Only call it inside
// the writer transaction with server-verified, current publication binding and
// owner context. A body may never supply either. Until that route is wired,
// nothing exposed to callers writes these rows.
export function recordForgeObservationInTransaction(db,value,{binding,observer,now=Date.now()}) {
  if(observer?.kind!=='owner'||typeof observer.subject!=='string'||!observer.subject)
    throw refusal('forge_observation_unauthorized');
  const item=normalizeForgeObservation(value,binding,now);
  if(typeof binding.branch!=='string'||!binding.branch||
     (binding.generation!=null&&!Number.isSafeInteger(binding.generation)))
    throw refusal('forge_observation_binding_mismatch');
  const identity=[item.request_id,item.patch_sha256,item.head_sha];
  const previous=db.prepare(`SELECT state,recorded_at,is_stale FROM forge_observations
    WHERE request_id=? AND patch_sha256=? AND head_sha=? AND observation_digest=? AND contract_version=?`)
    .get(...identity,item.observation_digest,version);
  const receipt=(state,recorded_at,duplicate,reason)=>
    ({request_id:item.request_id,patch_sha256:item.patch_sha256,head_sha:item.head_sha,state,recorded_at,
      duplicate,contract_version:version,...(reason?{reason}:{})});
  if(previous)return receipt(previous.state,previous.recorded_at,true,previous.is_stale?'forge_observation_stale_observation':null);
  const current=readForgeObservations(db,binding);
  const older=!!current.last_attempt&&item.observed_at<current.last_attempt.observed_at;
  if(!older&&terminal(item.state)&&terminal(current.current?.state)&&current.current.state!==item.state)
    throw refusal('forge_observation_conflict');
  const recorded=new Date(now).toISOString();
  db.prepare(`INSERT INTO forge_observations
    (request_id,patch_sha256,head_sha,observation_digest,contract_version,repo,pr_url,branch,generation,
     state,checks_json,reason,observed_at,recorded_at,is_stale,observer_kind,observer_id,source)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'owner',?,'gh_check_runs_status')`)
    .run(...identity,item.observation_digest,version,item.repo,item.pr_url,binding.branch,binding.generation??null,
      item.state,JSON.stringify(item.checks),item.reason,item.observed_at,recorded,Number(older),observer.subject);
  return receipt(item.state,recorded,false,older?'forge_observation_stale_observation':null);
}

export function readForgeObservations(db,binding) {
  if(binding?.job_status!=='finished')return {current:null,last_attempt:null};
  const result=db.prepare(`SELECT state,checks_json,reason,observed_at,recorded_at,head_sha,pr_url
    FROM forge_observations WHERE request_id=? AND patch_sha256=? AND head_sha=? AND repo=? AND pr_url=?
    AND branch=? AND generation IS ? AND contract_version=? ORDER BY observed_at DESC,seq DESC LIMIT 1`)
    .get(binding.request_id,binding.patch_sha256,binding.head_sha,binding.repo,binding.pr_url,binding.branch,binding.generation??null,version);
  const project = row=>{ if(!row)return null;const {checks_json,...fields}=row;return {...fields,repo:binding.repo,patch_sha256:binding.patch_sha256,checks:JSON.parse(checks_json)}; };
  // A non-decisive reread never reverses a final same-head observation. The
  // first non-stale terminal state stays authoritative; a late observation is retained
  // for audit without changing the result.
  // An independently confirmed new binding starts its own chain.
  const newest=result;
  const latestTerminal=db.prepare(`SELECT state,checks_json,reason,observed_at,recorded_at,head_sha,pr_url
    FROM forge_observations WHERE request_id=? AND patch_sha256=? AND head_sha=? AND repo=? AND pr_url=?
    AND branch=? AND generation IS ? AND contract_version=? AND state IN ('passed','failed')
    AND is_stale=0
    ORDER BY observed_at DESC,seq DESC LIMIT 1`)
    .get(binding.request_id,binding.patch_sha256,binding.head_sha,binding.repo,binding.pr_url,binding.branch,binding.generation??null,version);
  return {current:project(latestTerminal??newest),last_attempt:project(newest)};
}
