import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPath } from './paths.mjs';
import { failure } from './prepared-node-modules.mjs';


// A check's companion repository is authorized by the owner's approved check plan, never by the repository under test.
// The plan names the companion's declaration file by repository, path and content digest. At check time the bridge reads
// that file as a Git blob at the job's pinned base commit and compares the digest of its raw bytes; any difference refuses
// the check before setup or any command runs. Design: docs/design/check-companion-inputs.md, v3 Amendment 3 item 2.
export const COMPANION_DIGEST_ALGORITHM = 'sha256-blob-bytes';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;
// The digest covers exactly the blob's bytes: not the working tree, not line-ending-normalized text, not `git hash-object` (which adds a header).
export const companionDigest = bytes => createHash('sha256').update(bytes).digest('hex');

export function normalizeCompanion(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('companion must be one object');
  const { repo, path: file, digest, ...rest } = value;
  if (Object.keys(rest).length) throw new Error('companion has an unknown field');
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new Error('companion.repo must be OWNER/REPO');
  if (typeof file !== 'string' || !file || file.startsWith('/') || file.includes('\0') || file.split('/').some(part => !part || part === '.' || part === '..'))
    throw new Error('companion.path must be a relative path inside the repository');
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw new Error(`companion.digest must be ${COMPANION_DIGEST_ALGORITHM} as 64 lowercase hex characters`);
  return { repo, path: file, digest };
}

// approved: the owner's companion entry (or null). A repository file's own `companion` is only a proposal: it never reaches a launch, because a check without an owner definition is refused before this point. readBlob(path) returns the bytes at the base commit, or null only when the path is absent; any other read failure is companion_read_unavailable, never missing.
export function verifyCompanionBinding({ approved, baseSha, readBlob }) {
  if (!approved) return null;
  let bytes;
  try { bytes = readBlob(approved.path); }
  catch (error) {
    if (error?.code === 'companion_read_unavailable') throw error;
    throw failure('companion_read_unavailable', `could not read the approved companion declaration ${approved.path} at the base commit (${error?.message ?? error}); no setup or command ran`);
  }
  if (bytes === null || bytes === undefined) throw failure('companion_declaration_missing', `the approved companion declaration ${approved.path} is not in the base commit; no setup or command ran`);
  const actual = companionDigest(bytes);
  if (actual !== approved.digest)
    throw failure('companion_digest_mismatch', `${approved.path} at the base commit does not match the owner-approved digest; approve the new digest before this check can run; no setup or command ran`);
  return { receipt: { repo: approved.repo, path: approved.path, digest: actual, algorithm: COMPANION_DIGEST_ALGORITHM, base_sha: baseSha }, bytes };
}

// The receipt names the approved plan and who vouches for it. Its plan_digest is the digest the owner's plan was frozen
// under: the fingerprint of the normalized check definition, which leaves first_party_build out (the same shape
// delegated-frozen-requirements normalizedDefinition hashes into frozen checkDigests), so a changed command or
// companion is a different plan but the build declaration alone is not. On the owner-verification leg the frozen
// checkDigests entry itself is passed in and named verbatim.
export const COMPANION_ISSUER = 'owner_host_check';
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
export const planDigest = spec => {
  const definition = spec && typeof spec === 'object' ? (({ first_party_build, ...rest }) => rest)(spec) : spec;
  return createHash('sha256').update(JSON.stringify(canonical(definition))).digest('hex');
};
export const companionReceipt = (receipt, spec, frozenDigest) => ({ plan_digest: /^[0-9a-f]{64}$/.test(frozenDigest ?? '') ? frozenDigest : planDigest(spec), base_sha: receipt.base_sha, path: receipt.path, digest: receipt.digest, issuer: COMPANION_ISSUER, repo: receipt.repo, algorithm: receipt.algorithm });

// Bridge-owned provenance, not runner text. An owner definition includes the
// normalized setup; a prepared environment's key names that setup's cached inputs/toolchain.
export function ownerCheckReceipt(spec,baseSha,{frozenDigest,prepared,companion}={}) {
  if(!spec?.argv||!(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).test(baseSha??''))return null;
  const definition=planDigest(spec);
  if(DIGEST.test(frozenDigest??'')&&frozenDigest!==definition)
    throw failure('verification_definition_changed','the owner check no longer matches its frozen definition; no setup or command ran');
  const setup=spec.setup?{
    state:prepared?.state??'not_prepared',digest:planDigest(spec.setup),
    ...(prepared?{environment_key:prepared.key}:{}),
  }:{state:'none'};
  return {plan_digest:definition,base_sha:baseSha,issuer:COMPANION_ISSUER,setup,...(companion?{companion}:{})};
}

