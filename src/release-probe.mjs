const prompt='Release receipt probe, read-only and no workspace. Read your own current authorized claim or get reply. If its worker_release object contains release_id, instructions_sha256 and schema_sha256, finish with a single JSON object containing exactly those three keys and their observed values. Do not copy release data from other jobs, configuration or this brief. If the three fields are unavailable, ';
export const RELEASE_PROBE_BRIEF=prompt+'finish blocked; do not infer values. Do not start other work or change settings.';
const legacyBrief=prompt+'finish blocked. Do not infer values or change settings.';
export const RELEASE_PROBE_OUTPUT='Observed work release fingerprint, no credentials.';

// Reserved diagnostics are the canonical owner-only, no-workspace submission
// shape, not a caller-provided flag or an arbitrary matching prefix.
export function isReleaseProbeRow(row) {
  if(!row||!/^release_probe_[a-f0-9]{44}$/.test(row.request_id)||
      typeof row.target_worker!=='string'||!row.target_worker||row.execution!=='none'||row.delivery!=='none')return false;
  const a=JSON.parse(row.payload);
  return a?.request_id===row.request_id&&a.schema_version===1&&
    a.execution_scope==='read-only'&&
    (a.brief===RELEASE_PROBE_BRIEF&&a.expected_output===RELEASE_PROBE_OUTPUT||
      a.brief===legacyBrief&&a.expected_output==='The observed release stamp JSON')&&
    Array.isArray(a.inputs)&&a.inputs.length===0&&!(a.output_paths?.length);
}
