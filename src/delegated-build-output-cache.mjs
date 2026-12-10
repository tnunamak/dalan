import { createHash } from 'node:crypto';

const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9_.@\/-]{1,200}$/.test(value);

/**
 * First-party output identity, not a replacement for a prepared dependency
 * store key. Everything comes from a trusted bridge receipt, not a brief.
 * source_tree_sha256 identifies the entire raw candidate (including source,
 * workspace manifests, generator inputs and build config). dependency_sha256
 * binds lock + actual dependency tree; recipe_sha256 binds exact authorized
 * command and output declaration; toolchain_sha256 binds binaries/platform;
 * environment_sha256 binds any remaining allowed input outside the tree.
 * A nondeterministic/unmodelled external input must not be assigned a key.
 */
export function firstPartyBuildKey({
  repository, package_id, source_tree_sha256, dependency_sha256, recipe_sha256,
  toolchain_sha256, environment_sha256
} = {}) {
  if (!id(repository) || !id(package_id) ||
      ![source_tree_sha256,dependency_sha256,recipe_sha256,toolchain_sha256,environment_sha256].every(fingerprint))
    return null;
  return createHash('sha256').update(JSON.stringify(['dalan-first-party-v1',repository,package_id,
    source_tree_sha256,dependency_sha256,recipe_sha256,toolchain_sha256,environment_sha256])).digest('hex');
}

const checkedArtifact = value => value && id(value.artifact_id) && fingerprint(value.sha256)
  ? Object.freeze({artifact_id:value.artifact_id,sha256:value.sha256}) : null;

/**
 * Bounded per-verifier cache of bridge-sealed outputs. No worker-provided
 * stores or prepared node_modules are read or written here. The adapter
 * builds in a clean candidate checkout with registered code, publishes to a
 * bridge-owned artifact store, and rechecks the artifact before mounting it.
 * With no complete identity or proof, do not offer any reused output.
 */
export function createFirstPartyBuildCache({buildAndSeal, verifyArtifact, maxEntries=64} = {}) {
  if (typeof buildAndSeal!=='function'||typeof verifyArtifact!=='function'||
    !Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>512) throw new TypeError('invalid first-party output cache');
  const cache = new Map();
  const active = new Map();
  const usable = async artifact => {
    try { return await verifyArtifact(artifact) === true; } catch { return false; }
  };
  return async function preparedBuildOutput(inputs) {
    const key=firstPartyBuildKey(inputs);
    if (!key) return {state:'not_run',reason:'first_party_build_inputs_unverified'};
    let op=active.get(key);
    if (op) {
      await op;
      const observed=cache.get(key);
      return observed&&await usable(observed) ? {state:'reused',key,artifact:observed} :
        {state:'not_run',reason:'first_party_output_not_verified'};
    }
    const frozen=Object.freeze({...inputs});
    op=Promise.resolve().then(async()=>{
      const existing=cache.get(key);
      if (existing&&await usable(existing)) {
        cache.delete(key);cache.set(key,existing);
        return {state:'reused',key,artifact:existing};
      }
      cache.delete(key);
      let artifact=null;
      try { artifact=checkedArtifact(await buildAndSeal({key,inputs:frozen})); } catch { /* preserve nonpass */ }
      if (!artifact||!await usable(artifact)) return {state:'not_run',reason:'first_party_output_not_verified'};
      cache.set(key,artifact);
      if(cache.size>maxEntries) cache.delete(cache.keys().next().value);
      return {state:'rebuilt',key,artifact};
    });
    active.set(key,op);
    try { return await op; } finally { active.delete(key); }
  };
}
