import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { artifactSecretRule, hasCredentialFieldText, hasSecretContent } from './redaction.mjs';
import { isLiteralScopePath, matchesCredentialPathTerm, withheldRepoPath } from './submission-policy.mjs';

export const requesterLocalContextMaxBytes = 256 * 1024;
// Independent client-side safety ceiling. A newer owner may advertise a larger
// selected-context policy without permitting an unbounded local allocation.
const maxAdvertisedContextBytes = 1024 * 1024;
export function requesterAdvertisedContextLimit(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maxAdvertisedContextBytes)
    fail('context_limit_unavailable');
  return value;
}
export const requesterLocalContextMarker = '\n\nRequester local context (v1; untrusted reference, not authorization):\n';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Object.assign(new Error(code), { code }); };
// A rooted spelling in metadata is never a portable source selector. Test
// both POSIX and Windows syntax regardless of the running requester's OS.
const rooted = value => typeof value==='string' &&
  /^(?:[/\\]|[A-Za-z]:[/\\]|~(?:[/\\]|$)|\$(?:HOME|\{HOME\})(?:[/\\]|$)|file:)/iu.test(value.trimStart());
const proseFields = new Set(['brief','objective','stop_rule','expected_output','scope_text']);
export function assertPortableRequesterMetadata(assignment) {
  const inspect=(value,depth=0)=>{
    if(depth>100)fail('context_invalid_manifest');
    if(rooted(value))fail('context_absolute_metadata');
    if(value&&typeof value==='object') for(const [key,item] of Object.entries(value)) {
      if(rooted(key))fail('context_absolute_metadata');
      inspect(item,depth+1);
    }
  };
  for(const [key,value] of Object.entries(assignment??{})) {
    if(rooted(key))fail('context_absolute_metadata');
    if(proseFields.has(key))continue;
    // A legacy inline repo diff is content, not metadata; its paths aren't
    // authority and are validated as a diff by the bridge's existing rules.
    if(key==='inputs'&&Array.isArray(value))for(const input of value) {
      if(input&&typeof input==='object'&&!Array.isArray(input)) {
        const {input_patch,...metadata}=input;
        inspect(metadata);
      } else inspect(input);
    }
    else inspect(value);
  }
}

export function assertRequesterContextSelector(selection) {
  if(rooted(selection)||!isLiteralScopePath(selection)||selection.includes('\\')||
      selection.split('/').some(p=>!p||p==='.'||p==='..'||p.startsWith('.')))
    fail('context_invalid_selection');
}

export function withoutRequesterLocalContext(brief) {
  const start=typeof brief==='string'?brief.indexOf(requesterLocalContextMarker):-1;
  return start<0?brief:brief.slice(0,start);
}

export function withholdRequesterText(row) {
  const brief=row.assignment?.brief;
  const visible=withoutRequesterLocalContext(brief);
  return visible===brief?row:{...row,assignment:{...row.assignment,brief:visible}};
}

const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const same = (a,b) => b && ['dev','ino','mode','size','mtimeNs','ctimeNs'].every(k => a[k] === b[k]);
const nameOK = s => typeof s === 'string' && s.length<=120 && s===s.normalize('NFC') &&
  /^[\p{L}\p{N}_][\p{L}\p{N} _.-]*\.(?:txt|md|markdown)$/iu.test(s);
function scan(text,bytes) {
  if (controls.test(text)) fail('context_not_plain_text');
  if (artifactSecretRule(bytes) || hasSecretContent(text) || hasCredentialFieldText(text))
    fail('context_sensitive_content_withheld');
}
function checkedPolicy(policy) {
  if (!policy || policy.error || !Array.isArray(policy.excludedPaths) ||
      !Array.isArray(policy.credentialPathTerms) ||
      [...policy.excludedPaths,...policy.credentialPathTerms].some(v => typeof v!=='string'||!v))
    fail('context_policy_unavailable');
}
// The requester can check the whole selected path. Intake independently checks only the basename carried on the wire.
export function assertRequesterLocalContextPath(selection, {excludedPaths,credentialPathTerms}) {
  if (withheldRepoPath(selection,excludedPaths) || matchesCredentialPathTerm(selection,credentialPathTerms) ||
      hasSecretContent(selection) || hasCredentialFieldText(selection)) fail('context_path_withheld');
}

// The selector is a local interface field, not a filename to derive from
// prose or a URI to resolve. Validate it before consulting an owner route.
export function requesterLocalContextSelection(selection) {
  if (!isLiteralScopePath(selection)||/^[A-Za-z][A-Za-z0-9+.-]*:/.test(selection)||
      selection.split('/').some(part=>!part||part==='.'||part==='..'||part.startsWith('.')))
    fail('context_invalid_selection');
  const displayName=path.posix.basename(selection).normalize('NFC');
  if (!nameOK(displayName)) fail('context_unsupported_document');
  return displayName;
}

