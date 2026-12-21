// The one definition of "this artifact's retention has ended and nobody still holds its bytes". The hourly clean-up (workspace.mjs
// sweepExpired) deletes an artifact's row and file exactly when this holds, and the backup check (service-recovery-custody.mjs) excuses a
// missing file by the same condition, so the two cannot disagree. Parameters, in order: the time as ISO text (retention_until is compared as
// text), then the time in milliseconds twice (a W2 return promise and an input hold, both stored in milliseconds). The artifacts table is `x`.
export const EXPIRED_ARTIFACT_CONDITION = `x.retention_until IS NOT NULL AND x.retention_until<=?
      AND NOT EXISTS(SELECT 1 FROM assignments a JOIN claims held USING(request_id)
        WHERE a.request_id=x.request_id AND a.status='claimed' AND held.state='active')
      AND NOT EXISTS(SELECT 1 FROM w2_return_terminal t WHERE t.artifact_id=x.id AND t.expires_ms>?)
      AND NOT EXISTS(SELECT 1 FROM job_input_bindings h WHERE h.input_id=x.id AND h.hold_until_ms>?)`;

export const expiredArtifactParams = ms => [new Date(ms).toISOString(), ms, ms];
