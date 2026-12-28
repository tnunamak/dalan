// What a correction takes over from the job it corrects when it names no repository itself: the repository, its exact commit and the paths
// that job was limited to. Never the right to change files, a permission to publish, a tool or a consent: those are given again.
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
  return {repo,base,...(Array.isArray(assignment.scope_paths)?{scope_paths:assignment.scope_paths}:{})};
}

const plainName=repo=>typeof repo==='string'?repo.trim().replace(/^https:\/\/github\.com\//i,'').replace(/(?:\.git)?\/?$/,'').toLowerCase():'';
/** The paths that the corrected job was limited to, when the correction names the same repository itself. A limit ends only when somebody
 *  says so with paths of their own, never because the repository was named again. */
export function limitOfCorrected(job,repo) {
  const {inputs,scope_paths:paths}=job?.assignment??{};
  return Array.isArray(paths)&&Array.isArray(inputs)&&inputs.some(input=>input?.github_repo&&plainName(input.github_repo)===plainName(repo))?paths:null;
}

/** The files that were kept out of the corrected job, when the correction has its repository and its exact limit. They stay out, also
 *  after the owner's list of sensitive paths became shorter: who may have them now gets them in a new job, or with paths of its own. */
export function leftOutOfCorrected(prior,assignment) {
  const paths=assignment?.scope_paths, limit=Array.isArray(assignment?.inputs)?limitOfCorrected({assignment:prior},assignment.inputs[0]?.github_repo):null;
  if(!limit||!Array.isArray(paths)||!Array.isArray(prior.scope_excluded)) return [];
  const asked=new Set(paths);
  return asked.size===new Set(limit).size&&limit.every(path=>asked.has(path))?prior.scope_excluded:[];
}
