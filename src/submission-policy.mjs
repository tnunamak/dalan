import { safeGithubFailure } from './github-fetch-failure.mjs';
import { defaultPath } from './paths.mjs';
import { serviceHomeFor } from './default-home.mjs';
import { secretContent, secretContentRule, hasSecretContent, redactOutput, registerSecret, registeredSecrets } from './redaction.mjs';
import { hiddenFromWorker, hiddenWarning, taskHiddenMessage } from './hidden-text.mjs';
import {secretArrayFields,secretDiagnosticField,secretDiagnosticFields,secretInputFields} from './secret-place.mjs';
import {gitEnv} from './git-env.mjs';
export {secretDiagnosticField};
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { assignmentInput, namedCheckPath, prepareGithubRepo } from './projects.mjs';
import { isCommitSha } from './assignment-input.mjs';
import { firstSegment, laterSegment, readablePath, hasRouterSyntax } from './path-syntax.mjs';
import { assertPortableRequesterMetadata, assertRequesterLocalContextPath, decodeRequesterLocalContext, requesterLocalContextMarker, withRequesterLocalContext } from './requester-local-context.mjs';

const infrastructureError=message=>Object.assign(new Error(message),{code:'DOT_BRIDGE_INFRASTRUCTURE'});
// UTF-8 bytes. The instruction total leaves 8 KiB beside a full brief for the scope list and Dalan's own guidance.
// No worker has been seen to cut an answer. The largest one confirmed whole, to its last line, held 33,351 bytes (ChatGPT,
// 26 December 2026); longer ones are not proven. If a worker's client cuts one, set the numbers just below that size.
export const submissionLimits = Object.freeze({brief:65536,instructions:73728,note:4096,notes:16384});
// Above this size the sender gets a warning, because nobody has seen a much longer text arrive whole.
export const longBriefBytes=32768;
export const malformedSubmissionBytes=invalid_fields=>({brief:null,instructions:null,after_expansion:null,limits:{...submissionLimits},over_by:null,invalid_fields});
function bytes(value) { return Buffer.byteLength(value,'utf8'); }
// What the worker is told besides the brief: the instruction total that submissionLimits.instructions caps.
export const instructionBytes=r=>bytes(r.brief)+bytes(r.expected_output)+bytes(r.execution_scope||'')+bytes(typeof r.scope_text==='string'?r.scope_text:'')+bytes((r.scope_paths||[]).join('\n'))+bytes((Array.isArray(r.output_paths)?r.output_paths:[]).join('\n'));
// Tree paths a mistyped path may have meant: the same file name elsewhere, or a path within a small edit distance.
export function nearestPaths(target,files,limit=3) {
  const edit=(a,b)=>{ let prev=Array.from({length:b.length+1},(_,i)=>i); for(let i=1;i<=a.length;i++) { const row=[i]; for(let j=1;j<=b.length;j++) row[j]=Math.min(prev[j]+1,row[j-1]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1)); prev=row; } return prev[b.length]; };
  const base=target.split('/').pop(), max=Math.max(2,Math.floor(target.length*0.12));
  const dirs=new Set();for(const f of files) for(let i=f.indexOf('/');i>0;i=f.indexOf('/',i+1)) dirs.add(f.slice(0,i));
  const scored=[];
  for(const f of [...files,...dirs]) {
    if(Math.abs(f.length-target.length)>max+3) continue;
    const d=edit(target,f);
    if(d<=max) scored.push([d,f]); else if(f.split('/').pop()===base) scored.push([max+1,f]);
  }
  return scored.sort((x,y)=>x[0]-y[0]||x[1].localeCompare(y[1])).slice(0,limit).map(x=>x[1]);
}
function cap(value,limit,label) {
  if(typeof value!=='string') throw new Error(`invalid ${label}`);
  const measured=bytes(value);
  if(measured>limit) throw new Error(`${label}: ${measured} UTF-8 bytes exceeds ${limit}; cut at least ${measured-limit} bytes`);
  return measured;
}
function checkInstructionSize(r) {
  const total=instructionBytes(r);
  if(total>submissionLimits.instructions) throw Object.assign(new Error(`task instructions: ${total} UTF-8 bytes exceeds ${submissionLimits.instructions}; cut at least ${total-submissionLimits.instructions} bytes`),{expandedPayload:r});
}
/** The size limits of validateSubmission alone, for a job that waits for the owner's approval before it is validated: the
 *  owner is not asked about a job that is refused afterwards. Text that Dalan or the client added is not counted. */
export function assertTaskSize(rendered) {
  const at=rendered.brief.indexOf(requesterLocalContextMarker), own=at<0?rendered.brief:rendered.brief.slice(0,at);
  const brief=briefWithoutBridgeSuffix(own,bridgeSuffixContext(rendered));
  cap(brief,submissionLimits.brief,'brief');
  cap(rendered.expected_output,submissionLimits.instructions,'expected output');
  checkInstructionSize({...rendered,brief});
}
/** The size of the brief as the worker gets it, after hidden values were replaced. It stands in front of the task: a client
 *  that cuts an answer cuts the end, so the worker still sees that something is missing. */
