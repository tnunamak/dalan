import { createHash } from 'node:crypto';

const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9_.@\/-]{1,200}$/.test(value);

// Consumed only by the trusted owner check loader.
export function normalizeFirstPartyBuild(recipe) {
  const fail=()=>{throw new Error('invalid first_party_build');};
  if(!recipe||typeof recipe!=='object'||!Array.isArray(recipe.argv)||!recipe.argv.length||
    !Array.from(recipe.argv).every((arg,i)=>typeof arg==='string'&&!arg.includes('\0')&&(i!==0||arg.trim()))||
    !Array.isArray(recipe.output_paths)||!recipe.output_paths.length||recipe.output_paths.length>32)
    return fail();
  const paths=recipe.output_paths;
  const valid=value=>typeof value==='string'&&value.length<=240&&
    value.split('/').length>=2&&value.split('/').every(part=>/^[A-Za-z0-9_.-]+$/.test(part)&&
      !['.','..','.git','node_modules'].includes(part));
  if(!Array.from(paths).every(valid)||new Set(paths).size!==paths.length) return fail();
  return {argv:[...recipe.argv],output_paths:[...paths].sort()};
}

const INPUTS=Object.freeze(['repository','package_id','source_tree_sha256','dependency_sha256',
  'recipe_sha256','toolchain_sha256','environment_sha256']);
function freezeInputs(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)) return null;
  try {
    return Object.freeze(Object.fromEntries(INPUTS.map(field=>[
      field,Object.getOwnPropertyDescriptor(value,field)?.value
    ])));
  } catch { return null; }
}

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
export function firstPartyBuildKey(inputs) {
  const frozen=freezeInputs(inputs);
  if(!frozen) return null;
  const {repository,package_id,source_tree_sha256,dependency_sha256,recipe_sha256,
    toolchain_sha256,environment_sha256}=frozen;
  if (!id(repository) || !id(package_id) ||
      ![source_tree_sha256,dependency_sha256,recipe_sha256,toolchain_sha256,environment_sha256].every(fingerprint))
    return null;
  return createHash('sha256').update(JSON.stringify(['dalan-first-party-v1',...INPUTS.map(k=>frozen[k])])).digest('hex');
}

const artifactId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(value);
const checkedArtifact = (value,key) => value && artifactId(value.artifact_id) &&
  value.build_key===key && fingerprint(value.sha256)
  ? Object.freeze({artifact_id:value.artifact_id,sha256:value.sha256,build_key:value.build_key}) : null;

/**
 * Bounded per-verifier cache of bridge-sealed outputs. No worker-provided
 * stores or prepared node_modules are read or written here. The adapter
 * builds in a clean candidate checkout with registered code, publishes to a
 * bridge-owned artifact store, and rechecks the artifact before mounting it.
 * With no complete identity or proof, do not offer any reused output.
 */
export function createFirstPartyBuildCache({verifyInputs, buildAndSeal, verifyArtifact, maxEntries=64} = {}) {
  if (typeof verifyInputs!=='function'||typeof buildAndSeal!=='function'||typeof verifyArtifact!=='function'||
    !Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>512) throw new TypeError('invalid first-party output cache');
  const cache = new Map();
  const active = new Map();
  const usable = async (artifact,context) => {
    try { return await verifyArtifact(artifact,context) === true; } catch { return false; }
  };
  return async function preparedBuildOutput(inputs) {
    const frozen=freezeInputs(inputs);
    const key=firstPartyBuildKey(frozen);
    if (!key) return {state:'not_run',reason:'first_party_build_inputs_unverified'};
    const context=Object.freeze({key,inputs:frozen});
    try {
      if (await verifyInputs(context)!==true) return {state:'not_run',reason:'first_party_build_inputs_unverified'};
    } catch { return {state:'not_run',reason:'first_party_build_inputs_unverified'}; }
    let op=active.get(key);
    if (op) {
      await op;
      const observed=cache.get(key);
      return observed&&await usable(observed,context) ? {state:'reused',key,artifact:observed} :
        {state:'not_run',reason:'first_party_output_not_verified'};
    }
    op=Promise.resolve().then(async()=>{
      const existing=cache.get(key);
      if (existing&&await usable(existing,context)) {
        cache.delete(key);cache.set(key,existing);if(cache.size>maxEntries)cache.delete(cache.keys().next().value);
        return {state:'reused',key,artifact:existing};
      }
      cache.delete(key);
      let artifact=null;
      try { artifact=checkedArtifact(await buildAndSeal(context),key); } catch { /* preserve nonpass */ }
      if (!artifact||!await usable(artifact,context)) return {state:'not_run',reason:'first_party_output_not_verified'};
      cache.set(key,artifact);
      if(cache.size>maxEntries) cache.delete(cache.keys().next().value);
      return {state:'rebuilt',key,artifact};
    });
    active.set(key,op);
    try { return await op; } finally { active.delete(key); }
  };
}
