// The one definition of "this artifact's retention has ended and nobody still holds its bytes". The hourly clean-up (workspace.mjs
// sweepExpired) deletes an artifact's row and file exactly when this holds, and the backup check (service-recovery-custody.mjs) excuses a
// missing file by the same condition, so the two cannot disagree. Parameters, in order: the time as ISO text (retention_until is compared as
// text), then the time in milliseconds twice (a W2 return promise and an input hold, both stored in milliseconds). The artifacts table is `x`.
//
// A finished patch is somebody's unused work, so it stays longer than its `retention_until` of 14 days: 90 days after it was made, or 30
// days after the last decision about its job. The two last parameters are the start of those periods. Before 0.9.104 only the first part
// applied; the backup check still uses it for a file that such a version removed.
export const PATCH_KEPT_UNDECIDED_MS = 90 * 86_400_000, PATCH_KEPT_DECIDED_MS = 30 * 86_400_000;
export const EXPIRED_WITHOUT_PATCH_RULE = `x.retention_until IS NOT NULL AND x.retention_until<=?
      AND NOT EXISTS(SELECT 1 FROM assignments a JOIN claims held USING(request_id)
        WHERE a.request_id=x.request_id AND a.status='claimed' AND held.state='active')
      AND NOT EXISTS(SELECT 1 FROM w2_return_terminal t WHERE t.artifact_id=x.id AND t.expires_ms>?)
      AND NOT EXISTS(SELECT 1 FROM job_input_bindings h WHERE h.input_id=x.id AND h.hold_until_ms>?)`;
export const EXPIRED_ARTIFACT_CONDITION = `${EXPIRED_WITHOUT_PATCH_RULE}
      AND NOT(x.kind='patch' AND x.sealed=1 AND CASE WHEN EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=x.request_id)
        THEN EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=x.request_id AND d.at>?) ELSE x.created_at>? END)`;

const iso = ms => new Date(ms).toISOString();
export const expiredWithoutPatchRuleParams = ms => [iso(ms), ms, ms];
export const expiredArtifactParams = ms => [...expiredWithoutPatchRuleParams(ms), iso(ms - PATCH_KEPT_DECIDED_MS), iso(ms - PATCH_KEPT_UNDECIDED_MS)];
