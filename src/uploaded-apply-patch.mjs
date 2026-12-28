import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

const artifactName=/^art_[-\w]{8,128}$/;
const sha=b=>createHash('sha256').update(b).digest('hex');

// One derivation for legacy client upload aliases and the owner's global download ID.
export const uploadedArtifactId=(requestId,claimId,name)=>
  'art_'+sha(Buffer.from(JSON.stringify([requestId,claimId,name]))).slice(0,48);

function reportedUploads(got) {
  const report=got?.report,claim=got?.claim,assignment=got?.assignment;
  if(got?.status!=='finished'||got.review||assignment?.execution_scope!=='implementation'||
    assignment.paged_read_scope===true||report?.late||report?.request_id!==got.request_id||
    !report?.claim_id||report.claim_id!==claim?.claim_id||!Number.isSafeInteger(claim?.epoch)||
    !Array.isArray(assignment.inputs)||assignment.inputs.length!==1||
    !/^[a-f0-9]{40}$/.test(report.workspace_evidence?.base_sha??assignment.inputs[0]?.base_sha??'')) return [];
  const names=[...new Set(Array.from(String(report.result??'').matchAll(
    /^Complete unified patch attached as (art_[-\w]{8,128})(?=[ \t(.,;:\r\n]|$)/gm
  ),found=>found[1]))];
  if(names.length>8) throw new Error('too many uploaded patch references in this report; inspect the attachments manually');
  const rows=Array.isArray(got.artifacts)?got.artifacts:[];
  const seen=new Set();
  return names.flatMap(name=>{
    const aliasId=uploadedArtifactId(got.request_id,report.claim_id,name);
    // Owner /get lists sealed uploads by global ID; legacy upload rows omit kind.
    const row=rows.find(item=>artifactName.test(item?.id??'')&&(item.id===aliasId||item.id===name)&&
      (item.kind===undefined||item.kind==='upload')&&item.sealed!==false&&!item.inherited&&
      item.origin_claim_id===report.claim_id&&item.origin_epoch===claim.epoch&&
      Number.isSafeInteger(item.size)&&item.size>0&&item.size<=UPLOADED_PATCH_MAX_BYTES&&/^[a-f0-9]{64}$/.test(item.sha256??''));
    if(!row||seen.has(row.id)) return [];
    seen.add(row.id);
    return [{artifact_id:row.id,sha256:row.sha256,size:row.size,name}];
  });
}

export const UPLOADED_PATCH_MAX_BYTES=8*1024*1024;

// `git format-patch` puts one mail before each commit's diff. Like `git am`, take from each mail what follows the first
// `diff --git` line and leave out the header, the message, the list of files and the signature. A hunk is read by its own line
// counts, so a line of the change that looks like a mail line stays in the change.
const seriesStart=/^From [0-9a-f]{40}(?:[0-9a-f]{24})? /;
function diffsOfSeries(text) {
  const kept=[];let inDiff=false,oldLeft=0,newLeft=0;
  for(const line of text.split('\n')) {
    if(oldLeft>0||newLeft>0) {
      kept.push(line||' '); // an empty line of the file, whose space was lost on the way
      if(line[0]==='-') oldLeft--;
      else if(line[0]==='+') newLeft--;
      else if(line[0]!=='\\') {oldLeft--;newLeft--;}
      continue;
    }
    if(line.startsWith('diff --git ')) inDiff=true;
    else if(line==='-- '||seriesStart.test(line)) inDiff=false;
    if(!inDiff) continue;
    const hunk=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if(hunk) {oldLeft=Number(hunk[1]??1);newLeft=Number(hunk[2]??1);}
    kept.push(line);
  }
  return kept.length?kept.join('\n').replace(/\n*$/,'\n'):'';
}

// One decoder for an uploaded patch, shared by the bridge's adoption at finish and the owner's apply, so both accept the same
// files: the upload is at most 8 MiB as sent, a gzip upload is unpacked (also capped at 8 MiB), then it must be UTF-8 text shaped like
// a unified diff, or a `git format-patch` series, which comes back as its diffs in order with series:true.
// Returns {patch,text} for a usable diff, else {reason}.
export function decodeUploadedPatch(bytes) {
  let patch=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
  if(patch.length>UPLOADED_PATCH_MAX_BYTES) return {reason:'upload is over 8 MiB'};
  if(patch[0]===0x1f&&patch[1]===0x8b) {
    try { patch=gunzipSync(patch,{maxOutputLength:UPLOADED_PATCH_MAX_BYTES}); }
    catch { return {reason:'gzip upload does not unpack within 8 MiB'}; }
  }
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(patch); }
  catch { return {reason:'not UTF-8 text'}; }
  const series=seriesStart.test(text);
  if(series) {text=diffsOfSeries(text);patch=Buffer.from(text);}
  if(text.includes('\0')||!/^(?:diff --git |--- )/.test(text)||!/^@@ [-+]/m.test(text)) return {reason:'not a unified diff'};
  return series?{patch,text,series}:{patch,text};
}

// Owner-initiated apply only. This never reserves, writes the checkout or publishes.
export async function selectUploadedPatch(got,{fetch,parseFiles,allowsPath}) {
  const candidates=reportedUploads(got), valid=[], whyNot=[];
  for(const artifact of candidates) {
    const patch=Buffer.from(await fetch(artifact));
    if(patch.length!==artifact.size||sha(patch)!==artifact.sha256)
      throw new Error(`upload ${artifact.name} does not match the sealed report digest or size; not applied`);
    const decoded=decodeUploadedPatch(patch);
    if(!decoded.patch) { whyNot.push(`${artifact.name}: ${decoded.reason}`); continue; }
    const {text}=decoded;
    let files;
    try { files=parseFiles(decoded.patch); }
    catch { whyNot.push(`${artifact.name}: git cannot read it as a patch`); continue; }
    if(!Array.isArray(files)||!files.length) { whyNot.push(`${artifact.name}: it changes no files`); continue; }
    if(allowsPath&&files.some(file=>!allowsPath(file,text)))
      throw new Error(`upload ${artifact.name} touches paths outside the assignment; not applied`);
    // A gzip upload is applied unpacked, a series as its diffs: sha256 and size name the bytes applied (applyPatch checks them together); upload_sha256 and
    // upload_size keep the sealed upload's own identity.
    valid.push(decoded.patch===patch?{artifact,patch}:{artifact:{...artifact,sha256:sha(decoded.patch),size:decoded.patch.length,upload_sha256:artifact.sha256,upload_size:artifact.size},patch:decoded.patch,series:decoded.series});
  }
  // A worker may attach the same change both as one diff and commit by commit: the one diff is the patch.
  const whole=valid.filter(entry=>!entry.series);
  if(whole.length) valid.splice(0,valid.length,...whole);
  if(valid.length>1) throw new Error('more than one uploaded patch; not applied: '+valid.map(({artifact})=>artifact.name).join(', '));
  if(!valid.length&&candidates.length) throw new Error('no named sealed upload is a usable unified diff; inspect '+candidates.map(a=>a.name).join(', ')+' ('+whyNot.join('; ')+')');
  return valid.length?{artifact:valid[0].artifact,patch:valid[0].patch}:null;
}
