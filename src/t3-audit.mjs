import { readEnv } from './env.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { redactSecrets } from './redaction.mjs';

const textFields = ['message', 'prompt', 'text'];
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Free text is never stored. Only fixed values defined by their specific
// field are readable. Provider IDs are installation-defined, not an enum.
const readableEnums=new Map([
  ['workspaceMode',new Set(['local','worktree'])],
  ['status',new Set(['active','settled','all'])],
  ['mode',new Set(['refuse','queue','steer','restart'])],
]);
const numericFields=new Set(['turns','maxChars','timeoutMs']);
const booleanFields=new Set(['firstTurn','wakeSettled']);

const auditFields=new Set(['threadId','projectId','cwd','workspaceMode','status','detail','turns','firstTurn','maxChars','timeoutMs','mode','wakeSettled','provider','model','thinkingEffort','permission','interactionMode','speedMode','environmentMode','projectPolicy','open','options']);

export function prepareT3Audit(tool, args = {}, worker='dot') {
  const value = textFields.map(key => args[key]).find(item => typeof item === 'string');
  const summary = {};
  for(const [key,item] of Object.entries(args)) {
    if(!auditFields.has(key)||item===undefined) continue;
    const serialized=JSON.stringify(item);
    const known=readableEnums.get(key)?.has(item)||(numericFields.has(key)&&Number.isSafeInteger(item))||
      (booleanFields.has(key)&&typeof item==='boolean');
    const bounded=known?item:{sha256:sha256(serialized),bytes:Buffer.byteLength(serialized)};
    if(Buffer.byteLength(JSON.stringify({...summary,[key]:bounded}))>2048) break;
    summary[key]=bounded;
  }
  return {
    call_id: randomUUID(), tool, worker, args_summary: JSON.stringify(summary),
    text_sha256: value === undefined ? null : sha256(value),
    text_preview: null,
  };
}

