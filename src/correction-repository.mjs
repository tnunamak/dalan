// What a correction takes over from the job it corrects. The sender's side (command, agent's tool) fills in the repository and its exact
// commit when the correction names none. The bridge alone decides the paths, so that no way of sending can forget them.
// Never taken over: the right to change files, a permission to publish, a tool or a consent. Those are given again.
import path from 'node:path';
const SHA=/^[0-9a-f]{40}$/i;
const refuse=(message,fix)=>{ throw Object.assign(new Error(`${message}; nothing was sent`),{code:'correction_needs_repository',fix}); };

/** `job`: the corrected job as its sender reads it back. `scope`: what the correction itself says about changing files, or undefined.
 *  `words`: how this caller says it, {repository(repo,commit), change, readOnly(repo,commit)}. Null when that job had no repository. */
export function repositoryOfCorrected(id,job,scope,words) {
  const {assignment}=job??{};
  if(!Array.isArray(assignment?.inputs)) refuse(`Dalan has the text of job ${id} no longer, so it cannot tell which repository it was about`,[`name it: ${words.repository('OWNER/REPO','COMMIT')}`]);
  if(!assignment.inputs.length) return null;
  const [input]=assignment.inputs, {github_repo:repo,base_sha:base,head_sha:head=base}=input??{};
  if(assignment.inputs.length>1||typeof repo!=='string'||!SHA.test(base??'')||head!==base||Object.keys(input).some(key=>!['github_repo','base_sha','head_sha','base_ref'].includes(key)))
    refuse(`job ${id} has more than one repository at one commit, and a correction takes over only that`,['send the correction with its own inputs, as a job file']);
  if(assignment.execution_scope==='implementation'&&scope===undefined)
    refuse(`job ${id} could change files in ${repo}. A correction does not take that over by itself`,[`if it should change files: ${words.change}`,`if it should only read: ${words.readOnly(repo,base)}`]);
  return {repo,base};
}

const plainName=repo=>typeof repo==='string'?repo.trim().replace(/^https:\/\/github\.com\//i,'').replace(/(?:\.git)?\/?$/,'').toLowerCase():'';
const repositories=assignment=>Array.isArray(assignment?.inputs)?assignment.inputs.map(input=>plainName(input?.github_repo??input?.repo)).filter(Boolean):[];
/** Is the correction about the repository of the job it corrects? Any spelling of one repository counts. */
export const sameRepository=(prior,assignment)=>{const known=repositories(prior);return repositories(assignment).some(name=>known.includes(name));};
const listed=value=>Array.isArray(value)&&value.length>0;
/** Does the sender name paths? If not, the correction has those of the first job. `scope_text` is prose and gives no access. */
export const namesPaths=assignment=>{
  const scope=assignment?.scope_paths;
  return (scope!==undefined&&(!Array.isArray(scope)||scope.length>0))||
    ['read_paths','read_list'].some(field=>assignment?.[field]!==undefined);
};

// "./src/" and "src" are one path, as they are for the check of a job.
const plainPath=value=>typeof value==='string'?path.posix.normalize(value).replace(/(.)\/$/,'$1'):value;
// The paths that the first job asked for. The stored list is only what was left of them at that commit: a folder with one private file is
// stored as the list of its other files, and a file that is pushed later is not on it. `diff`: scope_diff of that job's admission record.
function askedPaths(prior,diff) {
  const stored=prior.scope_paths;
  if(!listed(prior.scope_excluded)&&prior.paged_read_scope!==true) return stored;
  if(!diff||diff.omitted?.requested!==0) return stored;
  const asked=diff.requested?.scope_paths;
  if(!listed(asked)) return diff.rewritten?.some(change=>change.rule==='scope_defaulted_to_repository')?['.']:stored;
  // Files that its text named beside those paths belong to it too.
  const folders=asked.map(plainPath), covered=file=>folders.some(entry=>entry==='.'||file===entry||file.startsWith(`${entry}/`));
  return [...folders,...stored.filter(file=>!covered(file))];
}
const same=(a,b)=>{ if(!listed(a)||!listed(b)) return false; const left=new Set(a.map(plainPath)),right=new Set(b.map(plainPath)); return left.size===right.size&&[...left].every(value=>right.has(value)); };

/** What the first job leaves to its correction: `scope_paths` when the correction names no paths, and the files that were kept out of the
 *  first job. Those stay out also after the owner's list of private paths became shorter: they go out with a new job, or with paths that the
 *  sender names. They are in `left_out`, or, when that job was stored with the list of the files it got, `paged` says how to find them.
 *  Null when the correction is about something else, or a new choice of paths. */
export function keptFromCorrected(prior,diff,assignment) {
  if(!listed(prior?.scope_paths)||!sameRepository(prior,assignment)) return null;
  const asked=askedPaths(prior,diff);
  if(namesPaths(assignment)&&!same(assignment.scope_paths,asked)&&!same(assignment.scope_paths,prior.scope_paths)) return null;
  const proofs=diff?.paged_secret_path_digests;
  return {...(namesPaths(assignment)?{}:{scope_paths:[...asked]}),
    left_out:Array.isArray(prior.scope_excluded)?prior.scope_excluded:[],
    paged:prior.paged_read_scope===true?{input:prior.inputs[0],files:prior.scope_paths,asked,
      ...(Array.isArray(proofs)&&proofs.length<=100&&proofs.every(p=>typeof p==='string'&&/^[a-f0-9]{64}$/.test(p))?{secretPathDigests:proofs}:{})}:null};
}
/** The sentence for the sender, when the correction reads less than the whole repository. */
export const keptPathsNote=(id,paths)=>paths.length===1&&paths[0]==='.'?null
  :`limited to ${paths.slice(0,10).join(', ')}${paths.length>10?` and ${paths.length-10} more`:''}, like the job that it corrects, ${id}. For other paths, name them in scope_paths`;
/** The paths that a job was first sent with, from its own record: a repeat of a correction is the same job, also when the first job has been
 *  deleted since, or when an older version stored it. Undefined when the record does not say it for certain. */
export const sentPaths=diff=>diff?.omitted?.requested===0&&Array.isArray(diff.requested?.scope_paths)?diff.requested.scope_paths:undefined;
