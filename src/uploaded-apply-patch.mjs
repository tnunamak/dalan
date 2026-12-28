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

// Reading an upload. Git would pass over what it does not understand without a word, so the text is read here first, hunk by hunk with
// the hunk's own line counts, and anything that could be read in two ways is refused. What the diffs then do to files, git alone says.
const seriesStart=/^From [0-9a-f]{40}(?:[0-9a-f]{24})? /;
const hunkStart=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const headerLine=/^(?:index|old mode|new mode|new file mode|deleted file mode|similarity index|dissimilarity index|rename (?:from|to)|copy (?:from|to)|Binary files) /;
const bodyLike=line=>/^[-+ ]/.test(line)&&line.trim()!==''&&!/^(?:-- ?$|--- |\+\+\+ )/.test(line);
const refuse=reason=>{throw Object.assign(new Error(reason),{refusal:true});};
const quoted=line=>JSON.stringify(line.slice(0,80));

// The part for one file that starts at lines[at]: {end, kept}. `plain` is a line without a carriage return that only the transport
// put there; the lines of a hunk stay as they are.
function readFilePart(lines,at,plain) {
  const kept=[];let i=at;
  const next=()=>i<lines.length?plain(lines[i]):null, take=()=>{kept.push(next());i++;};
  const name=next();
  if(name.startsWith('diff --git ')) {
    if(!/^diff --git "?a\/.* "?b\//.test(name)) refuse(`the file names in ${quoted(name)} do not start with a/ and b/, as git writes them unless it is told otherwise`);
    take();
    while(next()!==null&&headerLine.test(next())) take();
    if(next()==='GIT binary patch') {
      take();
      while(/^(?:literal|delta) \d+$/.test(next()??'')) {take();while(next()) take();if(next()==='') take();}
    }
  }
  if(next()?.startsWith('--- ')&&i+1<lines.length&&plain(lines[i+1]).startsWith('+++ ')) {
    for(const line of [next(),plain(lines[i+1])]) if(!/^(?:---|\+\+\+) (?:"?[ab]\/|\/dev\/null(?:\s|$))/.test(line)) refuse(`the file name in ${quoted(line)} does not start with a/ or b/, as git writes it unless it is told otherwise`);
    take();take();
  }
  let last=null;
  for(let hunk;(hunk=hunkStart.exec(next()??''));) {
    last=hunk[0];take();
    let left=Number(hunk[1]??1),added=Number(hunk[2]??1);
    while(left>0||added>0) {
      const over=i>=lines.length||i===lines.length-1&&lines[i]==='',line=over?'end of the text':lines[i],sign=line===''||line==='\r'?' ':line[0];
      if(over||!' -+\\'.includes(sign)) refuse(`${quoted(name)}: the hunk ${last} has fewer lines than its header says`);
      if(sign===' ') {left--;added--;} else if(sign==='-') left--; else if(sign==='+') added--;
      kept.push(line||' ');i++; // an empty line of the file, whose space was lost on the way
    }
    if(next()?.startsWith('\\')) take();
  }
  if(next()!==null&&bodyLike(next())) refuse(`${quoted(name)}: ${last?`the hunk ${last} has more lines than its header says`:'its lines have no @@ header above them'}, and git would leave them out without a message, from ${quoted(next())} on`);
  return {end:i,kept};
}

// One mail of `git format-patch`: header, message, the line ---, the list of files, the diff, a signature. A message can quote a diff, or
// a line ---, or both. The diff of the commit is the one after ---, up to the signature. Two of those, or none in a format that has it, is
// a text that can be read in two ways. A cover letter (number 0) has no diff of its own.
function readMail(lines,plain) {
  const subject=lines.slice(0,lines.findIndex(line=>plain(line)==='')).map(plain).find(line=>/^Subject: /i.test(line))??'';
  const count=/^Subject: \[(?:[^\]]* )?(\d+)\/(\d+)\]/i.exec(subject);
  const mail={number:count?Number(count[1]):null,total:count?Number(count[2]):null,patch:null,marked:false};
  if(mail.number===0) return mail;
  const what=`the commit ${quoted(subject.replace(/^Subject: /i,''))}`,found=[];
  let marked=false;
  for(let i=0;i<lines.length;) {
    if(!plain(lines[i]).startsWith('diff --git ')) {if(plain(lines[i])==='---') marked=true;i++;continue;}
    // A quoted diff may be cut short: that is only a fault when it is the diff of the commit.
    const part={start:i,marked,kept:[],fault:null};
    try {while(i<lines.length&&plain(lines[i]).startsWith('diff --git ')) {const file=readFilePart(lines,i,plain);part.kept.push(...file.kept);i=file.end;}}
    catch(error) {if(!error.refusal) throw error;part.fault=error.message;for(i++;i<lines.length&&!/^--[- ]$/.test(plain(lines[i]));) i++;}
    part.end=i;found.push(part);marked=false;
  }
  const own=found.filter(part=>part.marked);
  if(!found.length) return mail;
  if(own.length>1||(own.length?own[0]!==found.at(-1):found.length>1))
    refuse(`${what} quotes a diff in its message or after its change, so the change can be read in two ways`);
  const part=own[0]??found[0];
  if(part.fault) refuse(`${what}: ${part.fault}`);
  const rest=lines.slice(part.end).map(plain),end=rest.findIndex(line=>line==='-- '),stray=rest.slice(0,end<0?undefined:end).find(line=>line.trim());
  if(stray!==undefined) refuse(`${what} has a line after its change that is no part of it: ${quoted(stray)}`);
  return {...mail,marked:!!own.length,patch:part.kept.join('\n')+'\n'};
}

function readSeries(lines,plain) {
  const starts=lines.flatMap((line,at)=>seriesStart.test(line)?[at]:[]);
  return starts.map((at,index)=>readMail(lines.slice(at,starts[index+1]),plain));
}

// All commits that were sent, in one file or in one file for each, in their order. Returns {commits:[text]} or {reason}.
export function commitsInOrder(uploads) {
  const mails=uploads.flat(),changes=mails.filter(mail=>mail.patch!==null);
  if(!changes.length) return {reason:'not a unified diff',nothing:true};
  // git writes the line --- before every diff or before none.
  if(new Set(changes.map(mail=>mail.marked)).size>1) return {reason:'only some of the commits have the line --- before their diff, so a diff in a message can look like a change'};
  const counted=mails.filter(mail=>mail.number!==null);
  if(!counted.length) return uploads.filter(upload=>upload.some(mail=>mail.patch!==null)).length>1
    ?{reason:'the commits are in more than one file and have no numbers such as [PATCH 1/2], so their order is not known'}:{commits:changes.map(mail=>mail.patch)};
  const total=counted[0].total;
  if(counted.length!==mails.length||counted.some(mail=>mail.total!==total)) return {reason:'the commits are not numbered as one series'};
  const numbers=counted.map(mail=>mail.number),double=numbers.find((number,at)=>numbers.indexOf(number)!==at);
  if(double!==undefined) return {reason:`commit ${double} of ${total} is there more than once`};
  for(let number=1;number<=total;number++) if(!numbers.includes(number)) return {reason:`commit ${number} of ${total} is missing`};
  if(numbers.some(number=>number>total)) return {reason:'the commits are not numbered as one series'};
  return {commits:changes.toSorted((a,b)=>a.number-b.number).map(mail=>mail.patch)};
}

function readDiff(lines,plain) {
  const kept=[];
  for(let i=0;i<lines.length;) {
    const line=plain(lines[i]);
    if(seriesStart.test(line)) refuse('it holds a diff and also commits of git format-patch');
    if(line.startsWith('diff --git ')||line.startsWith('--- ')&&plain(lines[i+1]??'').startsWith('+++ ')) {
      const file=readFilePart(lines,i,plain);kept.push(...file.kept);i=file.end;
    } else {kept.push(line);i++;}
  }
  return kept.join('\n');
}

// One decoder for an uploaded patch, shared by the bridge's adoption at finish and the owner's apply, so both accept the same
// files: the upload is at most 8 MiB as sent, a gzip upload is unpacked (also capped at 8 MiB), then it must be UTF-8 text shaped like
// a unified diff, or a `git format-patch` series. Returns {patch,text} for a diff, {patch,text,series:true,mails} for a series, else
// {reason}. `meant` marks a text that is a change but cannot be taken: its sender has to hear that, unlike for a file of notes.
export function decodeUploadedPatch(bytes) {
  let patch=Buffer.isBuffer(bytes)?bytes:Buffer.from(bytes);
  if(patch.length>UPLOADED_PATCH_MAX_BYTES) return {reason:'upload is over 8 MiB'};
  if(patch[0]===0x1f&&patch[1]===0x8b) {
    try { patch=gunzipSync(patch,{maxOutputLength:UPLOADED_PATCH_MAX_BYTES}); }
    catch { return {reason:'gzip upload does not unpack within 8 MiB'}; }
  }
  const start=patch.subarray(0,65536).toString('latin1').replace(/^(?:[ \t]*\r?\n)+/,''),series=seriesStart.test(start);
  const meant=series||/^diff --git /.test(start)||/^--- [^\n]*\n\+\+\+ /.test(start);
  if(!meant) return {reason:'not a unified diff'};
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true}).decode(patch); }
  catch { return {reason:'not UTF-8 text',meant}; }
  if(text.includes('\0')) return {reason:'it holds a zero byte',meant};
  // git writes the first line without a carriage return, so one there came on the way. When every line has one, take one from each.
  const carried=/^[^\n]*\r\n/.test(start),all=carried&&!/(?<!\r)\n/.test(text);
  const plain=carried&&!all?line=>line.replace(/\r$/,''):line=>line;
  if(all) text=text.replaceAll('\r\n','\n');
  try {
    if(!series) {
      const read=readDiff(text.split('\n'),plain);
      return carried?{patch:Buffer.from(read),text:read}:{patch,text};
    }
    const mails=readSeries(text.split('\n'),plain),{commits,reason}=commitsInOrder([mails]);
    // Some of the commits, or none, can be in this file; commitsInOrder judges all files together.
    if(!commits) return {reason,series,mails};
    return {patch:Buffer.from(commits.join('')),text:commits.join(''),series,mails};
  } catch(error) {
    if(!error.refusal) throw error;
    return {reason:error.message,meant,...(series?{series}:{})};
  }
}