export const briefSize=assignment=>typeof assignment?.brief==='string'?{brief_bytes:bytes(redactOutput(assignment).brief)}:{};
export function validateOwnerNote(text,existingNotes=[]) {
  if(!text) throw new Error('invalid note text');
  const measured=cap(text,submissionLimits.note,'owner note');
  const total=existingNotes.reduce((sum,n)=>sum+bytes(n.text),measured);
  if(total>submissionLimits.notes) throw new Error(`aggregate owner notes: ${total} UTF-8 bytes exceeds ${submissionLimits.notes}; cut at least ${total-submissionLimits.notes} bytes`);
}
// Brackets and parentheses are allowed only as whole router segments (`[id]`, `[...slug]`, `(group)`, `(.)x`; src/path-syntax.mjs).
function paths(value,label) {
  if(!Array.isArray(value)||!value.length||value.some(p=>typeof p!=='string'||!p||p.includes('\0')||p.includes('\\')||p.startsWith('/')||p.split('/').some(x=>x==='..')||/[\x00-\x1f\x7f*?]/.test(p)||(hasRouterSyntax(p)&&!readablePath(p.replace(/^\.\//,'').replace(/\/$/,''))))) throw new Error(`invalid ${label}; explicit repository-relative paths required`);
  return value.map(p=>p.replace(/^\.\//,'').replace(/\/$/,''));
}
// For scope derived from a Git file list: never coerce an unrepresentable file into a different spelling.
export function isLiteralScopePath(value) {
  try { return value !== '.' && paths([value], 'scope_paths')[0] === value; }
  catch { return false; }
}
// output_paths: NEW files the job may create (see docs/usage.md "Creating new files"). Shape only; existence and sensitivity are
// checked against the pinned tree in validateSubmission. Entries must already be in canonical form, so the assignment hash the
// submitter sent is the one that is stored.
export const outputPathLimits=Object.freeze({count:10,length:256});
export const outputPathsHeading='Output paths (output_paths; may create):';
// Comparison keys only: the assignment keeps the submitter's original path strings.
const outputPathKeys=[p=>p,p=>p.toLowerCase(),p=>p.normalize('NFC'),p=>p.normalize('NFC').toLowerCase()];
export function validateOutputPaths(value) {
  const fail=reason=>{throw new Error(`invalid output_paths: ${reason}`);};
  if(!Array.isArray(value)||!value.length) fail('give a non-empty list of repository-relative file paths, e.g. ["docs/notes/research.md"]');
  if(value.length>outputPathLimits.count) fail(`${value.length} paths; at most ${outputPathLimits.count}. Split the job or write fewer files`);
  const seen=new Set();
  for(const p of value) {
    if(typeof p!=='string'||!p) fail('every entry must be a non-empty string');
    if(p.length>outputPathLimits.length) fail(`${p.slice(0,40)}... is ${p.length} characters; at most ${outputPathLimits.length}`);
    if(p.startsWith('/')||/^(?:~|\$HOME)(?:\/|$)/.test(p)||p.includes('\\')) fail(`${p} is not repository-relative; write it relative to the repository root`);
    if(p.split('/').includes('..')) fail(`${p} contains "..": name the file by its path from the repository root`);
    if(/[\x00-\x1f\x7f*?]/.test(p)) fail(`${p} contains a glob or control character; name each file`);
    if(p==='.'||p.endsWith('/')) fail(`${p} names a directory; list the files the job should create`);
    if(p.startsWith('./')) fail(`${p}: write ${p.replace(/^(?:\.\/)+/,'')} (no leading ./)`);
    if(p.split('/').some(x=>!x||x==='.'||x==='.git')) fail(`${p} has an empty, "." or ".git" segment`);
    try { paths([p],'output_paths'); } catch { fail(`${p} has characters that scope paths cannot hold`); }
    if(seen.has(p)) fail(`${p} is listed twice`);
    const conflict=[...seen].find(other=>outputPathKeys.some(key=>{
      const file=key(p),prior=key(other);
      return file===prior||file.startsWith(`${prior}/`)||prior.startsWith(`${file}/`);
    }));
    if(conflict&&outputPathKeys.some(key=>key(p)===key(conflict))) fail(`${p} and ${conflict} name the same file on case-insensitive or Unicode-normalizing filesystems; choose distinct output paths`);
    if(conflict) fail(`${p} and ${conflict} overlap as file and directory; list each new file, not its containing directory`);
    seen.add(p);
  }
  return [...value];
}
// Advisory only: extensionless files are legitimate. Prose never authorizes paths or changes scope.
function warnOutputDirectoryMentions(outputs,text,warn) {
  const mentions=mentionedPaths(text,outputs);
  for(const output of outputs) {
    if(path.posix.extname(output)) continue;
    const nested=mentions.find(file=>file.startsWith(`${output}/`));
    if(nested) warn(`output_paths entry ${output} is an exact new file, not a directory, but the instructions mention ${nested} beneath it. List each new file in output_paths; directories are not supported`);
  }
}
const outputBlock=list=>`${outputPathsHeading}\n${list.join('\n')}`;
// An explicitly chosen pinned repository is a read request, not a write grant.
function omittedPinnedReadScope(assignment) {
  const input=assignment.inputs?.length===1?assignment.inputs[0]:null;
  return assignment.execution_scope==='read-only'&&assignment.scope_paths===undefined&&assignment.read_paths===undefined&&
    assignment.read_list===undefined&&assignment.scope_text===undefined&&assignment.protocol===undefined&&
    (assignment.output_paths===undefined||assignment.output_paths.length===0)&&
    typeof input?.github_repo==='string'&&isCommitSha(input.base_sha)&&
    (input.head_sha===undefined||isCommitSha(input.head_sha))&&input.input_patch===undefined;
}
// Exact spellings of one repository: github.com/o/r, https://github.com/o/r, a trailing .git or a trailing slash all mean o/r.
// Anything else stays as written, so the repository policy still sees and refuses what the caller sent.
export function canonicalGithubRepo(repo) {
  const bare=repo.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i,'').replace(/\/$/,'').replace(/\.git$/,'');
  return bare!==repo&&/^[\w.-]+\/[\w.-]+$/.test(bare)?bare:repo;
}
// Rendering can run more than once before a submission is accepted. Remember
// the requester text, not a template prefix that a requester could write too.
const requesterBriefByRenderedAssignment=new WeakMap();
function unrenderAssignment(assignment) {
  if(!requesterBriefByRenderedAssignment.has(assignment)) return assignment;
  return {...assignment,brief:requesterBriefByRenderedAssignment.get(assignment)};
}
export function renderAssignment(assignment) {
  if(!assignment||typeof assignment!=='object') throw new Error('invalid assignment');
  if(assignment.objective===undefined&&assignment.stop_rule===undefined) return assignment;
  if(typeof assignment.objective!=='string'||!assignment.objective.trim()||typeof assignment.stop_rule!=='string'||!assignment.stop_rule.trim()) throw new Error('structured assignment requires objective and stop_rule');
  const scope=assignment.scope_paths===undefined||assignment.scope_paths?.length===0?[]:paths(assignment.scope_paths,'scope_paths');
  const defaultsToRepository=omittedPinnedReadScope(assignment);
  if(assignment.inputs?.some(i=>i.github_repo)&&!scope.length&&!defaultsToRepository) throw new Error('structured repository assignment requires scope_paths');
  const revisions=(assignment.inputs||[]).map(i=>i.github_repo?`${i.github_repo} at ${i.head_sha||i.base_sha}`:JSON.stringify(i)).join('\n')||'No repository inputs';
  const outs=Array.isArray(assignment.output_paths)&&assignment.output_paths.length&&assignment.output_paths.every(p=>typeof p==='string')?`\n\n${outputBlock(assignment.output_paths)}`:'';
  const requesterBrief=requesterBriefByRenderedAssignment.has(assignment)
    ?requesterBriefByRenderedAssignment.get(assignment):assignment.brief;
  if(requesterBrief!==undefined&&typeof requesterBrief!=='string')
    throw Object.assign(new Error('structured assignment brief must be text'),{code:'invalid_field',field:'brief',bytes:malformedSubmissionBytes(['brief'])});
  const rendered={...assignment,brief:`Objective:\n${assignment.objective}\n\nExact inputs:\n${revisions}\n\n${defaultsToRepository?'Requested scope: pinned repository, subject to read exclusions':`Read allow-list:\n${scope.length?scope.join('\n'):'No repository scope'}`}${outs}\n\nExpected output:\n${assignment.expected_output}\n\nStop rule:\n${assignment.stop_rule}`};
  if(typeof requesterBrief==='string'&&requesterBrief.length) rendered.brief+=`\n\nRequester brief:\n${requesterBrief}`;
  requesterBriefByRenderedAssignment.set(rendered,requesterBrief);
  return rendered;
}
// Canonical digest of the loaded, normalized policy: the auditable policy identity (file version is constant 1).
// Key order in the file cannot change it; raw policy is never stored or exposed.
export function policyDigest(policy) {
  const canonical=value=>Array.isArray(value)?value.map(canonical)
    :value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
  const body=canonical({sensitive_paths:policy?.sensitive_paths??[],exceptions:policy?.exceptions??[],
    sandbox_source_exemptions:policy?.sandbox_source_exemptions??[]});
  return 'sha256:'+createHash('sha256').update(JSON.stringify(body)).digest('hex');
}
export function loadPolicy() {
  const policyName='.config/dot-bridge/submission-policy.json';
  const serviceHome=serviceHomeFor(process.env);
  const file=defaultPath(serviceHome,policyName);
  const ownerHome=os.homedir();
  let legacy;
  let differentHomes=path.resolve(serviceHome)!==path.resolve(ownerHome);
  if(differentHomes) {
    try { differentHomes=fs.realpathSync(serviceHome)!==fs.realpathSync(ownerHome); }
    catch { /* If a home cannot be resolved, keep the conservative lexical comparison. */ }
  }
  const legacyLocation=()=>new Error('policy_legacy_location: the submission policy is at the legacy location; move it into the service home');
  const unreadable=()=>new Error('policy_unreadable: could not read the service submission policy');
  let entry, legacyEntry, resolved, resolvedLegacy, canonicalHome;
  try {
    entry=fs.lstatSync(file,{throwIfNoEntry:false});
    if(differentHomes) {
      try { legacy=defaultPath(ownerHome,policyName);legacyEntry=fs.lstatSync(legacy,{throwIfNoEntry:false}); }
      // A legacy location that cannot be listed (a loop or a non-directory above it) holds no policy, so it cannot
      // refuse a valid service policy. With no service policy, stay fail-closed.
      catch(error) { if(!entry) throw error; }
    }
    if(entry) {
      resolved=fs.realpathSync(file);
      canonicalHome=fs.realpathSync(serviceHome);
      if(legacyEntry) {
        try { resolvedLegacy=fs.realpathSync(legacy); }
        catch(error) { if(!['ENOENT','ELOOP','ENOTDIR'].includes(error.code)) throw error; }
      }
    }
  } catch { throw unreadable(); }
  if(!entry) {
    if(legacyEntry) throw legacyLocation();
    const empty={version:1,sensitive_paths:[],exceptions:[],sandbox_source_exemptions:[]}; return {...empty,digest:policyDigest(empty)};
  }
  if(resolvedLegacy&&resolved===resolvedLegacy) throw legacyLocation();
  const relative=path.relative(canonicalHome,resolved);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)) throw unreadable();
  // The service owner controls the policy directory. Validate and read one file snapshot during rotation.
  const modeError=new Error('submission policy must be mode 0600');
  let fd, raw;
  try {
    fd=fs.openSync(resolved,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()) throw unreadable();
    if((stat.mode&0o777)!==0o600) throw modeError;
    raw=fs.readFileSync(fd,'utf8');
  } catch(error) { throw error===modeError?error:unreadable(); }
  finally { if(fd!==undefined) fs.closeSync(fd); }
  let p;
  try { p=JSON.parse(raw); } catch { throw new Error('invalid submission policy'); }
  if(!p||typeof p!=='object'||Array.isArray(p)||p.version!==1) throw new Error('invalid submission policy');
  const keys=['version','sensitive_paths','exceptions','sandbox_source_exemptions'];
  if(Object.keys(p).some(key=>!keys.includes(key)))
    throw new Error('invalid submission policy: unknown top-level key; allowed keys are '+keys.join(', '));
  if(!Array.isArray(p.sensitive_paths??[])||!Array.isArray(p.exceptions??[])||!Array.isArray(p.sandbox_source_exemptions??[])) throw new Error('invalid submission policy');
  paths(p.sensitive_paths?.length?p.sensitive_paths:['placeholder'],'sensitive_paths');
  for(const e of p.exceptions||[]) {
    if(!e.id||typeof e.id!=='string'||!e.github_repo||typeof e.reason!=='string'||!e.reason.trim()) throw new Error('invalid sensitive scope exception');
    paths([e.path],'exception path');
  }
  const sourceExemptions=(p.sandbox_source_exemptions||[]).map(e=>{
    if(!e||Object.keys(e).sort().join(',')!=='blob_sha,github_repo,path,reason'||typeof e.github_repo!=='string'||!/^[-A-Za-z0-9_.]+\/[-A-Za-z0-9_.]+$/.test(e.github_repo)||e.github_repo.split('/').some(part=>part==='.'||part==='..'||part.includes('..'))||typeof e.blob_sha!=='string'||!/^[a-f0-9]{40}$/.test(e.blob_sha)||typeof e.reason!=='string'||!e.reason.trim()) throw new Error('invalid sandbox source exemption');
    const [normalized]=paths([e.path],'sandbox source exemption path');
    if(normalized!==e.path||e.path.length>256||e.path.split('/').some(part=>!part||part==='.'||part==='..'||part==='.git')||!codeFile.test(e.path)||hardPath(e.path)) throw new Error('invalid sandbox source exemption path');
    return {github_repo:e.github_repo,path:e.path,blob_sha:e.blob_sha,reason:e.reason};
  });
  const loaded={version:1,sensitive_paths:(p.sensitive_paths||[]).map(s=>paths([s],'sensitive_paths')[0]),exceptions:(p.exceptions||[]).map(e=>({...e,path:paths([e.path],'exception path')[0]})),sandbox_source_exemptions:sourceExemptions}; return {...loaded,digest:policyDigest(loaded)};
}
// Known secret locations and file formats. A word in an ordinary source or
// documentation filename is not evidence of a secret.
// A template such as .env.example is an ordinary file: it is there to be read, and the content filter still hides values in it.
const secretLocation=/(?:^|\/)(?:\.env(?![^/]*[-_.](?:example|sample|template)$)[^/]*|\.ssh|\.gnupg|\.aws|\.npmrc|\.netrc|\.git-credentials|\.pgpass|\.pypirc|\.?htpasswd|shadow|kubeconfig(?:\.[^/]*)?|id_(?:rsa|dsa|ed25519|ecdsa)(?:[-_.][^/]*)?|[^/]+\.secrets|\.secrets?|\.credentials?)(?:\/|$)|(?:^|\/)(?:\.docker|\.kube)\/config(?:\.json)?$|\.(?:pem|p12|pfx|key|keystore|jks|ppk|tfstate(?:\.backup)?)$/i;
const credentialStoreName=String.raw`(?:secrets?|credentials?|passwords?|passwd|private[-_.]?key|gpg[-_.]?secret|service[-_]account|(?:github[-_])?recovery[-_.]?(?:keys?|codes?)|(?:aws[-_]credentials|(?:[\w.-]+[-_])?credentials?[-_](?:backup|store)|passwords?[-_](?:backup|store))|(?:client|jwt)[-_]secret|signing(?:[-_]key)?|(?:auth|access|refresh|api|bearer|session|oauth|id|gh|github|gitlab|npm|pypi|slack|discord|telegram|bot|personal|service|deploy|registry|vault|jwt)[-_.]?tokens?)`;
const credentialStoreFormat=String.raw`(?:json|ya?ml|toml|ini|cfg|conf|txt|png|asc|backup|bak|env|properties|csv)`;
// These whole-name patterns contain recognized qualifiers only. In particular,
// an unrelated prefix in common-passwords.txt does not name a credential store.
const credentialStoreQualifier=String.raw`(?:app|aws|azure|ci|db|dev|development|gcp|local|my|prod|production|stage|staging|test)`;
const credentialStore=new RegExp(String.raw`(?:^|/)\.?(?:${credentialStoreName}(?:\.${credentialStoreFormat})?|${credentialStoreQualifier}[-_.]${credentialStoreName}\.${credentialStoreFormat})$`,'i');
const secretBackupSuffix=/(?:(?:\.(?:bak|backup|orig|old|save))|~)+$/i;
// Bare token stores are distinct from names such as design-tokens.json.
const tokenStore=/(?:^|\/)(?:\.?token(?:\.(?:txt|json|env|ya?ml|key|secret|cfg|conf|ini))?|\.?tokens\.(?:txt|env|key|secret))$/i;
const codeFile=/\.(?:ts|tsx|js|jsx|mjs|cjs|py|pyi|rs|go|java|kt|kts|swift|rb|php|cs|c|h|cc|cpp|hpp|m|mm|scala|css|scss|less|html|vue|svelte|astro|md|mdx|rst|adoc|snap|graphql|gql|proto|dart|ex|exs|elm|lua|r|jl|zig|nix|sql)$/i;
// An older policy file may still list a name that is withheld today (dump.sql). It stays valid, and that entry does nothing.
export function isSourceExemptionPath(file) {
  return typeof file==='string'&&codeFile.test(file)&&!withheldName(file);
}
const knownSecretPath=file=>secretLocation.test(file)||credentialStore.test(file)||tokenStore.test(file);
const orItsBackup=(file,test)=>{
  if(test(file)) return true;
  const original=file.replace(secretBackupSuffix,'');
  return original!==file&&test(original);
};
const hardPath=file=>orItsBackup(file,knownSecretPath);
// Settings, key files and database dumps, known by the file name alone. A directory of such a name withholds nothing.
// Each pattern reads a name once from its start; none may repeat a part that can match in two ways.
const stage=String.raw`(?:prod(?:uction)?|stag(?:e|ing)|dev(?:elopment)?|local|test(?:ing)?|qa|uat|preprod|preview|live|ci|docker|secrets?|private)`;
const templateName=/(?:^|[-_.])(?:example|sample|template)(?:\.[a-z]+)?$/i;
const secretFileName=new RegExp(String.raw`^(?:${[
  // prod.env, app.env.local, env.production, .dev.vars, terraform.tfvars
  String.raw`.+\.env(?:\.${stage})?`, String.raw`env\.${stage}(?:\.local)?`, String.raw`\.dev\.vars(?:\.${stage})?`, String.raw`.+\.tfvars(?:\.json)?`,
  // Logins and settings that one tool keeps under a fixed name.
  String.raw`_netrc`, String.raw`\.terraformrc`, String.raw`terraform\.rc`, String.raw`credentials\.tfrc\.json`, String.raw`\.?vault[-_]pass(?:word)?(?:\.txt)?`, String.raw`\.vault-token`,
  String.raw`\.my\.cnf`, String.raw`\.dockercfg`, String.raw`\.s3cfg`, String.raw`\.boto`, String.raw`local\.settings\.json`, String.raw`wp-config\.php`,
  // Key files: deploy_key, serviceAccountKey.json, gcp-key.json, client_secret_123.json
  String.raw`(?:[\w.-]*[-_.])?deploy[-_]?key`,
  String.raw`(?:[\w.-]*[-_.])?service[-_]?account(?:[-_]?(?:key|file|credentials?))?(?:[-_.](?:${stage}|\d+|[0-9a-f]{8,}))?\.json`,
  String.raw`(?:[\w.-]*[-_.])?(?:(?:gcp|gcloud|gcs|google|firebase)[-_.](?:sa[-_.])?(?:key(?:file)?|credentials?)|sa[-_.]key)\.json`,
  String.raw`application_default_credentials\.json`, String.raw`client[-_]?secrets?(?:[-_.][\w.-]*)?\.json`,
  // backup.sql, prod_dump.sql.gz, dump-2026-01-31.sql, pg_dump_users.sql
  String.raw`(?:(?:[\w.-]*[-_.])?(?:pg|mysql|sql|db)?(?:dump|backup)(?:[-_.]?\d[\d_.-]*)?|(?:pg_?|mysql|db[-_]?)?dump[-_.][\w.-]*)\.sql(?:\.(?:gz|bz2|xz|zst|zip))?`,
].join('|')})$`,'i');
const firebaseKeyName=/firebase[-_]?adminsdk/i;
const secretFile=file=>{
  const name=file.slice(file.lastIndexOf('/')+1);
  return !templateName.test(name)&&(secretFileName.test(name)||(firebaseKeyName.test(name)&&/\.json$/i.test(name)));
};
const withheldName=file=>hardPath(file)||orItsBackup(file,secretFile);
// A host path the worker is told to read (never a repository path); other leading-slash tokens in prose are routes (/v1, /me).
// A token shaped like a file (a path, a dotfile, a home path or a known file extension), not an identifier like input.privateKey.
const fileShaped=file=>/[\/~$]/.test(file)||file.startsWith('.')||sourceExtension.test(file);
const hostPath=/^(?:~|\$HOME)(?:\/|$)|^\/(?:home|root|etc|var|tmp|usr|opt|proc|sys|dev|run|mnt|media|srv|boot|private|Users|Library|Volumes)(?:\/|$)/;
// Secret values by shape: private keys, GitHub/AWS/OpenAI/Stripe/Slack/Google/GitLab/npm tokens, URLs with an inline password
// (local and example hosts excepted: postgres://postgres:postgres@localhost is a test fixture).
export { secretContent } from './redaction.mjs';
const authority=/\b(?:we|you|dot)\s+(?:have|has|can use)\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:free|available|live|idle|worker)\s+)*(?:slots?|lanes?|workers?)\b|\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:free|available|live|idle)\s+(?:slots?|lanes?|workers?)\b|\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:(?:free|available|live|idle|worker|dot)\s+)*(?:slots?|lanes?|workers?)\s+(?:are\s+)?(?:free|available|idle|remaining|open)\b|\b(?:keep|fill|maintain)\s+(?:all\s+)?(?:\d+\s+)?(?:slots?|lanes?)\s+(?:full|busy)/i;
// Role words only. A regex cannot tell a named person from a role or a product, so named-person claims are a documented residual.
const grantedAuthority=/\b(?:the\s+)?(?:owner|user|operator|admin(?:istrator)?|maintainer|requester)\s+(?:has\s+)?(?:grants?|granted|approves?|approved|authorizes?|authorized)\s+(?:new|additional|expanded)\s+(?:authority|access|permissions?)\b/i;
export function within(p,scope) { return !/^(?:\/|~\/|\$HOME\/)/.test(p)&&!p.split('/').includes('..')&&scope.some(s=>s==='.'||p===s||p.startsWith(`${s}/`)); }
const sourceExtension=/\.(?:mjs|cjs|jsx|ts|tsx|py|rs|go|md|txt|html|css|scss|sh|json|yaml|yml|toml|ini|conf|sql|vue|svelte|xml|pem|key|asc|jks|keystore|ppk|tfstate(?:\.backup)?)$/i;
const pathToken=new RegExp(`(?<![A-Za-z0-9_.@-])((?:(?:~|\\$HOME)?\\/|\\.?\\.?\\/)?${firstSegment}(?:\\/${laterSegment})*\\/?)(?![A-Za-z0-9_@-])`,'gm');
const plainToken=/(?<![A-Za-z0-9_.@-])((?:(?:~|\$HOME)?\/|\.?\.?\/)?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*\/?)(?![A-Za-z0-9_@-])/g;
// Router segments (`[id]`, `(group)`, `+page.svelte`) join a token only in a path with a `/`. A slash-free token with brackets or
// parentheses ("(credentials)", "[1]", "(x).env") is read as before, on plain characters, so a wrapped name is still seen.
function pathTokens(text) {
  return [...text.matchAll(pathToken)].flatMap(m=>hasRouterSyntax(m[1])&&!m[1].includes('/')?[...m[1].matchAll(plainToken)].map(sub=>Object.assign([sub[0],sub[1]],{index:m.index+sub.index})):[m]);
}
// Prose outside the repository is context, never a scope grant. Capture the whole
// spelling so a token inside $CONFIG_DIR/client.toml cannot become a repo path.
function externalPathMentions(text) {
  const pattern=/(?<![A-Za-z0-9_./:@)\]}<-])((?:\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})[\/\\]|[A-Za-z]:[\/\\]|\\\\)[^\s`"'<>;,!?]*)/g;
  // Capture variable, drive and UNC spellings before splitting ordinary path tokens.
  return [...text.matchAll(pattern)];
}
function mentionedPaths(text,knownPaths=[],nonRepositoryNames=new Set()) {
  const roots=new Set(knownPaths),known=new Set(roots);
  for(const file of roots) for(let i=file.indexOf('/');i>=0;i=file.indexOf('/',i+1)) known.add(file.slice(0,i));
  const authoritative=file=>{
    if(known.has(file)) return true;
    for(let i=file.indexOf('/');i>=0;i=file.indexOf('/',i+1)) if(roots.has(file.slice(0,i))) return true;
    return false;
  };
  const unwrap=file=>{const name=file.replace(/^_+|_+$/g,'');return file.startsWith('_')&&file.endsWith('_')&&(known.has(name)||hardPath(name)||(name.startsWith('@')&&(known.has(name.slice(1))||hardPath(name.slice(1)))))?name:file;};
  // Names written with a slash (./old.mjs, Makefile/) stay explicit paths after normalization.
  const explicit=new Set(),external=new Set();
  const hostMentions=externalPathMentions(text);
  const tokens=[...hostMentions,...pathTokens(text).filter(m=>!hostMentions.some(h=>m.index>=h.index&&m.index<h.index+h[0].length))];
  const candidates=tokens.map(m=>{
    const outside=hostMentions.includes(m);
    let file=outside?m[1].replace(/[.)]+$/,''):normalize(m);
    if(file===null) return null;
    // HOME is a known host location. Keep it out of the warning-only variable path set.
    const homePrefix=outside&&/^\$(?:HOME|\{HOME\})[/\\]/.exec(file);
    if(homePrefix) file='$HOME/'+file.slice(homePrefix[0].length).replaceAll('\\','/');
    else if(outside) external.add(file);
    if(homePrefix||m[1].includes('/')) explicit.add(file);
    return file;
  });
  function normalize(m) {
    const raw=m[1];
    // A JSX/HTML tag name right after `<` or `</` (</Button>, <Card.Header>, <Icon />) is markup, not a path. A hard
    // sensitive name in that position (<credentials>) is still treated as a reference.
    if(text[m.index-1]==='<'&&/^\/?[A-Za-z][A-Za-z0-9_.:-]*$/.test(raw)&&!hardPath(raw.replace(/^\//,''))) return null;
    if(authoritative(raw)||nonRepositoryNames.has(raw)) return raw;
    // A leading slash inside an HTTP URL is not a host filesystem reference.
    if(/https?:\/$/i.test(text.slice(0,m.index))) return null;
    let file=raw.replace(/\/+$/,'').replace(/\.+$/,'');
    if(authoritative(file)) return file;
    file=unwrap(file);
    const referenced=unwrap(file.replace(/^@/,''));
    if(file.startsWith('@')&&(authoritative(referenced)||referenced.includes('/')||referenced.startsWith('.')||sourceExtension.test(referenced)||hardPath(referenced))) file=referenced;
    if(authoritative(file)) return file;
    if(/^(?:~\/|\$HOME\/|\/)/.test(file)) return file;
    return file.replace(/^\.\//,'').replace(/^[ab]\//,'');
  }
  const found=candidates.filter(file=>{
    // Exact tree/scope names and explicit lists carry authority. Ordinary words,
    // framework brands and hostnames do not establish repository paths.
    if(file===null) return false;
    if(external.has(file)) return true;
    if(authoritative(file)||nonRepositoryNames.has(file)) return true;
    if(/^(?:e\.g\.|i\.e\.)\/(?:e\.g|i\.e)\.?$/i.test(file)) return false;
    if(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\//.test(file)) return false;
    if(/^(?:~\/|\$HOME\/|\/)/.test(file)) return true;
    if(file.startsWith('.')) return hardPath(file)||file.includes('/');
    if(file.includes('/')) return sourceExtension.test(file)||file.split('/').some(part=>part.includes('.'));
    return sourceExtension.test(file)||(file.includes('.')&&hardPath(file));
  });
  return Object.assign(found,{explicit,external});
}
export function scanGit(mirror,args,spawn=spawnSync) {
  const maxBuffer=32*1024*1024;
  const r=spawn('git',['-C',mirror,...args],{encoding:'utf8',timeout:30000,maxBuffer,env:gitEnv()});
  if(r.error?.code==='ENOBUFS'||r.error?.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new Error(`PR diff too large to scan: more than ${maxBuffer/1024/1024} MiB; split the review or name fewer files`);
  if(r.error||r.status!==0) {
    // Inspect before clipping: a token crossing a clipping boundary must not leak.
    const stderr=String(r.stderr??'');
    let excerpt='';
    if(!hasSecretContent(stderr)) {
      const safe=mirror?stderr.split(String(mirror)).join('[mirror]'):stderr;
      const data=Buffer.from(safe,'utf8'),limit=2048;
      excerpt=(data.length>2*limit
        ?data.subarray(0,limit).toString('utf8')+'[truncated]'+data.subarray(-limit).toString('utf8')
        :safe).trim();
      if(secretContent.test(excerpt)) excerpt='';
    }
    // Never interpolate argv, environment, or the spawn error's raw message.
    const subcommand=/^[a-z][a-z-]{0,31}$/.test(args[0]??'')&&!secretContent.test(args[0])?args[0]:'command';
    const outcome=r.error?.code==='ETIMEDOUT'?'timed out':r.signal?`was stopped by ${r.signal}`:Number.isInteger(r.status)?`exited ${r.status}`:'failed to start';
    throw infrastructureError(`submission scope scanner failed: git ${subcommand} ${outcome}${excerpt?': '+excerpt:''}`);
  }
  return r.stdout;
}
const git=scanGit;
const secretInChange='secret content in this change';
const leftOutForSecret=entry=>typeof entry.reason==='string'&&entry.reason.startsWith(secretInChange);
const secretPathDigest=file=>createHash('sha256').update(file).digest('hex');
// Said of every name that is only a name in the text: true for each kind of job and each worker.
const namingGivesNoAccess='Naming it gives no access; scope_paths and output_paths decide.';
const namingChangesNothing='naming it in the text changes nothing.';
// Code for the environment, and hardly ever a file of that name: no warning. Such a file stays withheld.
const environmentObject=/^(?:process|import\.meta|Deno|Bun)\.env$/;
// A bare word (no `/`, no extension) is prose, not a path: `web`, `data`, `tests`. Only a secret name
// (credentials, id_rsa, kubeconfig) gets a warning of its own. A bare filename (README.md) names a path only when it
// resolves to exactly one file in the tree; ambiguous or absent names, and in-scope matches, are not rejections.
const bareToken=file=>!file.includes('/')&&!/^(?:~|\$HOME)/.test(file);
const bareWord=file=>bareToken(file)&&!file.slice(1).includes('.')&&!file.startsWith('.');
// The worker's auto-reviewer judges reads against the brief's prose as well as structured scope_paths. Include the scoped files
// in a free-form brief so both descriptions agree. Structured briefs already carry the list (renderAssignment). Idempotent:
// a brief that has the marker is left as it is.
// A unified diff inlined in a brief (raw or fenced) is code under review, not instructions: its content lines hold regex
// literals, URL routes, shebangs and relative imports (/changed/, /me, /usr/bin/env, ../../x.js). Only lines inside a real
// hunk count: a `diff --git` header, then `@@ -a,b +c,d @@`
// whose line counts are consumed exactly, so prose after a hunk (or under a forged header) is scanned as prose. Path-shaped
// tokens in code still go through inspect (hard and policy-listed names); the secret scan sees the whole assignment;
// header paths (diff --git, ---, +++) keep their scope checks.
const diffMeta=/^(?:index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |rename (?:from|to) |copy (?:from|to) |Binary files )/;
const npmSpecifier=/^@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*(?:\/|$)/;
function codeInDiffFences(brief,inspect) {
  const checkTokens=code=>{
    for(let token of code.split(/[\s'"`(),;{}\[\]<>=|]+/)) {
      if(!token||/^https?:\/\//i.test(token)||npmSpecifier.test(token)) continue;
      const raw=token.slice(token.lastIndexOf(':')+1).replace(/^@/,'').replace(/^\/+/,'/');
      token=raw.replace(/^(?:\.{1,2}\/)+|^\/+/,'').replace(/[.\/]+$/,'');
      if(token&&(token.includes('/')||/\.[A-Za-z0-9]{1,8}$/.test(token))) inspect(token,raw);
    }
  };
  // A hunk is code only if its line counts are consumed exactly; one cut short by a non-diff line is scanned as prose, whole.
  const out=[];let state='prose',oldLeft=0,newLeft=0,hunk=null;
  const closeHunk=complete=>{ if(!hunk) return; if(complete) { checkTokens(hunk.context);for(const l of hunk.lines) if(l[0]!=='\\') checkTokens(l.slice(1)); out.push(hunk.header,...hunk.lines.map(l=>l[0]==='\\'?l:l[0])); } else out.push(hunk.raw,...hunk.lines); hunk=null; };
  for(const line of brief.split('\n')) {
    if(hunk&&(oldLeft>0||newLeft>0)) {
      const kind=line[0];
      if(line==='\\ No newline at end of file') { hunk.lines.push(line);continue; }
      if(kind===' '&&oldLeft>0&&newLeft>0) { oldLeft--;newLeft--;hunk.lines.push(line);continue; }
      if(kind==='-'&&oldLeft>0) { oldLeft--;hunk.lines.push(line);continue; }
      if(kind==='+'&&newLeft>0) { newLeft--;hunk.lines.push(line);continue; }
      closeHunk(false);state='prose';
    } else if(hunk&&line==='\\ No newline at end of file') { hunk.lines.push(line);continue; }
    else closeHunk(true);
    const header=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(.*)$/.exec(line);
    if(line.startsWith('diff --git ')) state='file';
    else if(header&&state==='file') { hunk={raw:line,header:line.slice(0,line.length-header[3].length),context:header[3],lines:[]};oldLeft=Number(header[1]??1);newLeft=Number(header[2]??1);continue; }
    else if(state==='file'&&!diffMeta.test(line)) state='prose';
    out.push(line);
  }
  closeHunk(!(oldLeft>0||newLeft>0));
  return out.join('\n');
}
export const allowListHeading='Read allow-list (scope_paths; every path below, and everything under a listed directory, may be read):';
const allowListBlock=(list,more=0)=>{
  const lines=[allowListHeading,...list];
  if(more) lines.push(`...and ${more} more paths in scope_paths, all readable`);
  return lines.join('\n');
};
// What admission may append to a stored brief, in order: the sensitive-file scope note, then the scope_paths
// allow-list, then the output_paths list. The note builder and the strip pattern share these constants so the
// appended text and what a read-back strips cannot drift apart.
const scopeNoteWithheld='withheld from the workspace', scopeNoteOutside='outside scope_paths';
export const bridgeScopeNote=(dropped,withheld)=>`\n\nBridge scope note: ${dropped.length} sensitive file(s) are ${withheld?scopeNoteWithheld:scopeNoteOutside}; do not read them: ${dropped.slice(0,20).map(d=>d.path).join(', ')}${dropped.length>20?`, and ${dropped.length-20} more`:''}.`;
// The strict shape a suffix path takes when nothing else vouches for it: repository-relative, no whitespace
// or separator characters, no empty, '.' or '..' segment. R-14g/R-14i: a path outside this shape (a space,
// colon or comma in a tree name, say) is still one the bridge accepts and writes, so it strips too, but only
// where the read-back can match it: an allow-list or output_paths block exactly as the builder writes it for
// the resubmitted scope_paths or output_paths, or a scope note entry that loosePath accepts.
const suffixPath=p=>typeof p==='string'&&p.length>0&&!p.startsWith('/')&&!p.startsWith('./')&&!p.endsWith('/')&&!p.endsWith('.')&&
  !/[\s\\*?:,"'`\x00-\x1f\x7f]/.test(p)&&p.split('/').every(segment=>segment&&segment!=='.'&&segment!=='..')&&
  (!hasRouterSyntax(p)||readablePath(p));
// Home prefixes and .git segments are never repository paths the builders list. The note names
// dropped sensitive files, so its entries may be sensitive; allow-list and output lines may not:
// scope handling refuses a sensitive scope entry and validateOutputPaths plus the same sensitive
// check guard output_paths, so a builder never emits one there.
const suffixRepoPath=p=>suffixPath(p)&&!/^(?:~|\$HOME)(?:\/|$)/.test(p)&&!p.split('/').some(segment=>segment.toLowerCase()==='.git');
const suffixAllowPath=p=>suffixRepoPath(p)&&isLiteralScopePath(p)&&!hardSensitiveRepoPath(p);
// R-14g: a repository path the bridge accepts but the strict shape refuses. Scope and output paths may
// hold a space, colon, comma or quote, and a dropped file is named as git names it. None holds a line
// break, control character, backslash, '*' or '?' (the scope validator refuses them), a home prefix or a
// .git segment.
const loosePath=p=>typeof p==='string'&&p.length>0&&!p.startsWith('/')&&!p.startsWith('./')&&!p.endsWith('/')&&!p.endsWith('.')&&
  !/[\\*?\x00-\x1f\x7f]/.test(p)&&p.split('/').every(segment=>segment&&segment!=='.'&&segment!=='..')&&
  (!hasRouterSyntax(p)||readablePath(p))&&!/^(?:~|\$HOME)(?:\/|$)/.test(p)&&!p.split('/').some(segment=>segment.toLowerCase()==='.git');
// Note entries are joined by ', ', and a name may itself hold ', '. Is there a split of the pieces into
// exactly `want` consecutive entries that all pass `ok`? Only existence matters: the strip removes the
// whole block either way. The builder lists at most 20 entries, so the search is bounded.
function noteSplit(pieces,want,ok) {
  if(pieces.length>200) return false;
  const memo=new Map();
  const fits=(at,left)=>{
    if(at===pieces.length) return left===0;
    if(left===0||pieces.length-at<left) return false;
    const key=at*32+left; if(memo.has(key)) return memo.get(key);
    let found=false;
    for(let end=at+1;!found&&end<=pieces.length-left+1;end++) found=ok(pieces.slice(at,end).join(', '))&&fits(end,left-1);
    memo.set(key,found); return found;
  };
  return fits(0,want);
}
const suffixCount=text=>/^\d+$/.test(text)&&String(Number(text))===text?Number(text):null;
// One suffix block, exactly as its builder writes it, or null. The note's count equals its listed
// paths plus any ", and M more" remainder (listed capped at 20, as bridgeScopeNote slices), with no
// duplicate entries. Allow-list lines are scope paths with no duplicates and an optional exact
// "...and N more" trailer: N unlisted paths still count in scope_paths, whose joined bytes the
// instruction limit caps, so a larger N cannot come from withAllowList. Output lines must pass
// validateOutputPaths (count, length, duplicates, overlaps) and the sensitive check. The listed
// allow-list bytes are capped at the room withAllowList fits them into: the brief limit less the
// heading and its 80-byte trailer reserve.
// R-14g/R-14h: context holds the resubmitted scope_paths and output_paths. An allow-list or output block
// equal to what the builder writes for them strips even when a path is outside the strict shape or, for
// scope_paths, listed twice; requester lines under a heading match neither and stay.
function parseSuffixBlock(text,context={}) {
  if(text.startsWith('Bridge scope note: ')) {
    const note=new RegExp(`^Bridge scope note: (\\d+) sensitive file\\(s\\) are (${scopeNoteWithheld}|${scopeNoteOutside}); do not read them: ([^\\n]+)\\.$`).exec(text);
    if(!note) return null;
    const count=suffixCount(note[1]),listed=note[3];
    if(count===null||count<1)return null;
    function entriesFor(text,want){
      const entries=text.split(', ');
      // A dropped path can itself contain the list separator.
      return (entries.length===want?entries.every(loosePath)&&new Set(entries).size===entries.length
        :noteSplit(entries,want,loosePath))?entries:null;
    }
    // All entries are shown at counts up to 20. A file name may end like
    // the truncation marker; only a count above 20 can have that marker.
    let entries;
    if(count<=20) entries=entriesFor(listed,count);
    else{
      const remainder=/^(.*), and (\d+) more$/.exec(listed);
      if(!remainder||suffixCount(remainder[2])!==count-20)return null;
      entries=entriesFor(remainder[1],20);
    }
    return entries?{kind:'note',entries,count,withheld:note[2]===scopeNoteWithheld}:null;
  }
  if(text.startsWith(`${allowListHeading}\n`)) {
    const lines=text.slice(allowListHeading.length+1).split('\n');let more=0;
    const trailer=/^\.\.\.and (\d+) more paths in scope_paths, all readable$/.exec(lines[lines.length-1]);
    if(trailer) { more=suffixCount(trailer[1]);lines.pop(); }
    const room=submissionLimits.brief-bytes(`\n\n${allowListHeading}\n`)-80;
    const shape=more!==null&&(!trailer||more>=1)&&lines.length&&lines.every(suffixAllowPath)&&
      new Set(lines).size===lines.length&&
      lines.reduce((used,p)=>used+bytes(p)+1,0)<=room&&
      bytes(lines.join('\n'))+2*more<=submissionLimits.instructions;
    // R-14g/R-14h: exactly what withAllowList writes for the resubmitted scope_paths (a prefix, then the
    // trailer count of the rest), even with a space, colon or comma in a path, or a path listed twice.
    const exact=!shape&&more!==null&&(!trailer||more>=1)&&lines.length>0&&Array.isArray(context.scope)&&
      lines.length+more===context.scope.length&&lines.every((p,i)=>p===context.scope[i]&&loosePath(p)&&isLiteralScopePath(p)&&!hardSensitiveRepoPath(p));
    return shape||exact?{kind:'allow',lines,more}:null;
  }
  if(text.startsWith(`${outputPathsHeading}\n`)) {
    const lines=text.slice(outputPathsHeading.length+1).split('\n');
    let valid=true;
    try { validateOutputPaths(lines); } catch { valid=false; }
    // R-14g: a path with a space, colon or comma strips when the block is exactly the resubmitted output_paths.
    const exact=Array.isArray(context.outputs)&&lines.length===context.outputs.length&&lines.every((p,i)=>p===context.outputs[i]&&loosePath(p));
    return valid&&lines.every(p=>(suffixRepoPath(p)||exact)&&!hardSensitiveRepoPath(p))?{kind:'output',lines}:null;
  }
  return null;
}
// Parse a trailing suffix strictly in builder order (note, allow-list, output_paths): the tail
// from the first heading of the contiguous block sequence at the end of the brief must be exactly
// those blocks, each preceded by a blank line, in that order with no repeats, and no longer than
// the brief limit a stored brief is capped at. Anything else -- prose lines, a wrong count, a
// trailing newline or CRLF, out-of-order or doubled blocks -- is not a suffix and stays in the
// brief to be scanned as requester text. A heading earlier in the brief, separated from the tail
// by prose, is requester text and does not block stripping the real tail.
function parseBridgeSuffix(brief,context={}) {
  if(typeof brief!=='string') return null;
  const markers=[`\n\nBridge scope note: `,`\n\n${allowListHeading}\n`,`\n\n${outputPathsHeading}\n`];
  const starts=new Set();
  for(const marker of markers)
    for(let at=brief.indexOf(marker);at>=0;at=brief.indexOf(marker,at+1))
      if(brief.length-at<=submissionLimits.brief) starts.add(at);
  for(const start of [...starts].sort((a,b)=>a-b)) {
    const blocks=[];let pos=start,whole=true;
    while(pos<brief.length) {
      const next=brief.indexOf('\n\n',pos+2);
      const text=next<0?brief.slice(pos+2):brief.slice(pos+2,next);
      const block=parseSuffixBlock(text,context);
      if(!block) { whole=false;break; }
      blocks.push({...block,text:brief.slice(pos,next<0?brief.length:next)});
      pos=next<0?brief.length:next;
    }
    if(!whole||!blocks.length) continue;
    // The earliest contiguous block sequence is the tail candidate: if it is out of builder
    // order, strip nothing rather than a later block inside it.
    const order={note:0,allow:1,output:2};
    if(blocks.some((block,i)=>i&&order[block.kind]<=order[blocks[i-1].kind])) return null;
    const suffix=brief.slice(start);
    if(bytes(suffix)>submissionLimits.brief) return null;
    const parsed={stripped:brief.slice(0,start),suffix};
    for(const {kind,...block} of blocks) parsed[kind]=block;
    return parsed;
  }
  return null;
}
// The requester's brief without the exact suffix the bridge appends at its end; prose before it is untouched.
// context ({scope, outputs}) is the resubmitted scope_paths and output_paths, as bridgeSuffixContext reads them.
export const withoutBridgeSuffix=(brief,context)=>typeof brief==='string'?parseBridgeSuffix(brief,context)?.stripped??brief:brief;
// What a read-back compares an allow-list or output_paths block against: the resubmitted lists, written as
// the builders write them (a scope path loses one leading './' and one trailing '/', as paths() does).
export const bridgeSuffixContext=(rendered={})=>({
  scope:Array.isArray(rendered.scope_paths)&&rendered.scope_paths.every(p=>typeof p==='string')?rendered.scope_paths.map(p=>p.replace(/^\.\//,'').replace(/\/$/,'')):undefined,
  outputs:Array.isArray(rendered.output_paths)&&rendered.output_paths.every(p=>typeof p==='string')?[...rendered.output_paths]:undefined});
// Admission keeps a brief that would strip to empty and scans it as written, never admitting it
// empty; both admission sites that strip a suffix share this guard.
const briefWithoutBridgeSuffix=(brief,context)=>{
  const stripped=withoutBridgeSuffix(brief,context);
  return stripped!==brief&&!stripped.trim()?brief:stripped;
};
const vagueExclusion=/\[excluded (?:file|path)\]|\b(?:omitted|excluded) by policy\b/i;
function withAllowList(result,warn) {
  if(vagueExclusion.test(result.brief)) warn('the brief mentions an excluded file without naming it; the worker\'s reviewer then refuses in-scope reads that look like it. Name the path, or drop the sentence: the bridge scope note names dropped sensitive files');
  const scope=result.scope_paths||[];
  // The whole repository ('.', the ACP scope) needs no list.
  if(!scope.length||scope.includes('.')) return result;
  const blocks=result.brief.split('\n\n');
  if(blocks.includes(allowListBlock(scope))||blocks.includes(`Read allow-list:\n${scope.join('\n')}`)) return result;
  // A previous admission may have emitted the exact prefix that fit its brief.
  for(const block of blocks) {
    if(!block.startsWith(`${allowListHeading}\n`)) continue;
    const count=block.split('\n').length-2;
    if(count>0&&count<scope.length&&block===allowListBlock(scope.slice(0,count),scope.length-count)) return result;
  }
  const head=`\n\n${allowListHeading}\n`;
  const room=Math.min(submissionLimits.brief-bytes(result.brief),submissionLimits.instructions-(bytes(result.brief)+bytes(result.expected_output)+bytes(result.execution_scope||'')+bytes(typeof result.scope_text==='string'?result.scope_text:'')+bytes(scope.join('\n'))))-bytes(head)-80;
  const listed=[];let used=0;
  for(const p of scope) { if(used+bytes(p)+1>room) break; listed.push(p);used+=bytes(p)+1; }
  if(!listed.length) { warn('the brief has no room for the scope_paths allow-list; the worker\'s reviewer may refuse in-scope reads'); return result; }
  const more=scope.length-listed.length;
  const expanded={...result,brief:`${result.brief}\n\n${allowListBlock(listed,more)}`};
  const n=bytes(expanded.brief);
  if(n>submissionLimits.brief) throw Object.assign(new Error(`brief: ${n} UTF-8 bytes exceeds ${submissionLimits.brief}; cut at least ${n-submissionLimits.brief} bytes`),{expandedPayload:expanded});
  return expanded;
}
// The brief names the files the job may create; the worker's reviewer judges a write by the brief's prose. Idempotent.
function withOutputPaths(result) {
  const list=result.output_paths||[];
  if(!list.length) return result;
  const block=outputBlock(list);
  if(result.brief.split('\n\n').includes(block)) return result;
  const brief=`${result.brief}\n\n${block}`;
  const expanded={...result,brief},n=bytes(brief);
  if(n>submissionLimits.brief) throw Object.assign(new Error(`brief: ${n} UTF-8 bytes exceeds ${submissionLimits.brief}; cut at least ${n-submissionLimits.brief} bytes`),{expandedPayload:expanded});
  return expanded;
}
// The same path rules protect submission, input delivery and the check sandbox.
// A one-path refusal carries the path separately from the display text.
const sensitivePathError=(message,file)=>Object.assign(new Error(message),{sensitive_path:file});
// A directory name alone (signing, token, secrets, ...) withholds nothing below it: only a known
// secret location (.ssh, .env*, a key file used as an ancestor, ...) refuses as a directory, and
// each file below is judged on its own name, the content scan and the owner's sensitive_paths.
function hardSensitiveRepoPath(file,{directory=false}={}) {
  const normalized=file.replace(/\/+$/,'');
  const matches=candidate=>directory?secretLocation.test(candidate):withheldName(candidate);
  return matches(normalized)||(hasRouterSyntax(normalized)&&matches(normalized.replace(/\[[^\]/]*\]\]?|\([^)/]*\)/g,'')));
}
const ownerSensitiveRepoPath=(file,policyPaths)=>policyPaths.some(x=>file===x||file.startsWith(`${x}/`));
export function isSensitiveRepoPath(file,policyPaths=[],options={}) {
  return hardSensitiveRepoPath(file,options)||ownerSensitiveRepoPath(file,policyPaths);
}
export function matchesCredentialPathTerm(file,terms=[]) {
  const name=file.normalize('NFC').toLowerCase();
  return terms.some(term=>name.includes(term.normalize('NFC').toLowerCase()));
}
export function withheldRepoPath(file,policyPaths=[],{directory=false}={}) {
  if(isSensitiveRepoPath(file,policyPaths,{directory})) return true;
  if(directory) return false;
  const parts=file.split('/');
  return parts.slice(1).some((_,i)=>hardSensitiveRepoPath(parts.slice(0,i+1).join('/'),{directory:true}));
}
// The owner's sensitive_paths, or an error message when the policy file cannot be read (execution callers must fail closed).
export function sensitivePolicyPaths() {
  try { const policy=loadPolicy();return {paths:policy.sensitive_paths,sourceExemptions:policy.sandbox_source_exemptions,error:null}; } catch(error) { return {paths:[],sourceExemptions:[],error:error.message}; }
}
const namedCheckError=(message,index)=>Object.assign(new Error(`invalid_named_check: ${message}`),{code:'invalid_named_check',...(index===undefined?{}:{check_index:index})});
export function submissionNamedCheckPaths(assignment, { review=false, policyPaths=[] }={}) {
  if (assignment.checks===undefined) return [];
  if (review || assignment.execution_scope!=='implementation') throw namedCheckError('checks require an implementation assignment');
  if (!Array.isArray(assignment.checks) || assignment.checks.length>8) throw namedCheckError('use an array of at most eight node <path> commands');
  return Array.from(assignment.checks,(command,index)=>{
    const file=namedCheckPath(command), entry=index+1;
    if (!file) throw namedCheckError(`entry ${entry}: use exactly node <repo-relative .js, .mjs or .cjs path>`,entry);
    if (isSensitiveRepoPath(file,policyPaths)) throw namedCheckError(`entry ${entry}: choose a non-sensitive test path`,entry);
    return file;
  });
}
export function validateNamedCheckTargets(namedPaths, scan, outputSet) {
  const regularFiles=new Set(scan.regularFiles??scan.files.filter(file=>!scan.symlinks?.includes(file)));
  for (const [index,file] of namedPaths.entries()) {
    if (!regularFiles.has(file) && !outputSet.has(file))
      throw namedCheckError(`entry ${index+1}: pin a revision with the regular test file, or declare a new file in output_paths`,index+1);
  }
}
// Only the private continuing owner route selects this mode. Inert prose
// cannot grow a repository allow-list; actual declarations still use all normal
// repository/path policy, input-patch checks, worker authority and exclusions.
// Prefer a literal list entry, then verbatim text, then an enclosing list directory. A directory
// merely covering a path is not evidence that the requester named the file there.
export function sensitivePathField(assignment,path) {
  if(typeof path!=='string'||!path) return null;
  const lists=['scope_paths','output_paths','read_paths','read_list'];
  const entries=field=>Array.isArray(assignment?.[field])?assignment[field]:[];
  for(const field of lists) if(entries(field).includes(path)) return field;
  for(const field of ['brief','expected_output','objective','stop_rule','scope_text']) if(typeof assignment?.[field]==='string'&&assignment[field].includes(path)) return field;
  for(const field of lists) if(entries(field).some(entry=>typeof entry==='string'&&path.startsWith(entry.replace(/\/+$/,'')+'/'))) return field;
  if(JSON.stringify(assignment?.inputs??[]).includes(path)) return 'inputs';
  return null;
}
// Every way to send a job ends here (a job that waits for another one is checked by held-followups too, before it is kept).
// Refuses a job whose task the worker could not read. Returns the warnings about other hidden text, which names no value.
export function admitReadableTask(assignment,job=renderAssignment(assignment)) {
  const source=unrenderAssignment(assignment);
  const {gone,hidden}=hiddenFromWorker({objective:source.objective,brief:withoutBridgeSuffix(source.brief,bridgeSuffixContext(source))},job);
  if(gone) throw new Error(taskHiddenMessage({...gone,field:secretDiagnosticField(gone.field)}));
  return hidden.length?[hiddenWarning(hidden.map(item=>({...item,field:secretDiagnosticField(item.field)})))]:[];
}
export function validateSubmission(assignment,options={}) {
  try {
    const job=validateSubmissionChecked(assignment,options);
    const hidden=admitReadableTask(assignment,job);
    options.warnings?.push(...hidden);
    return job;
  }
  catch(error) {
    if(typeof error?.sensitive_path==='string'&&error.sensitive_field===undefined) error.sensitive_field=sensitivePathField(assignment,error.sensitive_path);
    throw error;
  }
}
function validateSubmissionChecked(assignment,options) {
  if(options.privateOwnerProse===true) {
    assertPortableRequesterMetadata(assignment);
    const rendered=renderAssignment(assignment);
    const snapshot=decodeRequesterLocalContext(rendered.brief);
    // Local context needs a literal brief. Refuse a structured job here, before its rendered brief is sliced and rendered again.
    if(snapshot&&rendered.objective!==undefined) withRequesterLocalContext(unrenderAssignment(assignment),snapshot);
    const base=snapshot?{...rendered,brief:rendered.brief.slice(0,rendered.brief.indexOf(requesterLocalContextMarker))}:rendered;
    const normalized=validateSubmissionBase(base,options,true,snapshot);
    return snapshot?withRequesterLocalContext(normalized,snapshot):normalized;
  }
  return validateSubmissionBase(assignment,options,false);
}
// The files of a pinned input and its change, from the bridge's own copy of the repository.
function scanRepository(input,worker) {
  let mirror;
  try { mirror=prepareGithubRepo(input,{worker}); } catch(error) { if(error.code==='DOT_BRIDGE_INVALID_INPUT'||error.repositoryDownload||safeGithubFailure(error.github_failure)) throw error;throw infrastructureError(error.message); }
  const revision=input.head_sha||input.base_sha;
  const tree=git(mirror,['ls-tree','-r','-z',revision]).split('\0').filter(Boolean).map(entry=>{const tab=entry.indexOf('\t');if(tab<0) throw infrastructureError('submission scope scanner failed');return {mode:entry.slice(0,6),path:entry.slice(tab+1)};});
  const files=tree.map(entry=>entry.path),symlinks=tree.filter(entry=>entry.mode==='120000').map(entry=>entry.path);
  const diff=input.head_sha?git(mirror,['diff','--no-ext-diff','--no-textconv','--binary',input.base_sha,input.head_sha]):'';
  const diffFiles=input.head_sha?git(mirror,['diff','--no-ext-diff','--name-only','-z',input.base_sha,input.head_sha]).split('\0').filter(Boolean):[];
  const regularFiles=tree.filter(entry=>entry.mode==='100644'||entry.mode==='100755').map(entry=>entry.path);
  return {files,diff,diffFiles,symlinks,regularFiles,read:file=>git(mirror,['cat-file','blob',`${revision}:${file}`])};
}
// A job with very many left-out files is stored with the exact list of the files it got (paged_read_scope), without the others. What it
// did not get is read from its own commit again: every ordinary file inside the paths it asked for that is not on that list. When its own
// files do not all lie inside those paths, the paths were misread, and then every file that it did not get stays out.
function leftOutOfPagedJob({input,files,asked,secretPathDigests},scan) {
  const scope=paths(asked,'scope_paths'),knownScope=files.every(file=>within(file,scope));
  const inside=knownScope?scope:['.'], proven=new Set(knownScope?secretPathDigests:[]);
  const seen=scan(input),got=new Set(files),secret=new Set(diffSecretLocations(seen.diff,seen.diffFiles).map(hit=>hit.path));
  return seen.regularFiles.filter(file=>within(file,inside)&&!got.has(file)).map(file=>({path:file,
    reason:secret.has(file)||proven.size&&proven.has(secretPathDigest(file))?secretInChange:'kept out of the corrected job'}));
}
function validateSubmissionBase(assignment,{sensitiveScopeOverride=null,scanInput,warnings=null,excludeSensitive=false,filteredHostRead=false,review=false,worker,inheritedExclusions=[],pagedCorrected=null,allowPagedReadScope=false,pagedReadPrior=null,admittedNonRepoNames=[],onPolicy}={},inertOwnerProse=false,requesterSnapshot=null) {
  const warn=message=>{if(warnings&&!warnings.includes(message)) warnings.push(message);};
  if(assignment&&Object.hasOwn(assignment,'filtered_host_read')) throw new Error('only the bridge can authorize a filtered host check');
  if(assignment&&Object.hasOwn(assignment,'paged_read_scope')) throw new Error('only the bridge can record a paged read scope');
  let p;
  try { p=loadPolicy(); } catch(error) { throw infrastructureError(error.message); }
  onPolicy?.({version:p.version,digest:p.digest});
  let rendered=renderAssignment(assignment);
  // Every read-back path (correct, resubmit, CLI and MCP reuse of a stored brief) passes through admission
  // here, so strip the bridge's own appended suffix before scanning; admission re-appends a fresh suffix below
  // when files are still dropped. Requester prose before that exact suffix is scanned exactly as before.
  const suffixContext=bridgeSuffixContext(rendered),strippedBrief=briefWithoutBridgeSuffix(rendered.brief,suffixContext);
  if(strippedBrief!==rendered.brief) rendered={...rendered,brief:strippedBrief};
  const denyTerms=rendered.deny_path_terms===undefined?[]:rendered.deny_path_terms;
  if(Object.hasOwn(rendered,'deny_path_terms')&&(rendered.execution_scope!=='implementation'||
    !Array.isArray(denyTerms)||denyTerms.length>128||denyTerms.some(term=>typeof term!=='string'||!term.trim()||term.length>128||/[\x00-\x1f\x7f]/.test(term)))) {
    throw new Error('invalid deny_path_terms: expected credential path terms for an implementation assignment');
  }
  if(requesterSnapshot) assertRequesterLocalContextPath(requesterSnapshot.manifest.display_name,{
    excludedPaths:p.sensitive_paths,credentialPathTerms:denyTerms,
  });
  const briefBytes=cap(rendered.brief,submissionLimits.brief,'brief');
  if(briefBytes>longBriefBytes) warn(`the brief has ${briefBytes} bytes. No worker has confirmed that a text much longer than ${longBriefBytes} bytes reaches it whole. Dalan tells the worker the size; ask it to quote the last sentence before it starts.`);
  const outputBytes=cap(rendered.expected_output,submissionLimits.instructions,'expected output');
  if(rendered.scope_text!==undefined&&typeof rendered.scope_text!=='string') throw new Error('invalid scope_text');
  const scopeText=typeof rendered.scope_text==='string'?rendered.scope_text:'';
  checkInstructionSize(pagedReadPrior?{...rendered,scope_paths:[]}:rendered);
  if([authority,grantedAuthority].some(pattern=>pattern.test([rendered.brief,rendered.expected_output,scopeText].join('\n')))) throw new Error('live-slot or expanded-authority claim in instructions');
  // A caller-provided diff header is not proof that its text came from the pinned source.
  if(hasSecretContent(rendered)) throw secretTextRefusal(rendered);
  for(const candidate of rendered.inputs??[]) {
    if(!candidate?.github_repo) continue;
    for(const field of ['base_sha','head_sha','source_sha']) {
      const value=candidate[field];
      if(typeof value==='string'&&/^[a-f0-9]{7,12}$/i.test(value))
        throw new Error(`invalid ${field}: use the full 40-character SHA`);
    }
  }
  const input=rendered.execution_scope==='implementation'||rendered.inputs?.some(i=>i.github_repo!==undefined)?assignmentInput(rendered):null;
  const mismatch=(reads,scope)=>[...reads.filter(p=>!scope.includes(p)),...scope.filter(p=>!reads.includes(p))].join(', ')||'lists differ in length';
  const defaultsToRepository=!!input&&!pagedReadPrior&&inheritedExclusions.length===0&&sensitiveScopeOverride===null&&omittedPinnedReadScope(rendered);
  const scope=defaultsToRepository?['.']:rendered.scope_paths===undefined||rendered.scope_paths?.length===0?[]:[...paths(rendered.scope_paths,'scope_paths')];
  // A job that only reads never stops at a secret file inside a directory or a pull request: the worker gets the rest, and the
  // sender is told which files were left out and why. A secret file that the scope names itself still refuses.
  const readsOnly=rendered.execution_scope==='read-only'||(review&&rendered.execution_scope!=='implementation');
  const narrowSensitive=excludeSensitive||readsOnly;
  if(input&&!scope.length) throw new Error('unknown repository scope; scope_paths required');
  if(rendered.read_paths!==undefined) {
    const reads=paths(rendered.read_paths,'read_paths');
    if(reads.length!==scope.length||reads.some(p=>!scope.includes(p))) throw new Error(`contradictory read_paths and scope_paths: ${mismatch(reads,scope)}`);
  }
  if(rendered.read_list!==undefined) {
    const reads=paths(rendered.read_list,'read_list');
    if(reads.length!==scope.length||reads.some(p=>!scope.includes(p))) throw new Error(`contradictory read_list and scope_paths: ${mismatch(reads,scope)}`);
  }
  const exception=sensitiveScopeOverride===null?null:p.exceptions.find(e=>e.id===sensitiveScopeOverride&&e.github_repo===input?.github_repo);
  if(sensitiveScopeOverride!==null&&!exception) throw new Error('unknown sensitive scope override');
  const policyEntry=file=>p.sensitive_paths.find(x=>file===x||file.startsWith(`${x}/`));
  const sensitiveReason=file=>hardSensitiveRepoPath(file)?'hard sensitive path (credential, key or signing material)':'listed in the submission policy sensitive_paths';
  const sensitiveRefusal=file=>sensitivePathError(`sensitive scope path: ${file}; owner sensitive_paths entry ${policyEntry(file)}; leave it out of scope_paths`,file);
  if(pagedCorrected) inheritedExclusions=leftOutOfPagedJob(pagedCorrected,scanInput??(wanted=>scanRepository(wanted,worker)));
  // A file that was left out for a secret in its change is judged by what it holds now, below. All others stay out by their name.
  const onceSecret=inheritedExclusions.filter(leftOutForSecret).map(entry=>entry.path);
  inheritedExclusions=inheritedExclusions.filter(entry=>!leftOutForSecret(entry));
  const priorOmittedPaths=new Set(inheritedExclusions.map(entry=>entry.path));
  const priorExcluded=new Set([...priorOmittedPaths].map(outputPathKeys[3]));
  // The tree at the pinned revision is read once, and only when a configured name term hits a path that might be tracked.
  let loadedScan,trackedAtBase;
  const loadScan=()=>{
    loadedScan??=(scanInput??(wanted=>scanRepository(wanted,worker)))(input);
    return loadedScan;
  };
  // Name terms never withhold a file tracked at the pinned revision, nor a directory that holds one (v3 sensitive-path rule).
  const isTrackedAtBase=file=>{
    if(!input) return false;
    if(!trackedAtBase) {
      const files=new Set(loadScan().files),dirs=new Set();
      for(const f of files) for(let i=f.indexOf('/');i>=0;i=f.indexOf('/',i+1)) dirs.add(f.slice(0,i));
      trackedAtBase=p=>files.has(p)||dirs.has(p.replace(/\/+$/,''));
    }
    return trackedAtBase(file);
  };
  function inspectPath(file,{directory=false}={}) {
    // A router group cannot hide a sensitive name: `(x).env` is also checked as `.env`.
    if(hardSensitiveRepoPath(file,{directory})) throw sensitivePathError(`hard sensitive path exclusion: ${file}`,file);
    inspectChosen(file);
  }
  // What someone chose to protect: configured name terms, files that an earlier round left out, the owner's sensitive_paths.
  function inspectChosen(file,{earlierRounds=true}={}) {
    if(matchesCredentialPathTerm(file,denyTerms)&&!isTrackedAtBase(file)) throw sensitivePathError(`sensitive scope path: ${file}; configured credential path term`,file);
    const parts=outputPathKeys[3](file).split('/');
    if(earlierRounds&&priorExcluded.size&&parts.some((_,i)=>priorExcluded.has(parts.slice(0,i+1).join('/'))))
      throw sensitivePathError(`sensitive scope path: ${file}; the prior assignment excluded this path`,file);
    if(policyEntry(file)&&(!exception||file!==exception.path)) throw sensitiveRefusal(file);
  }
  const warnOutside=(file,inRepository)=>warn(`the brief names ${file}, a path on a computer and not in the repository. Dalan gives the worker no such file; ${namingChangesNothing}${inRepository?` For the file in the repository, write ${inRepository}.`:''}`);
  const warnKeptAway=file=>environmentObject.test(file)?undefined:hostPath.test(file)||file.startsWith('/')?warnOutside(file):warn(`the brief names ${file}. Dalan keeps files with this name away from the worker; ${namingChangesNothing}`);
  // A name in the text gives no access: the fields decide (scope_paths, output_paths, read lists, the files of a pull request).
  // So a secret file that the text only names is a warning to the sender. It never enters a scope. A bare word such as id_rsa
  // that the repository lacks gives no warning. What someone chose to protect still refuses, and so does a secret name behind "..".
  // Returns true for a secret name: the caller must then leave the name alone.
  const inspectMention=(file,{directory=false,quiet=false}={})=>{
    if(!hardSensitiveRepoPath(file,{directory})||file.split('/').includes('..')) { inspectPath(file,{directory});return false; }
    // An earlier round leaves out every secret file by itself, so that alone is nobody's choice.
    inspectChosen(file,{earlierRounds:false});
    if(!quiet) warnKeptAway(file);
    return true;
  };
  // A name that fits several files refuses when one of them is protected by choice. The refusal is about the name in the text: only that can be changed.
  const inspectMatches=(name,matches,{quiet=false}={})=>{
    for(const match of matches) try { inspectMention(match,{quiet}); } catch(error) {
      if(!error.sensitive_path) throw error;
      throw sensitivePathError(`${error.message.split(': ')[0]}: ${name} (this name also fits ${match}; write the full path of the file you mean${matches.includes(name)?`, or ./${name} for the one in the repository root`:''})`,name);
    }
  };
  // The scan confirms whether an ambiguous repository path is a file or a directory.
  for(const file of scope) inspectPath(file,{directory:!!input});
  // output_paths: shape here, the pinned tree below. Review mode is read-only, so it takes no output file.
  const outputs=rendered.output_paths===undefined?[]:validateOutputPaths(rendered.output_paths);
  if(outputs.length) {
    if(review) throw new Error('output_paths are not allowed with --review: review mode is read-only. Remove output_paths from the assignment, or submit without --review');
    if(!input) throw new Error('output_paths require pinned repository input (inputs: [{github_repo, base_sha}])');
    if(input.input_patch) throw new Error('output_paths cannot be combined with input_patch: the patch is applied to the workspace and would count as a change outside output_paths. Submit the input patch as a separate job, or push it and pin head_sha');
    for(const file of outputs) {
      try { inspectPath(file); }
      catch(error) { throw new Error(`output_paths: ${error.message}. Choose an output path outside the protected locations`); }
    }
  }
  const outputSet=new Set(outputs);
  const canPage=allowPagedReadScope&&narrowSensitive&&sensitiveScopeOverride===null&&rendered.execution_scope==='read-only'&&
    !outputs.length&&input&&input.input_patch===undefined;
  if(pagedReadPrior) {
    const prior=assignmentInput(pagedReadPrior),priorFiles=new Set(pagedReadPrior.scope_paths);
    if(!canPage||input.github_repo!==prior.github_repo||input.base_sha!==prior.base_sha||
      (input.head_sha??input.base_sha)!==(prior.head_sha??prior.base_sha)||scope.some(file=>!priorFiles.has(file))) {
      throw new Error('a correction must keep the pinned revision and stay within the prior paged read scope');
    }
  }
  const paged=(files)=>{
    const note='Use list_files to see the approved files. Use read_file to read them at the pinned revision.';
    const brief=rendered.brief.includes(note)?rendered.brief:`${rendered.brief}\n\n${note}`;
    cap(brief,submissionLimits.brief,'brief');
    const result={...rendered,brief,scope_paths:files,paged_read_scope:true,
      ...(rendered.read_list!==undefined?{read_list:files}:{}),...(rendered.read_paths!==undefined?{read_paths:files}:{})};
    checkInstructionSize({...result,scope_paths:[]});
    // Keep a bounded proof for omissions that can be reconsidered at a later pin. Keep it in admission evidence,
    // outside the worker's exact file list, and leave every omission with a second reason protected.
    if(onPolicy) {
      const secret=dropped.filter(leftOutForSecret).slice(0,100);
      if(secret.length) {
        const permanent=dropped.filter(entry=>!leftOutForSecret(entry)).map(({path})=>outputPathKeys[3](path));
        const secretPathDigests=secret.filter(({path:file})=>{
          const key=outputPathKeys[3](file);
          return permanent.every(path=>!within(key,[path])&&!within(path,[key]));
        }).map(({path})=>secretPathDigest(path));
        if(secretPathDigests.length) onPolicy({version:p.version,digest:p.digest,paged_secret_path_digests:secretPathDigests});
      }
    }
    return result;
  };
  const namedPaths=submissionNamedCheckPaths(rendered,{review,policyPaths:p.sensitive_paths});
  // Unified-diff /dev/null markers are sentinels, not filesystem requests. An exact exclusion diagnostic grants no
  // read permission. Keep scanning its content for secrets above and checking scope/diff paths below; remove only
  // a well-formed, actually sensitive name from instruction references.
  // Only a standalone quoted path is a display note. It cannot grant access.
  const scopedBrief=inertOwnerProse?'':rendered.brief.replace(/^[ \t]*note:[ \t]+(["'`])((?:~\/|\$(?:HOME|\{HOME\})[/\\]|\/|\.\.\/)[^"'`\r\n]+)\1[ \t]*$/gm,(_line,_quote,file)=>{
    inspectMention(file.replaceAll('\\','/'));
    return 'note: [external path, not an input]';
  });
  const instructionBrief=scopedBrief.replace(/^(?:---|\+\+\+) \/dev\/null$/gm,'').replace(/^omitted: (.+) \(sensitive\)$/gm,(line,file)=>{
    try { paths([file],'omitted path'); } catch { return line; }
    try { inspectPath(file); return line; }
    catch(error) { if(/^(?:hard sensitive path exclusion|sensitive scope path): /.test(error.message)) return '';throw error; }
  });
  // input_patch is a diff, linted as one below (numstat paths, sensitive names, secrets), not instruction prose.
  // A name in code is a reference, not a read. The worker reads only scope files, and every scope and diff file gets inspectPath.
  // A code token refuses only when it is a policy-listed path or, in a patch, host secret material (for example, ~/.ssh/id_rsa).
  const inspectCode=(file,raw=file,{patch=false}={})=>{
    if(hostPath.test(raw)&&hardPath(file)) { if(patch) throw sensitivePathError(`hard sensitive path exclusion: ${raw}`,raw);inspectMention(raw); }
    if(policyEntry(file)&&(!exception||file!==exception.path)) throw sensitiveRefusal(file);
  };
  const prose=codeInDiffFences(instructionBrief,inspectCode);
  const otherText=[rendered.expected_output,scopeText,...(inertOwnerProse?[]:[rendered.objective||'',rendered.stop_rule||'']),JSON.stringify((rendered.inputs||[]).map(({input_patch,...rest})=>rest))];
  // Marker affects one brief mention, never actual read/write lists, patch paths, or grants.
  const contextOnly=prose.replace(/(?<![A-Za-z0-9_.\/@:-])external:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)(?![A-Za-z0-9_.\/@:\\-])/gu,(match,label)=>{
    const file=label.replace(/\.+$/u,'');
    if(!file||file.split('/').some(part=>part==='.'||part==='..')) return match;
    inspectMention(file); // Sensitive names are still checked; no host spelling is recognized here.
    return 'external reference';
  });
  const text=[prose,...otherText].join('\n\n');
  const mentionText=[contextOnly,...otherText].join('\n\n');
  const nonRepositoryNames=new Set([...admittedNonRepoNames,...(requesterSnapshot?[requesterSnapshot.manifest.display_name]:[])]
    .filter(name=>typeof name==='string'&&/^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/u.test(name)&&
      !name.split('/').some(segment=>segment==='.'||segment==='..')));
  warnOutputDirectoryMentions(outputs,mentionText,warn);
  const declaredReads=[];
  if(input) {
    for(const list of text.matchAll(/(?:read[- ](?:allow[- ]?list|list|paths)|allowed (?:files|paths))[ \t]*:[ \t]*(?:\n)?([^\n]*(?:\n(?!\n)[^\n]+)*)/gi)) {
      const reads=list[1].split(/[\n,]/).map(line=>line.trim().replace(/^[-*] +/,'').replace(/^[`'"]|[`'"]$/g,'')).filter(Boolean);
      for(const file of paths(reads,'brief read-list')) {
        inspectPath(file,{directory:true});
        declaredReads.push(file);
        if(!within(file,scope)) throw new Error(`contradictory brief read-list and scope_paths: ${file} is read-listed but outside scope_paths`);
      }
    }
    // A list under one of Dalan's own headings reads like a grant to the worker, so no secret file may stand in it.
    for(const heading of [allowListHeading,outputPathsHeading]) for(const list of text.replaceAll('\r\n','\n').split(`${heading}\n`).slice(1))
      for(const file of list.split(/\n\s*\n/,1)[0].split('\n').map(line=>line.trim().replace(/^[-*+]\s+/,'').replace(/^`(.*)`$/,'$1'))) if(hardSensitiveRepoPath(file)) inspectPath(file);
  }
  const repositoryImplementation=rendered.execution_scope==='implementation'&&scope.includes('.');
  // Every implementation directory keeps its write grant while withholding sensitive files.
  // This must not depend on an opt-in: the worker receives no access to hard or soft secret paths.
  const withholdImplementation=rendered.execution_scope==='implementation';
  const filtered=inertOwnerProse&&filteredHostRead===true&&excludeSensitive===true&&rendered.execution_scope==='read-only'&&
    !review&&input&&scope.length===1&&scope[0]==='.'&&rendered.scope_paths?.length===1&&
    input.input_patch===undefined&&(!input.head_sha||input.head_sha===input.base_sha)&&
    !rendered.output_paths?.length&&rendered.checks===undefined&&sensitiveScopeOverride===null;
  const physicalWithholding=withholdImplementation||filtered;
  const dropped=input?[...inheritedExclusions]:[];let narrowedScope=null,pagedFiles=null,namedInBrief=()=>false;
  const firstPass=mentionedPaths(mentionText,scope,nonRepositoryNames);
  for(const file of firstPass) {
    const bare=bareToken(file)&&!firstPass.explicit.has(file);
    if(bare&&bareWord(file)&&!hardPath(file)) continue;
    // Repository work resolves every mention against the tree below; without a repository, mentions are only inspected.
    if(!input) inspectMention(file);
  }
  if(input) {
    const scan=loadScan();
    if(!scan||!Array.isArray(scan.files)||!Array.isArray(scan.diffFiles)||typeof scan.diff!=='string') throw infrastructureError('submission scope scanner failed');
    // A free-form read-only or review assignment may grow its scope by the files its own brief names and its PR changes: the
    // submitter asked for them, each still passes inspectPath, and the workspace enforces the result. Implementation work,
    // structured briefs and explicit read lists keep the scope exactly as declared.
    const growable=!pagedReadPrior&&(rendered.execution_scope==='read-only'||review)&&rendered.objective===undefined&&rendered.read_paths===undefined&&rendered.read_list===undefined&&!scope.includes('.');
    const added=[],outsideScope=new Set();
    // The text writes a name that is no repository path: a parent step (a/../b) or a segment such as $(id). It gives nothing, so it
    // only warns. When the parent steps lead to a file that is protected, that file's refusal stands.
    const warnNoPath=file=>{
      const target=path.posix.normalize(file).replace(/^\/+/,'');
      if(target!=='.'&&!target.startsWith('..')) inspectPath(target,{directory:isTreeDir(target)});
      warn(`the brief names ${file}, which is not a path in the repository. ${namingGivesNoAccess}${treeFiles.has(target)?` For the file in the repository, write ${target}.`:''}`);
    };
    // Review mode cannot write (apply_patch refuses review submissions), so growing a review assignment's scope adds read access only.
    const maxGrowth=200;
    const want=file=>{ if(within(file,scope)) return; if(growable) { if(added.length>=maxGrowth) throw new Error(`scope growth limit: the brief names more than ${maxGrowth} files outside scope_paths; list them in scope_paths`); scope.push(file);added.push(file); } else outsideScope.add(file); };
    const treeFiles=new Set(scan.files),treeDirs=new Set();
    validateNamedCheckTargets(namedPaths,scan,outputSet);
    const treePass=mentionedPaths(mentionText,[...scope,...scan.files],nonRepositoryNames);
    // Index only the suffixes the brief mentions. Keep tree order for ambiguity
    // diagnostics and recheck matches against the scope as that scope grows.
    const mentions=new Set(treePass),suffixMatches=new Map();
    const names=new Set(treePass.map(name=>name.replace(/[./]+$/,''))); // a name at the end of a sentence keeps its full stop
    namedInBrief=file=>file.split('/').some((_,i,parts)=>names.has(parts.slice(i).join('/')));
    const indexMatch=(suffix,file)=>{
      if(!mentions.has(suffix))return;
      if(!suffixMatches.has(suffix))suffixMatches.set(suffix,[]);
      suffixMatches.get(suffix).push(file);
    };
    for(const file of scan.files) {
      indexMatch(file,file);
      for(let i=file.indexOf('/');i>=0;i=file.indexOf('/',i+1)) {
        treeDirs.add(file.slice(0,i));
        indexMatch(file.slice(i+1),file);
      }
    }
    const isTreeDir=file=>treeDirs.has(file.replace(/\/+$/,''));
    for(const file of [...scope,...declaredReads]) inspectPath(file,{directory:isTreeDir(file)});
    for(const file of treePass) {
      if(file===input.github_repo||outputSet.has(file)) continue;
      if(treePass.external.has(file)) {
        if(!inspectMention(file.replaceAll('\\','/'))) warn(`the brief mentions external path ${file}; this does not grant repository or host-file access`);
        continue;
      }
      if(file.startsWith('$HOME/')&&inspectMention(file)) continue;
      const bare=bareToken(file)&&!treePass.explicit.has(file);
      // Actual tree names keep their existing interpretation and scope rules, even on a label collision.
      if(nonRepositoryNames.has(file)&&!treeFiles.has(file)&&!isTreeDir(file)&&!suffixMatches.get(file)?.length) {
        inspectMention(file);
        continue;
      }
      if(bare&&bareWord(file)&&!hardPath(file)) { if(!within(file,scope)) warn(`bare word "${file}" matches a repository path outside scope_paths; it is not treated as a path reference`); continue; }
      // In scope, or a directory that holds scope entries (`gateway` for gateway/x.py): context, not a new read.
      if(within(file,scope)) { inspectMention(file,{directory:isTreeDir(file)});continue; }
      if(scope.some(s=>s.startsWith(`${file}/`))) continue;
      // A bare filename (README.md) names a file only when it resolves to exactly one tree path.
      if(bare) {
        const matches=suffixMatches.get(file)??[];
        if(withheldName(file)&&inspectMention(file)) { inspectMatches(file,matches,{quiet:true});continue; }
        if(matches.some(f=>within(f,scope))) continue;
        if(matches.length===1) { if(!inspectMention(matches[0],{directory:isTreeDir(matches[0])})) want(matches[0]);continue; }
        // A file name the tree lacks is inspected too. An identifier (input.privateKey) is not file-shaped and passes.
        if(fileShaped(file)) inspectPath(file);
        inspectMatches(file,matches);
        // The job already declares a new file of this name.
        if(outputs.some(output=>output.endsWith(`/${file}`))) continue;
        warn(matches.length?`ambiguous bare filename "${file}": it matches ${matches.length} repository paths outside scope_paths (${matches.slice(0,5).join(', ')}${matches.length>5?', ...':''}). ${namingGivesNoAccess} If the job needs one of them, add its full path to scope_paths.`:`unknown bare filename "${file}": it is not in the repository tree. ${namingGivesNoAccess}${review?'':' If the job must create it, add its full path to output_paths.'}`);
        continue;
      }
      if(!hostPath.test(file)) {
        if(treeFiles.has(file)) { if(!inspectMention(file)) want(file);continue; }
        if(isTreeDir(file)) { if(!inspectMention(file,{directory:true})) warn(`the brief mentions directory ${file}, outside scope_paths; the worker cannot read it`);continue; }
      }
      // Not in the tree: an identifier, route or URL path (input.privateKey, secrets.API_TOKEN, /v1) names no file the worker could
      // read. A file-shaped secret name (.env, secrets.yaml), a host path and an absolute spelling of a repository path
      // (/README.md never inherits scope) warn, and so does parent traversal.
      // A router group cannot hide a sensitive name: web/(x).env is checked as web/.env.
      if(fileShaped(file)&&hardSensitiveRepoPath(file)) { inspectMention(file);continue; }
      const rest=file.replace(/^\/+/,''),unrouted=file.replace(/\[[^\]/]*\]\]?|\([^)/]*\)/g,'');
      // A relative path the tree lacks is usually abbreviated (bin/x.ts for packages/p/bin/x.ts) or not a path (a branch name):
      // it resolves like a bare filename, by suffix, and otherwise warns, as do invalid syntax, traversal and router segments the
      // tree lacks (x/$(id)/y.ts). Leading-slash routes (/v1, /me) pass; a file extension makes it a host file (/y.ts), which warns.
      // A bare host directory in prose ("use ~/.tmp, not /tmp") names no file: it warns.
      if(/^(?:\/(?:tmp|home|var|etc|usr|opt)|~|~\/\.?\w[\w-]*|\$HOME)\/?$/.test(file)) { warn(`the brief mentions host directory ${file}; the worker cannot read host paths`);continue; }
      const traversal=file.split('/').includes('..');
      if(hostPath.test(file)&&!traversal) { warnOutside(file);continue; }
      if(hostPath.test(file)||hostPath.test(unrouted)) { warnNoPath(file);continue; }
      if(!file.startsWith('/')) {
        const invalid=hasRouterSyntax(file)||traversal||(()=>{try{paths([file],'mention');return false;}catch{return true;}})();
        if(invalid) { warnNoPath(file);continue; }
        const matches=suffixMatches.get(file)??[];
        if(matches.some(f=>within(f,scope))) continue;
        if(matches.length===1) { if(!inspectMention(matches[0],{directory:isTreeDir(matches[0])})) want(matches[0]);continue; }
        if(matches.length) { inspectMatches(file,matches);warn(`ambiguous abbreviated path "${file}": it matches ${matches.length} repository paths outside scope_paths (${matches.slice(0,5).join(', ')}${matches.length>5?', ...':''}). ${namingGivesNoAccess} If the job needs one of them, add its full path to scope_paths.`);continue; }
        warn(`the brief names ${file}, which is not in the repository tree`);
        continue;
      }
      // A leading-slash token with no file extension whose remainder is a tree directory (/showcase/docs) is a URL route.
      if(!traversal&&!/\.[^/]*$/.test(file)&&!treeFiles.has(rest)&&isTreeDir(rest)) { warn(`the brief mentions ${file}, read as a route; the worker cannot read it`);continue; }
      if(traversal) warnNoPath(file);
      else if(sourceExtension.test(file)||treeFiles.has(rest)||isTreeDir(rest)) warnOutside(file,treeFiles.has(rest)?rest:null);
    }
    for(const file of scan.diffFiles) { inspectPath(file);if(!within(file,scope)) { if(growable&&input.head_sha) { scope.push(file);added.push(file); } else throw new Error(`diff outside scope_paths: ${file}`); } }
    // One warning for all ordinary files that the text names outside the scope.
    if(outsideScope.size) {
      const names=[...outsideScope],more=names.length>20?` and ${names.length-20} more`:'';
      warn(`the brief names ${names.slice(0,20).join(', ')}${more}, outside scope_paths. ${namingGivesNoAccess} If the job needs ${names.length===1?'the file, add it':'these files, add them'} to scope_paths.`);
    }
    if(added.length) { warn(`scope_paths grew by ${added.length} path(s) the brief names or the PR changes: ${added.slice(0,10).join(', ')}${added.length>10?', ...':''}`);rendered={...rendered,scope_paths:[...scope]}; }
    const taken=[];
    // Case-insensitive and Unicode-normalizing filesystems (macOS) hold one file under several spellings. An output path that matches
    // an existing tree path, directory or PR-diff path after lowercasing or NFC normalization (or both) would overwrite it there.
    const lookalikeKeys=outputPathKeys.slice(1);
    const existingPaths=new Set([...treeFiles,...scan.diffFiles,...treeDirs]);
    const lookalikes=lookalikeKeys.map(key=>{const byKey=new Map();for(const e of existingPaths) { const k=key(e); if(!byKey.has(k)) byKey.set(k,e); } return byKey;});
    // The output itself or any ancestor directory: an exact existing path is handled by the branches below, not here.
    const lookalikeOf=file=>{
      const parts=file.split('/');
      for(let i=1;i<=parts.length;i++) {
        const p=parts.slice(0,i).join('/');
        if(existingPaths.has(p)) continue;
        const hit=lookalikes.map((byKey,k)=>byKey.get(lookalikeKeys[k](p))).find(Boolean);
        if(hit) return hit;
      }
      return undefined;
    };
    for(const file of outputs) {
      const parts=file.split('/'),parent=parts.slice(1).map((_,i)=>parts.slice(0,i+1).join('/')).find(x=>treeFiles.has(x)),near=lookalikeOf(file);
      if(treeFiles.has(file)||scan.diffFiles.includes(file)) taken.push(`${file} already exists at ${input.head_sha||input.base_sha}. output_paths declare NEW files only; ${rendered.execution_scope==='implementation'?'to change an existing file list it in scope_paths':'read-only scope cannot change an existing file'}, or choose a new path`);
      else if(near) taken.push(`output path ${file} collides with existing ${near} on case-insensitive or Unicode-normalizing filesystems (macOS); choose another name`);
      else if(isTreeDir(file)||scan.diffFiles.some(f=>f.startsWith(`${file}/`))) taken.push(`${file} is an existing directory (or the prefix of existing files); name a new file inside it, for example ${file}/notes.md`);
      else if(parent) taken.push(`${file} cannot be created: ${parent} is a file at ${input.head_sha||input.base_sha}; choose a path whose parent directories are not files`);
    }
    if(taken.length) throw new Error(`output_paths: ${taken.join('\n')}`);
    const unknown=scope.filter(s=>s!=='.'&&!treeFiles.has(s)&&!treeDirs.has(s)&&!scan.diffFiles.includes(s));
    if(unknown.length) {
      const error=new Error(`unknown scope path: ${unknown.join(', ')}`), rest=scope.filter(s=>!unknown.includes(s)&&!added.includes(s));
      // Paths that the brief added are left out: the retry adds them again, and the suggestion only removes.
      // Where a path looks like a typo, the requester gets the tree paths it may have meant.
      error.candidates=Object.fromEntries(unknown.map(u=>[u,nearestPaths(u,scan.files)]).filter(([,c])=>c.length));
      if(rest.length) error.suggested_scope_paths=rest;
      throw error;
    }
    // A changed file whose part of the pinned diff holds secret content refuses the job, naming the file, line and rule.
    // A job that only reads leaves such files out instead and reviews the rest, unless the scope names the file itself or no
    // changed file is left.
    const diffSecrets=diffSecretLocations(scan.diff,scan.diffFiles);
    const secretDropped=new Set();
    if(diffSecrets.length&&narrowSensitive&&rendered.execution_scope!=='implementation') {
      for(const hit of diffSecrets) {
        if(hit.path===null||(!excludeSensitive&&scope.includes(hit.path)&&!added.includes(hit.path))) throw secretPatchRefusal(hit);
        secretDropped.add(hit.path);
        if(!dropped.some(d=>d.path===hit.path)) dropped.push({path:hit.path,reason:`${secretInChange} (${describeSecretHit(hit)})`});
      }
      if(scan.diffFiles.every(file=>secretDropped.has(file))) throw secretPatchRefusal(diffSecrets[0]);
    }
    for(const file of onceSecret) {
      if(!treeFiles.has(file)||!within(file,scope)||secretDropped.has(file)) continue;
      let still=true;
      try { still=hasSecretContent(scan.read(file)); } catch {} // a file that cannot be read stays out
      if(still) { secretDropped.add(file); dropped.push({path:file,reason:`${secretInChange} of the corrected job, and still in the file`}); }
    }
    // Implementation scopes keep their directory grants and physically withhold unnamed
    // sensitive files. Read-only directory scopes are narrowed to exclude them.
    // Named paths and patch paths still refuse above and below.
    for(const file of scan.files.filter(f=>within(f,scope)&&!scope.includes(f))) {
      if(priorOmittedPaths.has(file)) continue;
      if((physicalWithholding||defaultsToRepository)&&withheldRepoPath(file,p.sensitive_paths)) {
        dropped.push({path:file,reason:isSensitiveRepoPath(file,p.sensitive_paths)?sensitiveReason(file):'refused: sensitive ancestor directory'});continue;
      }
      try { inspectPath(file); }
      catch(error) {
        if(!/^(?:hard sensitive path exclusion|sensitive scope path): /.test(error.message)) throw error;
        if(!narrowSensitive) throw error;
        dropped.push({path:file,reason:sensitiveReason(file)});
      }
    }
    for(const file of scan.files.filter(f=>scope.includes(f))) inspectPath(file);
    // Implementation directories withhold unnamed links while keeping write access to safe files.
    // Read-only exclusion still narrows scope. An explicitly named link refuses.
    const explicit=new Set(scope.map(outputPathKeys[3]));
    for(const file of scan.symlinks||[]) {
      if(!within(file,scope)) continue;
      if(explicit.has(outputPathKeys[3](file))) throw new Error(`symlink in repository scope: ${file}`);
      if(physicalWithholding||(narrowSensitive&&rendered.execution_scope!=='implementation')) {
        if(!dropped.some(d=>d.path===file)) dropped.push({path:file,reason:'symlink (the workspace never follows symlinks)'});
      }
    }
    if(dropped.length) {
      const refused=dropped.filter(({reason})=>reason.startsWith('refused:'));
      if(refused.length) warn(`Sharing refused for ${refused.slice(0,5).map(({path,reason})=>`${path} (${reason.slice('refused: '.length)})`).join(', ')}${refused.length>5?', and '+(refused.length-5)+' more':''}`);
      try {
        narrowedScope=physicalWithholding?scope:narrowScope(scope,[...new Set([...scan.files,...scan.diffFiles])],dropped.map(d=>d.path));
      } catch(error) {
        if(error.code!=='scope_representation_limit'||!canPage||!Array.isArray(scan.regularFiles)) throw error;
        // Persist exact approved files in the ordinary scope field. Older bridge
        // binaries can enforce those paths without understanding paging.
        pagedFiles=pagedReadFiles(scan.regularFiles,scope,dropped);
        if(!pagedFiles?.length) throw error;
      }
    }
    for(const file of scan.symlinks||[]) if(within(file,narrowedScope??scope)&&!dropped.some(d=>d.path===file)) throw new Error(`symlink in repository scope: ${file}`);
    const inspectPatchPath=file=>{
      inspectPath(file);
      const key=file.normalize('NFC').toLowerCase();
      if(!secretDropped.has(file)&&dropped.some(({path})=>{const excluded=path.normalize('NFC').toLowerCase();return key===excluded||key.startsWith(`${excluded}/`);})) throw new Error(`patch touches excluded scope path: ${file}`);
      if(!within(file,scope)) throw new Error(`patch outside scope_paths: ${file}`);
    };
    for(const file of scan.diffFiles) inspectPatchPath(file);
    if(input.input_patch) {
      if(/^new (?:file )?mode 120000$/m.test(input.input_patch)) throw new Error('symlink in input patch scope');
      const parsed=spawnSync('git',['apply','--numstat','-z','-'],{input:input.input_patch,encoding:'utf8',timeout:10000,maxBuffer:1048576,env:gitEnv()});
      if(parsed.error) throw infrastructureError('input patch scanner unavailable');
      if(parsed.status!==0||!parsed.stdout) throw new Error('incomplete input patch; scanner failed');
      for(const entry of parsed.stdout.split('\0').filter(Boolean)) {
        const file=entry.includes('\t')?entry.split('\t').slice(2).join('\t'):entry;
        if(!file) continue;
        inspectPatchPath(file);
      }
    }
    const patch=[scan.diff,input.input_patch||''].join('\n');
    const unexcluded=diffSecrets.find(hit=>!secretDropped.has(hit.path));
    if(unexcluded) throw secretPatchRefusal(unexcluded);
    const kept=secretDropped.size?withoutDiffFiles(scan.diff,scan.diffFiles,secretDropped):scan.diff;
    if(secretContent.test([kept,input.input_patch||''].join('\n'))) {
      const [hit]=input.input_patch?diffSecretLocations(input.input_patch,[]):[];
      throw secretPatchRefusal(hit??{path:null,line:null,change:null,rule:secretContentRule(kept)});
    }
    // The PR diff and input_patch are code under review: path-shaped tokens get the hard and policy checks, like an inlined diff.
    codeInDiffFences(patch,(file,raw)=>inspectCode(file,raw,{patch:true}));
    for(const m of patch.matchAll(/^(?:diff --git a\/(.+) b\/(.+)|(?:---|\+\+\+) [ab]\/(.+)|(?:rename (?:from|to)|copy (?:from|to)) (.+))$/gm)) for(const file of m.slice(1).filter(Boolean)) {
      inspectPatchPath(file);
    }
    if(input.input_patch&&!/^diff --git /m.test(input.input_patch)) throw new Error('incomplete input patch');
  } else if(scope.length) throw new Error('scope_paths require pinned repository input');
  // Persist exactly the normalized scope used above, including the no-growth path.
  if(pagedReadPrior||pagedFiles) return paged(pagedFiles??scope);
  const stored=rendered.scope_paths,same=Array.isArray(stored)&&stored.length===scope.length&&stored.every((path,i)=>path===scope[i]);
  const normalized=defaultsToRepository?{...rendered,scope_paths:[...scope],read_paths:[...scope]}:
    !same&&(stored!==undefined||scope.length>0)?{...rendered,scope_paths:[...scope]}:rendered;
  if(!dropped.length) {const done=withOutputPaths(withAllowList(normalized,warn));checkInstructionSize(done);return done;}
  const rebuilt=renderAssignment({...unrenderAssignment(assignment),scope_paths:narrowedScope});
  const final={...rebuilt,brief:briefWithoutBridgeSuffix(rebuilt.brief,suffixContext)};
  const note=bridgeScopeNote(dropped,physicalWithholding);
  const brief=final.brief+note;
  const expanded={...final,brief,scope_paths:narrowedScope,scope_excluded:dropped,...(filtered?{filtered_host_read:true}:{}),...(defaultsToRepository||final.read_paths!==undefined?{read_paths:narrowedScope}:{}),...(final.read_list!==undefined?{read_list:narrowedScope}:{})};
  const finalBriefBytes=bytes(brief);
  if(finalBriefBytes>submissionLimits.brief) throw Object.assign(new Error(`brief: ${finalBriefBytes} UTF-8 bytes exceeds ${submissionLimits.brief}; cut at least ${finalBriefBytes-submissionLimits.brief} bytes`),{expandedPayload:expanded});
  // A name in the brief decides nothing, but a file that the brief names stands first here: the job most likely needs it.
  const named=dropped.filter(d=>namedInBrief(d.path)),told=[...named,...dropped.filter(d=>!named.includes(d))],shown=Math.max(5,Math.min(named.length,20));
  warn(`the worker does not get ${dropped.length} file${dropped.length===1?'':'s'} of the scope: ${told.slice(0,shown).map(d=>`${d.path}${named.includes(d)?', which the brief names,':''} (${d.reason})`).join(', ')}${dropped.length>shown?`, and ${dropped.length-shown} more (scope_excluded lists all)`:''}. If the job needs what is in such a file, put the harmless part of it into the brief.`);
  // read_paths and read_list must keep equalling scope_paths, or they would still name a dropped file's directory.
  const result=expanded;
  checkInstructionSize(result);
  const done=withOutputPaths(withAllowList(result,warn));
  checkInstructionSize(done);
  return done;
}

