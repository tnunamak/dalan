import fs from 'node:fs';
import os from 'node:os';
import { defaultPath } from './paths.mjs';

const glob = pattern => new RegExp(`^${pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
export function configuredOwners(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const owners = value.split(',').map(owner => owner.trim().toLowerCase());
  if (owners.some(owner => !/^[a-z0-9_.-]+$/.test(owner))) return null;
  return owners;
}
export function buildRepositoryPolicy(repo, env) {
  const owners = configuredOwners(env.DALAN_ACP_BUILD_OWNERS || env.DOT_ACP_BUILD_OWNERS);
  if (!owners) return {reason:'[dot-build] refused: DALAN_ACP_BUILD_OWNERS or DOT_ACP_BUILD_OWNERS must list authorized repository owners'};
  const name = String(repo || '').toLowerCase();
  if (!owners.includes(name.split('/')[0])) return {reason:`[dot-build] refused: ${repo} is outside the configured owner allowlist`};
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(env.DALAN_ACP_REPO_CONFIG || env.DOT_ACP_REPO_CONFIG || defaultPath(os.homedir(),'.config/dot-bridge/producer.json'), 'utf8')); }
  catch { return {reason:'[dot-build] refused: the repo exclusion config is unreadable'}; }
  const exclude = cfg?.repo_selection?.exclude, terms = cfg?.deny_path_terms;
  const malformed = {reason:'[dot-build] refused: the repo exclusion config is malformed'};
  const validTerms = value => Array.isArray(value) && value.every(x => typeof x === 'string' && x);
  // The shared legacy producer may contain unrelated settings, but the repo
  // selection object and deny-path key family belong to this reader.
  if (Object.keys(cfg?.repo_selection ?? {}).some(key => key !== 'exclude') ||
      Object.keys(cfg ?? {}).some(key => key.startsWith('deny_path_') && key !== 'deny_path_terms' && key !== 'deny_path_terms_by_repo') ||
      !validTerms(exclude) || !validTerms(terms)) return malformed;
  const byRepo = new Map();
  if (Object.hasOwn(cfg, 'deny_path_terms_by_repo')) {
    const configured = cfg.deny_path_terms_by_repo;
    if (configured === null || typeof configured !== 'object' || Array.isArray(configured)) return malformed;
    for (const [key, value] of Object.entries(configured)) {
      const normalized = key.toLowerCase();
      if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(normalized) || !validTerms(value) || byRepo.has(normalized)) return malformed;
      byRepo.set(normalized, value);
    }
  }
  if (exclude.some(g => glob(g).test(name))) return {reason:`[dot-build] refused: ${repo} is excluded by the repo exclusion config`};
  return {terms: byRepo.get(name) ?? terms};
}
// Older MCP installations without an explicit requester repo policy still rely
// on the bridge's worker policy. An explicitly configured policy fails closed.
export function requesterRepositoryAllowance(env=process.env) {
  const configured=['DALAN_ACP_BUILD_OWNERS','DOT_ACP_BUILD_OWNERS','DALAN_ACP_REPO_CONFIG','DOT_ACP_REPO_CONFIG']
    .some(key=>Object.hasOwn(env,key));
  return configured ? repo=>!buildRepositoryPolicy(repo,env).reason : undefined;
}
