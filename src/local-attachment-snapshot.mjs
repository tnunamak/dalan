import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { captureLocalAttachment } from './local-attachment-capture.mjs';
import { verifyLocalAttachmentResult } from './local-attachment-owner-verify.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => /^[a-f0-9]{64}$/.test(value ?? '');
const fail = code => { throw Object.assign(new Error(code), {code}); };
const maxPatch = 4 * 1024 * 1024;
const fields = ['relationship_side', 'principal', 'route', 'adapter_binding', 'address'];
function exactRecipient(value) {
  if (!value || !fields.every(k => typeof value[k] === 'string' &&
    value[k].length > 0 && value[k].length <= 512 && !/[\x00-\x1f\x7f]/.test(value[k]))) {
    fail('attachment_recipient_unavailable');
  }
  return Object.fromEntries(fields.map(k => [k, value[k]]));
}

// This seam is not a transport or authentication endpoint. The owner supplies
// synchronous trusted adapters; writes run in the same transaction as authority.
// putArtifact must stage a sealed artifact in that transaction, not deliver bytes.
export function localAttachmentSnapshots({db, authority, now, resolveRecipient, hasConsent, putArtifact, getArtifact}) {
  if ([now, resolveRecipient, hasConsent, putArtifact, getArtifact,
    authority?.assertOwner, authority?.assertLiveWorker].some(f => typeof f !== 'function')) {
    fail('attachment_snapshot_adapters_unavailable');
  }
  function clock() {
    const n = now();
    if (!Number.isSafeInteger(n) || n < 0) fail('attachment_clock_unavailable');
    return n;
  }
  function check(intent, context) {
    if (clock() >= intent.expires_at) fail('attachment_input_expired');
    const resolved = exactRecipient(resolveRecipient(context));
    if (canonicalJson(resolved) !== canonicalJson(intent.recipient)) fail('attachment_audience_mismatch');
    if (hasConsent(intent, context) !== true) fail('attachment_consent_unavailable');
    return resolved;
  }
  function tx() {
    if (!db.isTransaction) fail('transaction_required');
  }
  function intentFor(work, recipient, manifest_sha256, patch_sha256, expires_at) {
    if (typeof work !== 'string' || !work || !digest(manifest_sha256) ||
        !digest(patch_sha256) || !Number.isSafeInteger(expires_at)) fail('attachment_invalid_snapshot');
    return {work, recipient: exactRecipient(recipient), manifest_sha256, patch_sha256, expires_at};
  }
  function proof(checkout, manifest, intent, patch, delta, deltaBase, outputTree) {
    return verifyLocalAttachmentResult({
      checkout, repo: manifest.repo, manifest, manifestSha256: intent.manifest_sha256,
      sealedPatch: patch, expectedInputTree: manifest.input_tree, outputDelta: delta,
      deltaBase, expectedOutputTree: outputTree, expiresAtMs: intent.expires_at, now: clock,
    });
  }
  function seal({owner, work, checkout, repo, publishedBase, paths, policy, approval}) {
    tx();
    const intent = intentFor(work, approval?.recipient, approval?.manifest_sha256,
      approval?.patch_sha256, approval?.expires_at);
    authority.assertOwner(work, owner);
    const context = {work, actor: owner, operation: 'seal'};
    check(intent, context);
    const captureApproved = () => {
      const selected = captureLocalAttachment({checkout, repo, publishedBase, paths, policy});
      if (selected.manifest_sha256 !== intent.manifest_sha256 ||
          selected.manifest.patch_sha256 !== intent.patch_sha256) fail('attachment_snapshot_changed');
      return selected;
    };
    const {manifest, patch, manifest_sha256} = captureApproved();
    check(intent, context);
    const prior = db.prepare('SELECT binding FROM local_attachment_bindings WHERE work=?').get(work);
    const artifact_id = prior ? JSON.parse(prior.binding).artifact_id :
      putArtifact({work, manifest, bytes: Buffer.from(patch), ...intent});
    captureApproved();
    check(intent, context);
    const sealed = authority.seal({work, capability: owner, recipient: intent.recipient, repo,
      published_base: manifest.published_base, published_tree: manifest.published_tree,
      input_tree: manifest.input_tree, artifact_id, expires_at: intent.expires_at,
      manifest_sha256, patch_sha256: intent.patch_sha256});
    check(intent, context);
    return {...sealed, input_tree: manifest.input_tree, omitted: manifest.omissions};
  }
  function authorizeRead({work, actor, claim_id, epoch}) {
    tx();
    const row=db.prepare('SELECT identity,binding FROM local_attachment_bindings WHERE work=?').get(work);
    if(!row)fail('attachment_missing');
    const binding=JSON.parse(row.binding);
    const context={work,actor,claim_id,epoch,operation:'read'};
    const intent=intentFor(work,binding.recipient,binding.manifest_sha256,binding.patch_sha256,binding.expires_at);
    const recipient=check(intent,context);
    const current=authority.admit({work,recipient});
    authority.assertLiveWorker({work,recipient,claim_id,epoch});
    return current;
  }
  function read({work, actor, claim_id, epoch}) {
    tx();
    // Never use the request's own recipient label as authentication.
    const row = db.prepare('SELECT identity,binding FROM local_attachment_bindings WHERE work=?').get(work);
    if (!row) fail('attachment_missing');
    const b = JSON.parse(row.binding);
    const intent = intentFor(work, b.recipient, b.manifest_sha256, b.patch_sha256, b.expires_at);
    const context = {work, actor, claim_id, epoch, operation: 'read'};
    const recipient = check(intent, context);
    const {bytes, binding_sha256} = authority.read({work, recipient, claim_id, epoch});
    const artifact = getArtifact({work, artifact_id: b.artifact_id, mode: 'metadata'});
    const manifest = artifact?.manifest;
    if (artifact?.work !== work || artifact?.sealed !== true || !manifest ||
        hash(canonicalJson(manifest)) !== intent.manifest_sha256 ||
        manifest.input_tree !== b.input_tree || manifest.published_tree !== b.published_tree ||
        manifest.published_base !== b.published_base || manifest.repo !== b.repo ||
        manifest.patch_sha256 !== b.patch_sha256 || binding_sha256 !== row.identity ||
        bytes.length > maxPatch) fail('attachment_artifact_mismatch');
    // Final consent check after artifact adapters; a throw rolls back served bookkeeping.
    check(intent, context);
    authority.assertLiveWorker({work, recipient, claim_id, epoch});
    return {binding_sha256, manifest: JSON.parse(canonicalJson(manifest)), bytes};
  }
  // Owner-only reassembly/proof. The caller never becomes the worker's patch target.
  // A caller that changes after this proof still needs assertCallerUnchanged at apply time.
  function verify({work, owner, checkout, binding_sha256, outputDelta, deltaBase, outputTree}) {
    tx();
    const row = db.prepare('SELECT identity,binding FROM local_attachment_bindings WHERE work=?').get(work);
    if (!row || row.identity !== binding_sha256) fail('attachment_result_binding_mismatch');
    const b = JSON.parse(row.binding);
    const intent = intentFor(work, b.recipient, b.manifest_sha256, b.patch_sha256, b.expires_at);
    const context = {work, actor: owner, operation: 'verify'};
    check(intent, context);
    const retained = authority.reopen({work, capability: owner, includeBytes:true});
    if (retained.revoked_at !== null) fail('attachment_revoked');
    const artifact = getArtifact({work, artifact_id:b.artifact_id, mode:'metadata'});
    if (!artifact?.manifest || artifact.work !== work || artifact.sealed !== true ||
        !Buffer.isBuffer(retained.bytes) || deltaBase !== b.input_tree) fail('attachment_artifact_mismatch');
    const result = proof(checkout, artifact.manifest, intent, retained.bytes, outputDelta, deltaBase, outputTree);
    result.assertCallerUnchanged();
    check(intent, context);
    return {...result, assertCallerUnchanged() {
      result.assertCallerUnchanged();
      check(intent, context);
      if (authority.reopen({work, capability:owner}).revoked_at !== null) fail('attachment_revoked');
      return true;
    }};
  }
  return {seal, read, verify, authorizeRead};
}