// Which of these uploads is the change: one diff, or else all commits together. A worker may attach the same change in both forms; the
// one diff is then the patch. Each upload is {name, decoded}. Returns {patches, names, aside} (aside: the commits not used), {reason, names}
// for a change that cannot be taken, or null when nothing is a change.
export function uploadedChange(uploads) {
  const diffs=uploads.filter(({decoded})=>!decoded.series&&(decoded.patch||decoded.meant)),mails=uploads.filter(({decoded})=>decoded.series);
  const usable=diffs.filter(({decoded})=>decoded.patch),names=list=>list.map(({name})=>name);
  if(usable.length>1) return {reason:'more than one',names:names(usable),many:true};
  if(usable.length) return {patches:[usable[0].decoded.patch],names:names(usable),aside:names(mails)};
  const broken=[...diffs,...mails.filter(({decoded})=>decoded.meant)];
  if(broken.length) return {reason:broken[0].decoded.reason,names:names(broken.slice(0,1))};
  if(!mails.length) return null;
  const {commits,reason,nothing}=commitsInOrder(mails.map(({decoded})=>decoded.mails));
  if(nothing) return null;
  return commits?{patches:commits.map(text=>Buffer.from(text)),names:names(mails),series:true,aside:[]}:{reason,names:names(mails)};
}

