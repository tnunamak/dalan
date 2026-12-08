import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const candidate='54caebf32680824dea5d42416fb3ec6d5fc7c312';
const isSha256=x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const isDigest=x=>typeof x==='string'&&/^sha512-[A-Za-z0-9+/]{86}==$/.test(x);
const isId=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(x);
const isTime=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(x)&&Number.isFinite(Date.parse(x));
const before=(a,b)=>isTime(a)&&isTime(b)&&Date.parse(a)<Date.parse(b);

export function verifyInstalledRequesterUse(caller,owner){
  const check=(ok,code)=>{if(!ok)throw Error(code);};
  check(caller?.source==='installed-requester'&&owner?.source==='independent-owner-cli','independent_source_required');
  check(['claude-code','codex'].includes(caller.host)&&isId(caller.host_version),'host_identity_required');
  const pkg=owner.registry,p=caller.installed_package,cutover=owner.serving_cutover;
  check(caller.base_sha===candidate&&pkg?.git_head===candidate&&cutover?.base_sha===candidate,'pinned_candidate_mismatch');
  check(pkg.name==='@tnunamak/dalan'&&typeof pkg.version==='string'&&/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(pkg.version)&&isDigest(pkg.integrity),'published_package_identity_required');
  check(p?.name===pkg.name&&p.version===pkg.version&&p.integrity===pkg.integrity&&p.git_head===pkg.git_head,'installed_package_mismatch');
  check(cutover?.state==='serving'&&isId(cutover.receipt_id)&&cutover.receipt_id===caller.serving_cutover_receipt
    &&cutover.package_integrity===pkg.integrity&&cutover.package_version===pkg.version,'serving_cutover_mismatch');
  const offers=owner.offers, first=caller.initial, follow=caller.follow, use=caller.use;
  check(first&&follow&&Array.isArray(offers)&&offers.length===1,'exactly_one_original_offer_required');
  const offer=offers[0];
  check(isId(first.request_id)&&isId(first.subagent_id)&&offer?.terminal_count===1&&offer?.request_id===first.request_id
    &&offer.subagent_id===first.subagent_id&&isId(offer.offer_receipt_id)&&offer.offer_receipt_id===first.offer_receipt_id
    &&isSha256(offer.selected_sha256)&&offer.selected_sha256===first.selected_sha256,'original_offer_mismatch');
  check(before(cutover.at,offer.at)&&before(offer.at,first.pending?.at)&&['queued','reserved','accepted','running'].includes(first.pending?.status)
    &&first.pending.request_id===first.request_id&&first.pending.subagent_id===first.subagent_id,'initial_pending_evidence_required');
  const conn=caller.reconnect;
  check(isId(conn?.before_instance)&&isId(conn?.after_instance)&&conn.before_instance!==conn.after_instance
    &&before(first.pending.at,conn.disconnected_at)&&before(conn.disconnected_at,conn.reconnected_at)
    &&before(conn.reconnected_at,first.read_at),'distinct_process_reconnect_required');
  check(first.read_instance===conn.after_instance,'original_report_not_recovered_by_new_process');
  const reports=owner.reports;
  check(Array.isArray(reports)&&reports.length===2&&new Set(reports.map(x=>x.request_id)).size===2
    &&new Set(reports.map(x=>x.receipt_id)).size===2,'two_distinct_owner_reports_required');
  function mustMatch(row){
    const match=reports.find(x=>x.request_id===row.request_id);
    check(match?.outcome==='completed'&&match.subagent_id===row.subagent_id&&isId(match.receipt_id)
       &&row.receipt_id===match.receipt_id&&isSha256(row.result_sha256)&&row.result_sha256===match.result_sha256,
       'exact_terminal_report_mismatch');
    check(isTime(match.at)&&isTime(row.read_at)&&Date.parse(match.at)<=Date.parse(row.read_at),'report_read_precedes_receipt');
    return match;
  }
  const original=mustMatch(first);
  check(before(conn.disconnected_at,original.at),'initial_not_pending_before_completion');
  check(use?.status==='applied'&&use.instance===conn.after_instance&&use.request_id===first.request_id
    &&use.receipt_id===first.receipt_id&&use.result_sha256===first.result_sha256&&isId(use.target_ref)
    &&isSha256(use.before_sha256)&&isSha256(use.after_sha256)&&use.before_sha256!==use.after_sha256
    &&before(first.read_at,use.at),'concrete_requester_use_required');
  check(isId(follow.request_id)&&follow.request_id!==first.request_id&&follow.subagent_id===first.subagent_id
    &&follow.prior_request_id===first.request_id&&follow.receipt_id!==first.receipt_id
    &&follow.read_instance===conn.after_instance&&before(use.at,follow.offered_at),'distinct_same_handle_followup_required');
  const next=mustMatch(follow);
  check(next.prior_request_id===first.request_id&&before(follow.offered_at,next.at),'owner_followup_link_mismatch');
  return {ok:true,check:'redacted_attestations_consistent',host:caller.host};
}

function read(path){
  const handle=readFileSync(path);
  if(handle.length>1024*1024)throw Error('redacted_proof_over_1mib');
  return JSON.parse(handle);
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    if(process.argv.length!==4)throw Error('usage: verify-installed-requester-use.mjs CALLER.json OWNER.json');
    console.log(JSON.stringify(verifyInstalledRequesterUse(read(process.argv[2]),read(process.argv[3]))));
  } catch(error){
    console.error(JSON.stringify({ok:false,error:error instanceof SyntaxError?'invalid_redacted_json':(error.code??error.message)}));
    process.exitCode=1;
  }
}