export function initT3Audit(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS t3_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    call_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    tool TEXT NOT NULL,
    args_summary TEXT NOT NULL,
    text_sha256 TEXT,
    text_preview TEXT,
    result_status TEXT NOT NULL,
    t3_ids TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS t3_audit_at ON t3_audit(at);
  CREATE TRIGGER IF NOT EXISTS t3_audit_no_update BEFORE UPDATE ON t3_audit BEGIN SELECT RAISE(ABORT, 't3 audit is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS t3_audit_no_delete BEFORE DELETE ON t3_audit BEGIN SELECT RAISE(ABORT, 't3 audit is append-only'); END;`);
  if(!db.prepare('PRAGMA table_info(t3_audit)').all().some(column=>column.name==='worker')) db.exec("ALTER TABLE t3_audit ADD COLUMN worker TEXT NOT NULL DEFAULT 'dot'");
  // Old rows have no trustworthy worker attribution. Keep them as history, never
  // charge them to a live principal merely because the migration default is 'dot'.
  if(!db.prepare('PRAGMA table_info(t3_audit)').all().some(column=>column.name==='budget_version')) db.exec('ALTER TABLE t3_audit ADD COLUMN budget_version INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS t3_audit_principal_at ON t3_audit(worker,subject,at) WHERE budget_version=1');
}

// One start or denial charges one call. Final records always fit an admitted
// call. Persisted rolling windows survive reconnects/restarts without deleting
// append-only history or charging another subject on the same worker.
export function admitT3Audit(db,worker,subject,{now=Date.now(),env=process.env}={}) {
  if(typeof subject!=='string'||!subject) throw new Error('T3 audit requires an authenticated subject');
  const limit=(name,fallback)=>{
    const value=readEnv(name,env)===undefined?fallback:Number(readEnv(name,env));
    if(!Number.isSafeInteger(value)||value<1) throw new Error(`invalid ${name}: expected a positive safe integer`);
    return value;
  };
  const perMinute=limit('DALAN_T3_CALLS_PER_MINUTE',60),perDay=limit('DALAN_T3_CALLS_PER_DAY',10000);
  const count=db.prepare(`SELECT count(*) n FROM t3_audit
    WHERE worker=? AND subject=? AND budget_version=1 AND at>? AND at<=?
      AND (result_status='started' OR result_status LIKE 'denied:%')`);
  const until=new Date(now).toISOString();
  const recent=count.get(worker,subject,new Date(now-60000).toISOString(),until).n;
  const daily=count.get(worker,subject,new Date(now-86400000).toISOString(),until).n;
  if(recent>=perMinute||daily>=perDay) throw new Error('t3_rate_limit: principal call budget exhausted (rolling 60-second/24-hour windows)');
}

// Result ids come from a remote service: keep plain id-shaped values readable, hash anything else.
// An unbroken 24+ character alphanumeric run is the shape of an opaque credential, so it is hashed too.
const plainId=value=>typeof value==='string'&&value.length<=512&&/^[A-Za-z0-9._:%-]+$/.test(value)&&!/[0-9a-f]{32,}/i.test(value)&&!/[A-Za-z0-9]{24,}/.test(value)&&!/^whsec_/i.test(value)&&redactSecrets(value).redacted===0;
const resultIdFields=[['threadIds','threadId'],['projectIds','projectId'],['runIds','runId'],['messageIds','messageId']];
// Preserve the compact list's full 50-thread view. Bound both work and output
// for larger provider results; ignore nested values instead of recursing.
const RESULT_IDS_PER_FIELD=64, RESULT_ID_MAX_BYTES=1024;
// Enough for all four current 64-entry groups of 512-byte plain IDs, plus JSON.
const STORED_RESULT_IDS_MAX_BYTES=144*1024;
const canonicalIdFingerprint=/^sha256:[0-9a-f]{64}$/;
const own=(value,key)=>value&&Object.hasOwn(value,key)?value[key]:undefined;
const idRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function resultIds(result,{stored=false}={}) {
  const audit=own(result,'_audit_ids'), legacy=own(result,'t3_ids');
  const grouped=stored?result:idRecord(audit)?audit:idRecord(legacy)?legacy:null;
  const projected={};
  if(stored&&!idRecord(grouped)) return projected;
  for(const [group,single] of resultIdFields) {
    const items=grouped?own(grouped,group):[own(result,single)];
    if(!Array.isArray(items)) continue;
    const ids=[];
    for(let i=0;i<Math.min(items.length,RESULT_IDS_PER_FIELD);i++) {
      const item=own(items,i);
      if(typeof item!=='string'||!item||item.length>RESULT_ID_MAX_BYTES||Buffer.byteLength(item)>RESULT_ID_MAX_BYTES) continue;
      ids.push((stored&&canonicalIdFingerprint.test(item))||plainId(item)?item:`sha256:${sha256(item)}`);
    }
    if(ids.length) projected[group]=ids;
  }
  return projected;
}

export function appendT3Audit(db, entry, subject, resultStatus, result) {
  db.prepare(`INSERT INTO t3_audit(at,call_id,subject,tool,args_summary,text_sha256,text_preview,result_status,t3_ids,worker,budget_version)
    VALUES(?,?,?,?,?,?,?,?,?,?,1)`).run(new Date().toISOString(), entry.call_id, subject, entry.tool,
      entry.args_summary, entry.text_sha256, entry.text_preview, resultStatus, JSON.stringify(resultIds(result)), entry.worker??'dot');
}

export function listT3Audit(db, since) {
  if (since && (!Number.isFinite(Date.parse(since)) || !/^\d{4}-\d\d-\d\dT/.test(since))) throw new Error('invalid audit since');
  // Older writers kept arbitrary result shapes. Bound the stored JSON before
  // materializing it, then reapply the current shape without changing history.
  return db.prepare(`SELECT id,at,call_id,subject,tool,args_summary,text_sha256,text_preview,result_status,
    CASE WHEN length(CAST(t3_ids AS BLOB))<=? THEN t3_ids ELSE '{}' END AS t3_ids,worker,budget_version
    FROM t3_audit WHERE at >= ? ORDER BY id DESC`).all(STORED_RESULT_IDS_MAX_BYTES,since ? new Date(since).toISOString() : '0000')
    .map(row => {
      let ids;
      try { ids=JSON.parse(row.t3_ids); } catch { ids=null; }
      return {...row,args_summary:JSON.parse(row.args_summary),t3_ids:resultIds(ids,{stored:true})};
    });
}
