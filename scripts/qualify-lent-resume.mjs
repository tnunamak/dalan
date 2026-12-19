// Records internal consistency of unverified caller assertions; never runs a worker.
import { createHash } from 'node:crypto';
import { constants, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const token = /^[a-zA-Z0-9_.:-]{1,160}$/;
const id = /^[a-f0-9]{16}$/;
const hash = /^[a-f0-9]{64}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const need = (value, reason) => { if (!value) throw Error(reason); };
const when = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  need(Number.isFinite(ms) && new Date(ms).toISOString() === value, 'observations must have canonical UTC timestamps');
  return ms;
};
const valid = (pattern, value) => typeof value === 'string' && pattern.test(value);

export function assertUnverifiedReviewTarget({ installedWorker, requestId, runId, tool, assertion } = {}) {
  need(valid(token, installedWorker) && valid(token, requestId) && valid(id, runId) && valid(token, tool),
    'name the worker, request, original run and tool named by the supplied evidence');
  need(assertion === `unverified-lent-resume/${installedWorker}/${requestId}/${runId}/${tool}`,
    'the exact unverified caller assertion is required; it is not consent or authorization');
}

export function checkSuppliedLentResume(target, observations, manifestBytes) {
  assertUnverifiedReviewTarget(target);
  const { installedWorker, requestId, runId, tool } = target;
  // The legacy input type names are labels asserted by the caller, not an authenticated issuer.
  need(observations?.schema === 'owner-lent-resume-observations-v1', 'unsupported observation input');
  const { first, boundary, later, original } = observations;
  need([first, boundary, later, original].every(item => item?.worker === installedWorker && item.request_id === requestId &&
    item.run_id === runId), 'observations must all name this exact installed worker, request and original run');
  need(first.tool === tool && later.tool === tool && original.tool === tool && first.kind === 'worker_follow' &&
    later.kind === 'worker_follow' && boundary.kind === 'installed_turn_ended' && original.kind === 'owner_original_run',
  'expected two supplied follow observations, one turn end, and a claimed original run');
  need([first.ref, boundary.ref, later.ref, original.ref].every(x => valid(token, x)) &&
    new Set([first.ref, boundary.ref, later.ref, original.ref]).size === 4, 'give four distinct source observation references');
  need(valid(token, first.turn_id) && valid(token, later.turn_id) && first.turn_id !== later.turn_id &&
    boundary.turn_id === first.turn_id, 'no separately ended and resumed installed worker turn');
  need(['queued','starting','working','stopping'].includes(first.state) && first.in_flight === true &&
    later.state === 'succeeded' && later.in_flight !== true && later.exit?.code === 0 &&
    original.state === 'succeeded' && original.verification === false &&
    !later.verification && !first.verification,
  'the supplied original run must move from in flight to succeeded, not a separate verification');
  need(Buffer.isBuffer(manifestBytes) && valid(hash, original.manifest_sha256) &&
    sha(manifestBytes) === original.manifest_sha256, 'the original manifest bytes must match the caller-supplied digest');
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw Error('invalid original manifest'); }
  need(manifest?.run_id === runId && manifest.worker === installedWorker && manifest.request_id === requestId &&
    manifest.tool === tool && manifest.state === 'succeeded' && manifest.exit_code === 0 && manifest.signal === null &&
    manifest.cause === null && manifest.ended_at === later.ended_at && original.ended_at === manifest.ended_at,
  'terminal observation disagrees with the supplied original run manifest');
  const ended = when(manifest.ended_at);
  need(when(manifest.started_at) <= when(first.observed_at) && when(first.observed_at) < when(boundary.observed_at) &&
    when(boundary.observed_at) < ended && ended <= when(later.observed_at) && ended <= when(original.observed_at),
  'observed launch, turn end, original completion and later follow are not ordered');
  return {
    state: 'caller_assertions_consistent_unverified', owner_consent: 'unverified', authorizes_run: false, worker: installedWorker, request_id: requestId, run_id: runId, tool,
    manifest_sha256: original.manifest_sha256,
    observations: [first.ref, boundary.ref, later.ref, original.ref],
    limitation: 'Caller data matched internally; no source or owner consent was verified, no installed worker was contacted, and no run or conformance claim was authorized.',
  };
}

function readEvidence(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const size = fstatSync(fd);
    need(size.isFile() && size.size > 0 && size.size <= 1024 * 1024, 'evidence must be a bounded regular file');
    const bytes = Buffer.alloc(size.size + 1);
    let read = 0;
    for (let n; read < bytes.length && (n = readSync(fd, bytes, read, bytes.length - read, null));) read += n;
    need(read === size.size, 'evidence changed while being read');
    return bytes.subarray(0, read);
  } finally { closeSync(fd); }
}

const usage = `Usage: node scripts/qualify-lent-resume.mjs --installed-worker WORKER --request REQUEST --run RUN --tool TOOL --assert-unverified unverified-lent-resume/WORKER/REQUEST/RUN/TOOL --observations OBSERVATIONS.json --manifest ORIGINAL.json
The assertion only identifies the supplied inputs; it does not verify a source, prove owner consent, authorize an operation, or qualify a route. The legacy owner-lent-resume-observations-v1 format carries caller assertions, not verified owner facts. Supply first (worker_follow), boundary (installed_turn_ended), later (worker_follow) and original (owner_original_run plus manifest_sha256), with distinct references and canonical UTC observation times. This offline check does not collect observations or start anything.`;

export function checkSuppliedLentResumeArgs(argv,{read=readEvidence}={}){
  const fields = { '--installed-worker':'installedWorker', '--request':'requestId', '--run':'runId', '--tool':'tool',
    '--assert-unverified':'assertion', '--observations':'observations', '--manifest':'manifest' };
  const target = Object.create(null);
  for(let i=0;i<argv.length;i+=2){
    const flag=argv[i],value=argv[i+1];
    need(typeof flag==='string'&&Object.hasOwn(fields,flag)&&typeof value==='string'&&value.trim()&&
      !value.startsWith('--')&&!value.includes('\0')&&!(fields[flag] in target),'invalid or repeated option');
    target[fields[flag]]=value;
  }
  assertUnverifiedReviewTarget(target); // Missing or wrong assertion must not read any path.
  need(target.observations&&target.manifest,'supply both explicit evidence files');
  const observations=JSON.parse(read(target.observations).toString('utf8'));
  return checkSuppliedLentResume(target,observations,read(target.manifest));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
    else console.log(JSON.stringify(checkSuppliedLentResumeArgs(process.argv.slice(2))));
  } catch (error) {
    console.error(`Evidence review refused: ${error instanceof SyntaxError ? 'invalid observations JSON' : error.code ? 'could not read the supplied evidence file' : error.message}`);
    console.error(usage);
    process.exitCode = 2;
  }
}
