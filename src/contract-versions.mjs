// The one place that says which assignment (job format) versions this bridge accepts.
// This is Dalan's own job format. It is separate from the MCP protocolVersion, which the MCP initialize handshake negotiates.
import fs from 'node:fs';

export const SUPPORTED_ASSIGNMENT_VERSIONS = Object.freeze([1, 2]);
export const DALAN_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// The continuing work operations (offer, inspect/recover, answer, correct, follow-up, withdraw, fetch result, record use) share
// one receipt contract and one version. A receipt carries it so a client can tell which contract produced it.
export const WORK_CONTRACT_VERSION = 1;
// Server-authored admission record (verdict/policy/scope diff stored with the job); additive, no schema bump.
export const ADMISSION_RECORD_VERSION = 1;
export const ASSIGNMENT_VERSION_REFUSAL = 'assignment_version_unsupported';

export const isSupportedAssignmentVersion = version => SUPPORTED_ASSIGNMENT_VERSIONS.includes(version);

// What a client can read before it submits: dalan_status, GET /status, `dalan --version --json`.
export const contractDiscovery = () => ({ supported_assignment_versions: [...SUPPORTED_ASSIGNMENT_VERSIONS], admission_record_version: ADMISSION_RECORD_VERSION, version: DALAN_VERSION });

// The refusal body. `sent_version` is echoed only when it is a safe integer, so a hostile value never reaches a log or a reply.
export function assignmentVersionRefusal(sent) {
  const echoed = Number.isSafeInteger(sent) ? sent : null;
  const newest = Math.max(...SUPPORTED_ASSIGNMENT_VERSIONS);
  const list = SUPPORTED_ASSIGNMENT_VERSIONS.join(', ');
  const newer = echoed !== null && echoed > newest;
  const fix = newer
    ? `This bridge runs Dalan ${DALAN_VERSION} and accepts assignment schema_version ${list}. Update it with \`dalan update\`, or send schema_version ${newest}.`
    : `Send schema_version ${newest}. This bridge runs Dalan ${DALAN_VERSION} and accepts assignment schema_version ${list}.`;
  return {
    code: ASSIGNMENT_VERSION_REFUSAL,
    error: `assignment schema_version ${echoed ?? 'missing or not an integer'} is not supported; this bridge accepts ${list}`,
    supported_versions: [...SUPPORTED_ASSIGNMENT_VERSIONS],
    sent_version: echoed,
    dalan_version: DALAN_VERSION,
    fix,
  };
}

// Throws an error carrying the refusal when the assignment names a version this bridge does not accept.
export function requireSupportedAssignmentVersion(assignment) {
  const sent = assignment?.schema_version;
  if (isSupportedAssignmentVersion(sent)) return;
  const refusal = assignmentVersionRefusal(sent);
  throw Object.assign(new Error(refusal.error), { code: ASSIGNMENT_VERSION_REFUSAL, refusal });
}