// Owner-initiated apply only. This never reserves, writes the checkout or publishes. `asOne` makes one patch of several commits.
export async function selectUploadedPatch(got,{fetch,parseFiles,allowsPath,asOne=patches=>Buffer.concat(patches)}) {
  const candidates=reportedUploads(got),uploads=[],whyNot=[];
  for(const artifact of candidates) {
    const patch=Buffer.from(await fetch(artifact));
    if(patch.length!==artifact.size||sha(patch)!==artifact.sha256)
      throw new Error(`upload ${artifact.name} does not match the sealed report digest or size; not applied`);
    const decoded=decodeUploadedPatch(patch);
    let bad=decoded.patch||decoded.series&&!decoded.meant?null:decoded.reason;
    if(decoded.patch) {
      let files=null;
      try { files=parseFiles(decoded.patch); } catch { bad='git cannot read it as a patch'; }
      if(files&&(!Array.isArray(files)||!files.length)) bad='it changes no files';
    }
    if(bad) whyNot.push(`${artifact.name}: ${bad}`);
    if(!bad||decoded.meant) uploads.push({name:artifact.name,artifact,original:patch,decoded});
  }
  const change=uploadedChange(uploads);
  if(change?.many) throw new Error('more than one uploaded patch; not applied: '+change.names.join(', '));
  if(!change||change.reason) {
    if(!candidates.length) return null;
    if(change&&!whyNot.length) whyNot.push(`${change.names.join(', ')}: ${change.reason}`);
    throw new Error('no named sealed upload is a usable unified diff; inspect '+candidates.map(a=>a.name).join(', ')+' ('+whyNot.join('; ')+')');
  }
  const used=change.names.map(name=>uploads.find(upload=>upload.name===name)),text=Buffer.concat(change.patches).toString('utf8');
  if(allowsPath&&change.patches.some(part=>parseFiles(part).some(file=>!allowsPath(file,text))))
    throw new Error(`upload ${change.names.join(', ')} touches paths outside the assignment; not applied`);
  const [{artifact,original}]=used,patch=change.patches.length>1?asOne(change.patches):change.patches[0];
  // A gzip upload is applied unpacked, a series as one patch: sha256 and size name the bytes applied (applyPatch checks them together);
  // upload_sha256 and upload_size keep the sealed upload's own identity.
  return patch.equals(original)?{artifact,patch}:{artifact:{...artifact,sha256:sha(patch),size:patch.length,upload_sha256:artifact.sha256,upload_size:artifact.size},patch};
}