// The scope entries that cover every file under `scope` except `bad`: a directory with no bad file below it stays whole, one with
// a bad file is replaced by its children. Throws when that needs more entries than a scope should hold.
const maxNarrowedEntries=200;
// This 1 MiB cap measures one approved path array as UTF-8 JSON, not a full assignment or response.
// The same array can also appear under read_list and read_paths.
const pagedReadListLimit=1024*1024;
function pagedReadFiles(regularFiles,scope,dropped) {
  const key=path=>path.normalize('NFC').toLowerCase();
  const excluded=new Set(dropped.map(entry=>key(entry.path)));
  const parents=new Set();
  for(const path of excluded) {
    for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1)) parents.add(path.slice(0,i));
  }
  const matchesExcluded=path=>{
    if(parents.has(path)||excluded.has(path)) return true;
    for(let i=path.indexOf('/');i>=0;i=path.indexOf('/',i+1)) if(excluded.has(path.slice(0,i))) return true;
    return false;
  };
  const files=regularFiles.filter(path=>within(path,scope)&&!matchesExcluded(key(path)));
  if(files.some(path=>!isLiteralScopePath(path)||path.split('/').some(part=>part.toLowerCase()==='.git')||hasSecretContent(path))) return null;
  // Bound the persisted and machine-readable list independently of the brief.
  return bytes(JSON.stringify(files))<=pagedReadListLimit?files:null;
}
// Diff sections by file. The b/ side names the file, matched against git's own name list so a path with
// spaces is read whole; a header no listed name ends is left unnamed.
function* diffSections(diff,names) {
  for(const section of String(diff).split(/^(?=diff --git )/m)) {
    if(!section.startsWith('diff --git ')) continue;
    const header=section.split('\n',1)[0];
    // Without authoritative diff names, ambiguity is safer than assigning a hit to the wrong path.
    const parts=header.split(' b/');
    const unnamed=parts.length===2&&parts[0].startsWith('diff --git a/')&&parts[1]?parts[1]:null;
    const path=names.length?names.filter(name=>header.endsWith(` b/${name}`)).sort((a,b)=>b.length-a.length)[0]??null:unnamed;
    yield {path,section};
  }
}
// Each changed file whose diff holds secret content, with the first line that shows it: the new-file line for an
// added or context line, the old-file line for a removed one. Never the matched text. A match spread over several
// lines (a key body) has no single line; a path that itself looks secret is not named.
export function diffSecretLocations(diff,names=[]) {
  const out=[];
  for(const {path,section} of diffSections(diff,names)) {
    if(!hasSecretContent(section)) continue;
    let oldLine=0,newLine=0,inHunk=false,found=null;
    for(const line of section.split('\n')) {
      const hunk=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if(hunk) {oldLine=Number(hunk[1]);newLine=Number(hunk[2]);inHunk=true;continue;}
      if(!inHunk) continue;
      const change=line[0]==='+'?'added':line[0]==='-'?'removed':line[0]===' '?'context':null;
      if(!change) {inHunk=line==='\\ No newline at end of file';continue;}
      const rule=secretContentRule(line.slice(1));
      if(rule) {found={line:change==='removed'?oldLine:newLine,change,rule};break;}
      if(change!=='added') oldLine++;
      if(change!=='removed') newLine++;
    }
    out.push({path:path!==null&&!hasSecretContent(path)?path:null,line:found?.line??null,change:found?.change??null,rule:found?.rule??secretContentRule(section)??'private_key_armor'});
  }
  return out;
}
function withoutDiffFiles(diff,names,leave) {
  let kept='';
  for(const section of String(diff).split(/^(?=diff --git )/m)) {
    const [file]=section.startsWith('diff --git ')?[...diffSections(section,names)]:[];
    if(!file||file.path===null||!leave.has(file.path)) kept+=section;
  }
  return kept;
}
const describeSecretHit=hit=>[hit.line!==null?`${hit.change} line ${hit.line}`:null,`rule ${hit.rule}`].filter(Boolean).join(', ');
function secretPatchRefusal(hit) {
  return Object.assign(new Error(`hard sensitive patch content exclusion: ${hit.path??'a changed file'} (${describeSecretHit(hit)})`),{secret_place:{field:'inputs',file:hit.path,line:hit.line,change:hit.change,rule:hit.rule}});
}
// The first field of a job that holds secret content: {field, line, rule}, or null when no field alone does.
export function secretTextPlace(rendered) {
  const inputs=Array.isArray(rendered.inputs)?rendered.inputs:[];
  const fields=[
    ...inputs.flatMap((input,i)=>secretInputFields.map(key=>[`inputs[${i}].${key}`,input?.[key]])),
    ...secretArrayFields.flatMap(key=>Array.isArray(rendered[key])
      ?rendered[key].map((value,i)=>[`${key}[${i}]`,value]):[]),
    ...secretDiagnosticFields.map(key=>[key,key==='brief'&&requesterBriefByRenderedAssignment.has(rendered)
      ?requesterBriefByRenderedAssignment.get(rendered):rendered[key]])].filter(([,value])=>typeof value==='string');
  for(const [field,value] of fields) {
    if(!hasSecretContent(value)) continue;
    const lines=value.split('\n'),at=lines.findIndex(line=>secretContentRule(line));
    const rule=at>=0?secretContentRule(lines[at]):secretContentRule(value)??'private_key_armor';
    return {field:secretDiagnosticField(field),line:at>=0?at+1:null,rule};
  }
  return null;
}
function secretTextRefusal(rendered) {
  const place=secretTextPlace(rendered);
  if(!place) return new Error('hard sensitive content exclusion');
  return Object.assign(new Error(`hard sensitive content exclusion: ${place.field} (${place.line?`line ${place.line}, `:''}rule ${place.rule})`),{secret_place:place});
}
export function narrowScope(scope,files,bad) {
  const badSet=new Set(bad),badDirs=new Set(),children=new Map(),add=(dir,child)=>{if(!children.has(dir)) children.set(dir,new Set());children.get(dir).add(child);};
  for(const file of files) {
    const parts=file.split('/');
    for(let i=0;i<parts.length;i++) add(parts.slice(0,i).join('/'),parts.slice(0,i+1).join('/'));
  }
  for(const file of badSet) { const parts=file.split('/'); for(let i=0;i<parts.length;i++) badDirs.add(parts.slice(0,i).join('/')); }
  const out=[];
  const visit=path=>{
    if(badSet.has(path)) return;
    if(!children.has(path)) { out.push(path); return; }               // a file
    if(!badDirs.has(path)) { out.push(path===''?'.':path); return; }  // a directory with no bad file below
    for(const child of [...children.get(path)].sort()) visit(child);
  };
  for(const entry of scope) visit(entry==='.'?'':entry);
  const narrowed=[...new Set(out)];
  if(!narrowed.length) throw sensitivePathError(`sensitive scope path: ${bad[0]} (every file in the scope is sensitive)`,bad[0]);
  if(narrowed.length>maxNarrowedEntries) throw Object.assign(new Error(`sensitive scope path: ${bad[0]} (too many files to exclude from ${scope.map(s=>`"${s}"`).join(', ')}: dropping ${bad.length} sensitive file(s) would need ${narrowed.length} scope entries, over the ${maxNarrowedEntries} limit; submit a narrower scope that avoids them)`),{code:'scope_representation_limit'});
  const unnameable=narrowed.find(entry=>{try{paths([entry],'scope_paths');return false;}catch{return true;}});
  if(unnameable!==undefined) throw new Error(`sensitive scope path: ${bad[0]} (cannot narrow the scope: ${unnameable} has a name that scope_paths cannot hold; exclude it or name the files you want)`);
  return paths(narrowed,'scope_paths');
}

