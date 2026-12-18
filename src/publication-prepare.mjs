import { createHash } from 'node:crypto';
import { inspectPublicationContent } from './publication-content.mjs';

const sha=(algorithm,bytes)=>createHash(algorithm).update(bytes).digest('hex');
const oid=value=>typeof value==='string'&&/^[0-9a-f]{40}$/.test(value);
const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const ident=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const time=Number.isSafeInteger;
const checksOf=expected=>expected?.required_checks;
const identities=['work_id','claim_id','owner_id','worker_id','verifier_id','scanner_id',
  'destination_id','audience_id','policy_revision'];
const hashes=['artifact_sha256','scope_sha256','source_sha256','toolchain_sha256','dependencies_sha256'];
const gitIds=['base_oid','base_tree_oid','tree_oid','commit_oid'];

export function preparationBinding(expected){
  const checks=checksOf(expected);
  if(!expected||!time(expected.epoch)||expected.epoch<1||!ident(expected.work_id)||
    !identities.every(key=>ident(expected[key]))||!hashes.every(key=>digest(expected[key]))||
    !gitIds.every(key=>oid(expected[key]))||!actor(expected.enrolled_author)||!actor(expected.enrolled_committer)||!Array.isArray(checks)||!checks.length||checks.length>128||
    !checks.every(ident)||new Set(checks).size!==checks.length) return null;
  return sha('sha256',JSON.stringify(['dalan-prepared-binding/v1',expected.epoch,
    identities.map(key=>expected[key]),hashes.map(key=>expected[key]),gitIds.map(key=>expected[key]),actor(expected.enrolled_author),actor(expected.enrolled_committer),[...checks].sort()]));
}

function actor(value){
  if(typeof value?.name!=='string'||!value.name||value.name.length>200||!value.name.isWellFormed()||
     /[<>\u0000-\u001f\u007f]/u.test(value.name)||typeof value.email!=='string'||
     !/^[A-Za-z0-9._%+-]{1,128}@[A-Za-z0-9.-]{1,128}$/.test(value.email))return null;
  return value.name+' <'+value.email+'>';
}

export function encodePreparedCommit(object){
  const author=actor(object?.author),committer=actor(object?.committer),date=object?.unix_seconds;
  if(!object||!oid(object.tree_oid)||!oid(object.parent_oid)||!author||!committer||!time(date)||date<0||
     typeof object.zone!=='string'||!/^[-+](?:[01][0-9]|2[0-3])[0-5][0-9]$/.test(object.zone)||
     typeof object.message!=='string'||!object.message.isWellFormed()||object.message.length>65536||object.message.includes('\0'))return null;
  let signature='';
  if(object.signature!==null){
    const value=object.signature;
    if(typeof value!=='string'||!value||!value.isWellFormed()||value.length>16384||/[\u0000-\u0009\u000b-\u001f\u007f]/u.test(value))return null;
    // Only framing of already-selected bytes. No key access, signer, credential or Git configuration.
    signature='gpgsig '+value.split('\n').join('\n ')+'\n';
  }
  const suffix=' '+date+' '+object.zone+'\n';
  const text='tree '+object.tree_oid+'\nparent '+object.parent_oid+'\nauthor '+author+suffix+
    'committer '+committer+suffix+signature+'\n'+object.message;
  const bytes=Buffer.from(text,'utf8');
  const id=sha('sha1',Buffer.concat([Buffer.from('commit '+bytes.length+'\0','ascii'),bytes]));
  return Object.freeze({oid:id,bytes_base64:bytes.toString('base64'),content_sha256:sha('sha256',bytes)});
}

// Reconcile against exactly the locally scanned unsigned object, never an equivalent tree or a rebuilt default author.
export function verifiedPreparedObject(record,{head,parent,tree=null}={}) {
  if(!record||!oid(head)||!oid(parent)||record.oid!==head||record.parent_oid!==parent||!oid(record.tree_oid)||
     (tree!==null&&tree!==record.tree_oid)||!digest(record.sha256)||typeof record.bytes_base64!=='string'||
     record.bytes_base64.length>32768)return false;
  const bytes=Buffer.from(record.bytes_base64,'base64');
  if(bytes.toString('base64')!==record.bytes_base64||sha('sha256',bytes)!==record.sha256||
    sha('sha1',Buffer.concat([Buffer.from('commit '+bytes.length+'\0','ascii'),bytes]))!==head)return false;
  const [treeLine,parentLine,author,committer,blank]=bytes.toString('utf8').split('\n',5);
  return treeLine==='tree '+record.tree_oid&&parentLine==='parent '+parent&&
    typeof author==='string'&&author.startsWith('author ')&&typeof committer==='string'&&committer.startsWith('committer ')&&blank==='';
}