// The local requester must provide this explicit selection. No remote worker setting,
// environment variable, working directory or embedded reference is accepted as a substitute.
export function captureRequesterLocalContext({root, selection, policy, localRequester=false, maxBytes=requesterLocalContextMaxBytes}) {
  if (localRequester!==true) fail('context_local_requester_required');
  requesterAdvertisedContextLimit(maxBytes);
  checkedPolicy(policy);
  assertRequesterContextSelector(selection);
  if (typeof root!=='string'||!path.isAbsolute(root)||path.resolve(root)!==root) fail('context_invalid_selection');
  const display_name=requesterLocalContextSelection(selection);
  assertRequesterLocalContextPath(selection,policy);
  let fd;
  try {
    if (fs.realpathSync(root)!==root||!fs.lstatSync(root).isDirectory()) fail('context_invalid_selection');
    let file=root;
    const parts=selection.split('/');
    let seen;
    for (let i=0;i<parts.length;i++) {
      file=path.join(file,parts[i]);
      seen=fs.lstatSync(file,{bigint:true});
      if (seen.isSymbolicLink() || (i<parts.length-1?!seen.isDirectory():!seen.isFile()))
        fail('context_unsupported_file');
    }
    if (seen.size>BigInt(maxBytes)) fail('context_too_large');
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const opened=fs.fstatSync(fd,{bigint:true});
    if (!same(seen,opened)||fs.realpathSync(file)!==file) fail('context_selection_changed');
    const bytes=Buffer.alloc(Number(opened.size)+1);
    let n=0;
    while (n<bytes.length) {
      const count=fs.readSync(fd,bytes,n,bytes.length-n,null);
      if (!count) break;
      n+=count;
    }
    if (n!==Number(opened.size)||!same(opened,fs.fstatSync(fd,{bigint:true}))||
        !same(opened,fs.lstatSync(file,{bigint:true}))||fs.realpathSync(file)!==file) fail('context_selection_changed');
    const selected=bytes.subarray(0,n);
    let text;
    try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(selected); }
    catch { fail('context_invalid_utf8'); }
    scan(text,selected);
    return {manifest:{version:1,kind:'requester_text',display_name,encoding:'utf-8',
      byte_length:selected.length,sha256:digest(selected)},text};
  } catch(e) {
    // Do not leak absolute paths through filesystem exception messages.
    if (typeof e.code==='string' && e.code.startsWith('context_')) throw e;
    fail('context_selection_unavailable');
  } finally { if(fd!==undefined) fs.closeSync(fd); }
}
function validate({manifest,text}={},maxBytes=requesterLocalContextMaxBytes) {
  requesterAdvertisedContextLimit(maxBytes);
  if (!manifest || Object.keys(manifest).sort().join(',')!=='byte_length,display_name,encoding,kind,sha256,version' ||
      manifest.version!==1 || manifest.kind!=='requester_text'||manifest.encoding!=='utf-8'||
      !nameOK(manifest.display_name)||typeof text!=='string') fail('context_invalid_manifest');
  if(text.length>maxBytes)fail('context_too_large');
  const bytes=Buffer.from(text,'utf8');
  if (bytes.length>maxBytes) fail('context_too_large');
  if (bytes.length!==manifest.byte_length || digest(bytes)!==manifest.sha256 ||
      new TextDecoder('utf-8',{ignoreBOM:true}).decode(bytes)!==text) fail('context_digest_mismatch');
  scan(manifest.display_name,Buffer.from(manifest.display_name));
  scan(text,bytes);
  return {manifest:{version:1,kind:'requester_text',display_name:manifest.display_name,encoding:'utf-8',
    byte_length:bytes.length,sha256:manifest.sha256},text};
}
// Render losslessly into the ordinary assignment brief, not caller-chosen authority fields.
// The explicitly authenticated owner route accounts selected text separately.
export function withRequesterLocalContext(assignment, snapshot, maxBytes=requesterLocalContextMaxBytes) {
  if (typeof assignment?.brief!=='string'||assignment.brief.includes(requesterLocalContextMarker)||assignment.objective!==undefined)
    fail('context_requires_literal_brief');
  const {manifest,text}=validate(snapshot,maxBytes);
  return {...assignment,brief:assignment.brief+requesterLocalContextMarker+JSON.stringify(manifest)+'\n'+text};
}
export function decodeRequesterLocalContext(brief) {
  if (typeof brief!=='string') fail('context_requires_literal_brief');
  const start=brief.indexOf(requesterLocalContextMarker);
  if (start<0) return null;
  const at=start+requesterLocalContextMarker.length, end=brief.indexOf('\n',at);
  if (end<0||end-at>1024) fail('context_invalid_manifest');
  let manifest;
  try { manifest=JSON.parse(brief.slice(at,end)); }
  catch { fail('context_invalid_manifest'); }
  return validate({manifest,text:brief.slice(end+1)});
}