// The two reader surfaces use one closed projection. Raw setup argv, local
// cache paths, unknown keys, or a companion attributed to another plan never pass it.
// One companion receipt, validated on its own: identity, issuer, algorithm, and
// the plan/base it claims when the caller can name them.
export function publicCompanionReceipt(value,{plan,base}={}) {
  if(!value||value.issuer!==COMPANION_ISSUER||!DIGEST.test(value.plan_digest??'')||
     !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.base_sha??'')||
     (plan!==undefined&&value.plan_digest!==plan)||(base!==undefined&&value.base_sha!==base)||
     value.algorithm!==COMPANION_DIGEST_ALGORITHM)return null;
  try {
    const identity=normalizeCompanion({repo:value.repo,path:value.path,digest:value.digest});
    return {...identity,plan_digest:value.plan_digest,base_sha:value.base_sha,issuer:COMPANION_ISSUER,algorithm:COMPANION_DIGEST_ALGORITHM};
  } catch {return null;}
}
export function publicOwnerCheckReceipt(value,{plan,base}={}) {
  // The expected base is required: without it a receipt minted for another base
  // would pass projection, so a caller that cannot name its base gets no receipt.
  if(!value||value.issuer!==COMPANION_ISSUER||!DIGEST.test(value.plan_digest??'')||
     !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.base_sha??'')||
     !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base??'')||value.base_sha!==base||
     (plan!==undefined&&value.plan_digest!==plan))return null;
  const {setup,companion,plan_digest,base_sha,issuer}=value;
  let prepared;
  if(setup?.state==='none')prepared={state:'none'};
  else if(setup?.state==='not_prepared'&&DIGEST.test(setup.digest??''))prepared={state:setup.state,digest:setup.digest};
  else if(['prepared','reused'].includes(setup?.state)&&DIGEST.test(setup.digest??'')&&
      /^[a-f0-9]{64}\/[a-f0-9]{64}$/.test(setup.environment_key??''))
    prepared={state:setup.state,digest:setup.digest,environment_key:setup.environment_key};
  else return null;
  let verified;
  if(companion!==undefined) {
    verified=publicCompanionReceipt(companion,{plan:plan_digest,base:base_sha});
    if(!verified)return null;
  }
  return {plan_digest,base_sha,issuer,setup:prepared,...(verified?{companion:verified}:{})};
}

// The verified bytes, frozen where a check can mount them read-only: one owner-owned file in a directory named by its digest.
// A file already there is used only if its bytes still hash to the name; anything else is replaced.
export const companionStore = ({ cacheDir } = {}) => path.resolve(cacheDir ?? defaultPath(os.homedir(), '.dot-bridge/companions'));
export function prepareCompanionFile({ bytes, digest, name, cacheDir }) {
  if (companionDigest(bytes) !== digest) throw failure('companion_digest_mismatch', 'the bytes to freeze do not match the approved digest');
  const base = path.basename(name).replace(/[^A-Za-z0-9._-]/g, '_') || 'companion';
  const dir = path.join(companionStore({ cacheDir }), `${digest}.${base}`), file = path.join(dir, base);
  const intactAt = candidate => { try { const st = fs.lstatSync(candidate); return st.isFile() && st.uid === process.getuid() && (st.mode & 0o222) === 0 && companionDigest(fs.readFileSync(candidate)) === digest; } catch { return false; } };
  const intact = () => intactAt(file);
  if (!intact()) {
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    fs.chmodSync(path.dirname(dir), 0o700);
    // Build the directory privately and rename it into place, so a concurrent check never sees or removes a half-written one.
    const stage = fs.mkdtempSync(path.join(path.dirname(dir), `.stage-${process.pid}-`));
    fs.writeFileSync(path.join(stage, base), bytes, { mode: 0o400, flag: 'wx' });
    fs.chmodSync(stage, 0o500);
    const discardStage = () => { try { fs.chmodSync(stage, 0o700); } catch {} fs.rmSync(stage, { recursive: true, force: true }); };
    try {
      // A concurrent freeze may have installed a valid directory while we staged; never remove an intact one.
      // Rename is no-clobber for a non-empty destination, so try it first and only move aside a directory that
      // still fails validation on a fresh check immediately before replacing it.
      for (let attempt = 0; ; attempt++) {
        if (intact()) { discardStage(); break; }
        try { fs.renameSync(stage, dir); break; }
        catch (error) {
          if (intact()) { discardStage(); break; }
          if (!fs.existsSync(dir) || attempt >= 2) throw error;
          const old = `${dir}.replaced-${process.pid}-${Date.now()}-${attempt}`;
          try { fs.renameSync(dir, old); } catch { if (intact()) { discardStage(); break; } if (attempt >= 2) throw error; continue; }
          if (intactAt(path.join(old, base))) {
            // It became intact between our check and the rename: put it back rather than deleting a mountable file.
            try { fs.renameSync(old, dir); } catch { /* another directory is in place; validated below */ }
            if (intact()) { discardStage(); if (fs.existsSync(old)) { fs.chmodSync(old, 0o700); fs.rmSync(old, { recursive: true, force: true }); } break; }
            if (attempt >= 2) throw error;
            continue;
          }
          fs.chmodSync(old, 0o700); fs.rmSync(old, { recursive: true, force: true });
        }
      }
    } catch (error) { discardStage(); if (!intact()) throw error; }
    if (!intact()) throw failure('dependencies_invalid', 'the frozen companion file failed validation');
  }
  return { hostPath: file, sandboxPath: `/companions/${base}` };
}