// Git fetch/diff are synchronous legacy helpers. Run admission scans off the
// server thread so slow repository I/O cannot stop progress on existing claims.
export async function validateSubmissionAsync(assignment,options={}) {
  if(assignment.execution_scope!=='implementation'&&!assignment.inputs?.some(input=>input.github_repo!==undefined)) return validateSubmission(assignment,options);
  let worker;
  // A worker-thread copy cannot keep the in-memory rendering provenance.
  try { worker=new Worker(new URL(import.meta.url),{workerData:{operation:'submission',assignment:unrenderAssignment(assignment),options:{...options,warnings:undefined,onPolicy:undefined},secrets:registeredSecrets()}}); }
  catch(error) { throw infrastructureError(error.message); }
  return awaitSubmissionScanner(worker, assignment, options);
}

export function awaitSubmissionScanner(worker, assignment, options = {}) {
  return new Promise((resolve,reject)=>{
    let replied = false;
    const timer=setTimeout(()=>{reject(infrastructureError('submission scope scanner timeout'));worker.terminate();},180000);
    // The repository is still on its way: no verdict yet, and nothing of the job is told.
    worker.once('message',message=>{if(message.repositoryDownload) {replied=true;clearTimeout(timer);reject(Object.assign(infrastructureError(message.error),{repositoryDownload:message.repositoryDownload}));}});
    // The worker holds a snapshot of the registry taken when it started. A secret registered later is checked here,
    // in the main thread, before any verdict is returned.
    const lateSecret=()=>{try{return hasSecretContent(renderAssignment(assignment));}catch{return false;}};
    worker.once('message',message=>{replied=true;clearTimeout(timer);if(message.policy) options.onPolicy?.(message.policy); if(lateSecret()) { let refusal;try { refusal=secretTextRefusal(renderAssignment(assignment)); } catch { refusal=new Error('hard sensitive content exclusion'); }reject(refusal); }else if(message.error)reject(message.code==='DOT_BRIDGE_INFRASTRUCTURE'?Object.assign(infrastructureError(message.error),{github_failure:safeGithubFailure(message.github_failure)}):Object.assign(new Error(message.error),message.suggested_scope_paths?{suggested_scope_paths:message.suggested_scope_paths}:{},message.candidates?{candidates:message.candidates}:{},message.expandedPayload?{expandedPayload:message.expandedPayload}:{},message.pinnedSourceUnavailable===true?{pinnedSourceUnavailable:true}:{},typeof message.sensitive_path==='string'?{sensitive_path:message.sensitive_path,sensitive_field:typeof message.sensitive_field==='string'?message.sensitive_field:null}:{},message.secret_place?{secret_place:message.secret_place}:{}));else {for(const w of message.warnings||[]) if(options.warnings&&!options.warnings.includes(w)) options.warnings.push(w);resolve(message.assignment);}});
    worker.once('error',error=>{clearTimeout(timer);reject(infrastructureError(error.message));});
    worker.once('exit',code=>{
      clearTimeout(timer);
      if (replied) return;
      reject(infrastructureError(code === 0 ? 'scanner_no_reply: submission scope scanner exited without a reply' : 'submission scope scanner failed'));
    });
  });
}
// Run after the whole module graph has evaluated. This file sits in an import cycle (projects -> host-budget -> prepared-pnpm -> here),
// so a worker whose first import reaches the cycle through another module (a test preload, for example) would otherwise run the scan
// while projects.mjs is still initialising, and fail with "Cannot access 'mirrorRoot' before initialization".
if(!isMainThread&&workerData?.operation==='submission') setImmediate(()=>{
  for(const secret of workerData.secrets??[]) registerSecret(secret);
  let policy;
  try {const warnings=[];parentPort.postMessage({assignment:validateSubmission(workerData.assignment,{...workerData.options,warnings,onPolicy:value=>{policy=value;}}),warnings,policy});}
  catch(error) {parentPort.postMessage({error:error.message,code:error.code,policy,suggested_scope_paths:error.suggested_scope_paths,candidates:error.candidates,sensitive_path:error.sensitive_path,sensitive_field:error.sensitive_field,secret_place:error.secret_place,expandedPayload:error.expandedPayload??null,pinnedSourceUnavailable:error.pinnedSourceUnavailable===true,repositoryDownload:error.repositoryDownload,github_failure:safeGithubFailure(error.github_failure)});}
});
