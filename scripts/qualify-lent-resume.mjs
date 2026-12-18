// Records consistency of owner-supplied observations; never runs a worker.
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

export function authorizeLentResumeReview({ installedWorker, requestId, runId, tool, consent } = {}) {
  need(valid(token, installedWorker) && valid(token, requestId) && valid(id, runId) && valid(token, tool),
    'name the exact installed worker, request, original run and harmless tool');
  need(consent === `review-lent-resume/${installedWorker}/${requestId}/${runId}/${tool}`,
    'separate exact owner consent is required for this evidence review');
}

export function reviewLentResume(target, observations, manifestBytes) {
  authorizeLentResumeReview(target);
  const { installedWorker, requestId, runId, tool } = target;
  need(observations?.schema === 'owner-lent-resume-observations-v1', 'unsupported observation input');
  const { first, boundary, later, original } = observations;
  need([first, boundary, later, original].every(item => item?.worker === installedWorker && item.request_id === requestId &&
    item.run_id === runId), 'observations must all name this exact installed worker, request and original run');
  need(first.tool === tool && later.tool === tool && original.tool === tool && first.kind === 'worker_follow' &&
    later.kind === 'worker_follow' && boundary.kind === 'installed_turn_ended' && original.kind === 'owner_original_run',
  'expected two attributable follow observations, one turn end, and the owner original run');
  need([first.ref, boundary.ref, later.ref, original.ref].every(x => valid(token, x)) &&
    new Set([first.ref, boundary.ref, later.ref, original.ref]).size === 4, 'give four distinct source observation references');
  need(valid(token, first.turn_id) && valid(token, later.turn_id) && first.turn_id !== later.turn_id &&
    boundary.turn_id === first.turn_id, 'no separately ended and resumed installed worker turn');
  need(['queued','starting','working','stopping'].includes(first.state) && first.in_flight === true &&
    later.state === 'succeeded' && later.in_flight !== true && later.exit?.code === 0 &&
    original.state === 'succeeded' && original.verification === false &&
    !later.verification && !first.verification,
  'the harmless original run must move from in flight to succeeded, not a separate verification');
  need(Buffer.isBuffer(manifestBytes) && valid(hash, original.manifest_sha256) &&
    sha(manifestBytes) === original.manifest_sha256, 'the original manifest bytes must match the owner-observed digest');
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw Error('invalid original manifest'); }
  need(manifest?.run_id === runId && manifest.worker === installedWorker && manifest.request_id === requestId &&
    manifest.tool === tool && manifest.state === 'succeeded' && manifest.exit_code === 0 && manifest.signal === null &&
    manifest.cause === null && manifest.ended_at === later.ended_at && original.ended_at === manifest.ended_at,
  'terminal observation disagrees with the exact harmless original run manifest');
  const ended = when(manifest.ended_at);
  need(when(manifest.started_at) <= when(first.observed_at) && when(first.observed_at) < when(boundary.observed_at) &&
    when(boundary.observed_at) < ended && ended <= when(later.observed_at) && ended <= when(original.observed_at),
  'observed launch, turn end, original completion and later follow are not ordered');
  return {
    state: 'owner_supplied_receipts_consistent', worker: installedWorker, request_id: requestId, run_id: runId, tool,
    manifest_sha256: original.manifest_sha256,
    observations: [first.ref, boundary.ref, later.ref, original.ref],
    limitation: 'Receipt consistency only; no installed worker was contacted and no provider or conformance claim was made.',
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

const usage = `Usage: node scripts/qualify-lent-resume.mjs --installed-worker WORKER --request REQUEST --run RUN --tool TOOL --consent review-lent-resume/WORKER/REQUEST/RUN/TOOL --observations OWNER.json --manifest ORIGINAL.json
Supply independently exported source references and canonical UTC observation times in an owner-lent-resume-observations-v1 record: first (worker_follow), boundary (installed_turn_ended), later (worker_follow), original (owner_original_run plus manifest_sha256). Keep the worker, request and original run explicit on every observation. Use the real original manifest bytes, not a reserialized object. This script does not collect observations or start anything. Its bounded consistency record is printed to stdout.`;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
    else {
      const fields = { '--installed-worker':'installedWorker', '--request':'requestId', '--run':'runId', '--tool':'tool',
        '--consent':'consent', '--observations':'observations', '--manifest':'manifest' };
      const target = Object.create(null);
      for (let i = 2; i < process.argv.length; i += 2) {
        const flag = process.argv[i], value = process.argv[i + 1];
        need(Object.hasOwn(fields, flag) && value && !value.startsWith('--') && !(fields[flag] in target), 'invalid or repeated option');
        target[fields[flag]] = value;
      }
      authorizeLentResumeReview(target); // Refuse before reading any evidence files.
      need(target.observations && target.manifest, 'supply both explicit evidence files');
      const observations = JSON.parse(readEvidence(target.observations).toString('utf8'));
      console.log(JSON.stringify(reviewLentResume(target, observations, readEvidence(target.manifest))));
    }
  } catch (error) {
    console.error(`Evidence review refused: ${error instanceof SyntaxError ? 'invalid observations JSON' : error.code ? 'could not read the supplied evidence file' : error.message}`);
    console.error(usage);
    process.exitCode = 2;
  }
}