// This seam accepts immutable observations from independent validation and scanning. It cannot
// authenticate those input assertions or send anything. Live W4/W5 and content closure evidence
// require upstream qualifications before any writer could consume this data.
export function preparePublication(input){
  const refuse=code=>Object.freeze({state:'patch-only',code,authorized_to_publish:false});
  const {expected,receipt,object,approval,content,now_ms:now,current_epoch:epoch,cancelled}=input??{};
  const binding=preparationBinding(expected);
  if(!binding)return refuse('preparation_binding_missing');
  const live=value=>time(value)&&value>now;
  if(!time(now)||now<0||cancelled!==false||epoch!==expected.epoch)return refuse('attempt_not_current');
  if(approval?.approved!==true||approval.current!==true||approval.owner_id!==expected.owner_id||
     approval.binding_sha256!==binding||!live(approval.expires_ms))return refuse('approval_not_current');
  if(receipt?.independent!==true||receipt.issuer_id!==expected.verifier_id||
     receipt.issuer_id===expected.worker_id||receipt.issuer_id===expected.owner_id||
     receipt.binding_sha256!==binding||!time(receipt.observed_ms)||receipt.observed_ms>now||
     !live(receipt.expires_ms))return refuse('verification_not_exact');
  if(receipt.status==='blocked'){
    const rule=approval.blocked_rule;
    const never=['other','safety_refusal','scope_refusal','revoked_authority','authority_revoked','unmet_requirement','requirement_unmet'];
    if(!ident(receipt.cause)||never.includes(receipt.cause)||!ident(rule?.rule_id)||
       rule.owner_id!==expected.owner_id||rule.cause!==receipt.cause||
       rule.policy_revision!==expected.policy_revision||rule.binding_sha256!==binding||
       rule.current!==true||!live(rule.expires_ms))return refuse('blocked_result_not_approved');
  }
  if(!['passed','blocked'].includes(receipt.status))return refuse('verification_not_exact');
  if(!Array.isArray(receipt.checks)||receipt.checks.length>128)return refuse('mandatory_check_missing');
  const observed=new Map();
  for(const check of receipt.checks){
    if(!ident(check?.id)||observed.has(check.id))return refuse('mandatory_check_missing');
    observed.set(check.id,check);
  }
  if(expected.required_checks.some(id=>observed.get(id)?.status!=='passed'||observed.get(id)?.binding_sha256!==binding))
    return refuse('mandatory_check_missing');
  if(object?.tree_oid===expected.base_tree_oid&&expected.tree_oid===expected.base_tree_oid)
    return refuse('no_change');
  const commit=encodePreparedCommit(object);
  if(!commit||object.parent_oid!==expected.base_oid||object.tree_oid!==expected.tree_oid||
     object.tree_oid===expected.base_tree_oid||actor(object.author)!==actor(expected.enrolled_author)||
     actor(object.committer)!==actor(expected.enrolled_committer)||commit.oid!==expected.commit_oid)return refuse('commit_not_exact');
  const closure=inspectPublicationContent(content);
  if(!closure)return refuse('content_closure_unverified');
  if(closure.commit_sha256!==commit.content_sha256)return refuse('content_commit_unverified');
  const scan=approval.scan;
  if(scan?.status!=='clean'||scan.issuer_id!==expected.scanner_id||scan.issuer_id===expected.worker_id||
     scan.binding_sha256!==binding||scan.selection_sha256!==closure.sha256||
     scan.destination_id!==expected.destination_id||scan.audience_id!==expected.audience_id||!live(scan.expires_ms))
    return refuse('content_approval_not_exact');
  return Object.freeze({state:'prepared',authorized_to_publish:false,verification_status:receipt.status,binding_sha256:binding,
    content_sha256:closure.sha256,commit});
}
