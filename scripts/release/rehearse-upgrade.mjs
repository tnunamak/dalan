// Development-only synthetic rehearsal evidence checker. This never runs an installer or service.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const workStates = new Set(['queued','claimed']);
function workMap(rows) {
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id!=='string' || !workStates.has(row.status))) return null;
  const map=new Map(rows.map(row=>[row.id,row.status]));
  return map.size===rows.length?map:null;
}
function preserved(before, after) {
  const a=workMap(before), b=workMap(after);
  return !!a&&!!b&&a.size===b.size&&[...a].every(([id,state])=>b.get(id)===state);
}
function happensBefore(first, second) {
  return Number.isSafeInteger(first)&&Number.isSafeInteger(second)&&first>=0&&first<second;
}
const duration = value => Number.isFinite(value)&&value>=0;
export function summarize(evidence) {
  const {features={}, backup={}, ownerPin={}, plugins={}, timings={}, before, after}=evidence??{};
  const check=(key,proved,reason)=>{
    const declared=Object.hasOwn(features,key)?features[key]:undefined;
    return {status:declared===false?'NOT PRESENT':declared===true&&proved?'PASS':'FAIL',
      evidence:declared===false?'Candidate inventory explicitly omits this feature.':declared!==true?'Candidate inventory does not establish this feature.':reason};
  };
  const named=Array.isArray(plugins.expected)&&plugins.expected.every(id=>typeof id==='string'&&id.length>0)?new Set(plugins.expected):null;
  const seen=new Set();
  const refreshed=!!named&&named.size===plugins.expected.length&&Array.isArray(plugins.results)&&plugins.results.every(row=>{
    if(!row||!named.has(row.id)||seen.has(row.id)||!['refreshed','skipped'].includes(row.outcome)||typeof row.reason!=='string'||!row.reason.trim()) return false;
    seen.add(row.id);return true;
  })&&seen.size===named.size;
  const retained=typeof backup.created?.id==='string'&&backup.created.id.length>0&&backup.created.id===backup.verified?.id&&backup.created.id===backup.preview?.id&&
    backup.created.outsideRollback===true&&backup.verified.qualifies===true&&backup.preview.inPlace===true&&
    happensBefore(backup.created.seq,backup.verified.seq)&&happensBefore(backup.verified.seq,backup.preview.seq)&&happensBefore(backup.preview.seq,backup.admittedAt);
  const pinned=ownerPin.refusal?.code==='owner_pin_missing'&&ownerPin.installer?.completed===true&&ownerPin.start?.pinMatches===true&&
    happensBefore(ownerPin.refusal.seq,ownerPin.installer.seq)&&happensBefore(ownerPin.installer.seq,ownerPin.start.seq);
  return {
    recovery:check('recovery',retained,retained?'Same retained recovery point qualifies before admission.':'No ordered retained, qualified in-place recovery evidence before admission.'),
    ownerPin:check('ownerPin',pinned,pinned?'Unpinned start refused; installer pinned; next start matched.':'No complete unpinned refusal → installer → matching start sequence.'),
    pluginRefresh:check('pluginRefresh',refreshed,refreshed?plugins.results:'Each declared plugin needs one refreshed/skipped receipt and its reason.'),
    timings:check('timings',duration(timings.migrationMs)&&duration(timings.rehearsalMs),{migrationMs:timings.migrationMs,rehearsalMs:timings.rehearsalMs}),
    jobPreservation:{status:preserved(before,after)?'PASS':'FAIL',evidence:'Compares unique queued and claimed job IDs and their individual states, not just counts.'},
  };
}

// The only runnable mode is synthetic. No input path, HOME, socket, is-installed provider, or live command is used.
export function syntheticRehearsal() {
  const db=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT); INSERT INTO assignments VALUES('queued-example','queued'),('claimed-example','claimed');");
    const rows=()=>db.prepare("SELECT request_id AS id,status FROM assignments WHERE status IN ('queued','claimed') ORDER BY request_id").all();
    return {mode:'synthetic', installedCutover:'NOT VERIFIED', operatorCommands:'Not supplied; this is not a production rehearsal.',
      ...summarize({features:{recovery:true,ownerPin:true,pluginRefresh:true,timings:true},before:rows(),after:rows(),
        backup:{created:{id:'synthetic',seq:1,outsideRollback:true},verified:{id:'synthetic',seq:2,qualifies:true},preview:{id:'synthetic',seq:3,inPlace:true},admittedAt:4},
        ownerPin:{refusal:{seq:1,code:'owner_pin_missing'},installer:{seq:2,completed:true},start:{seq:3,pinMatches:true}},
        plugins:{expected:['synthetic'],results:[{id:'synthetic',outcome:'skipped',reason:'fixture only'}]},timings:{migrationMs:0,rehearsalMs:0}})};
  } finally { db.close(); }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(process.argv.length!==3||process.argv[2]!=='--synthetic'){
    console.error('Usage: node scripts/release/rehearse-upgrade.mjs --synthetic (no installed services or file inputs)');
    process.exitCode=64;
  } else console.log(JSON.stringify(syntheticRehearsal(),null,2));
}
