import { spawnSync } from 'node:child_process';

// Environment for the bridge's own git calls on mirrors and workspaces. They run outside the check sandbox, so neither the host's
// git configuration nor repository content may choose code for them to run: no system or global config (hooks via core.hooksPath,
// filter and LFS drivers, fsmonitor, external diff, url rewrites), no system attributes, and hooks and fsmonitor are off even if a
// repository-level config names them. Inherited GIT_* variables (GIT_CONFIG_PARAMETERS from a parent `git -c`, GIT_EXTERNAL_DIFF,
// GIT_DIR, ...) are dropped, except the two the bridge sets itself for private-repository fetches. Environment-supplied config outranks
// every config file. Mirror-local config is bridge-owned: the bridge creates it, and neither a worker nor the check sandbox can reach it.
// Git reads $XDG_CONFIG_HOME/git/ignore and git/attributes (default <config>/git/) even with no global config file, so both are
// pointed at /dev/null: a host ignore pattern such as CLAUDE.md must not drop a worker-written file from the patch.
const kept=new Set(['GIT_ASKPASS','GIT_TERMINAL_PROMPT']);
export function gitEnv(base=process.env) {
  const env=Object.fromEntries(Object.entries(base).filter(([key])=>!key.startsWith('GIT_')||kept.has(key)));
  return {...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ATTR_NOSYSTEM:'1',
    GIT_SSH_COMMAND:'/usr/bin/ssh',
    GIT_CONFIG_COUNT:'4',GIT_CONFIG_KEY_0:'core.hooksPath',GIT_CONFIG_VALUE_0:'/dev/null',GIT_CONFIG_KEY_1:'core.fsmonitor',GIT_CONFIG_VALUE_1:'false',
    GIT_CONFIG_KEY_2:'core.excludesFile',GIT_CONFIG_VALUE_2:'/dev/null',GIT_CONFIG_KEY_3:'core.attributesFile',GIT_CONFIG_VALUE_3:'/dev/null',
  };
}

// Git attributes are repository data, while filter commands live in local config.
// Replace every configured command with a fixed utility before index operations.
export function gitEnvWithoutFilters(repo, base=process.env) {
  const env=base.GIT_CONFIG_NOSYSTEM==='1'&&base.GIT_CONFIG_GLOBAL==='/dev/null'?{...base}:gitEnv(base);
  const result=spawnSync('git',['-C',repo,'config','--null','--get-regexp','^filter\\..*\\.(smudge|clean|process)$'],
    {encoding:'utf8',timeout:10000,maxBuffer:1024*1024,env});
  if(result.error||result.status!==0&&!(result.status===1&&!result.stdout&&!result.stderr))
    throw new Error(`could not inspect Git filter configuration: ${(result.stderr||result.error?.message||'').trim().slice(0,500)}`);
  if(result.status===1)return env;
  const keys=[...new Set(result.stdout.split('\0').filter(Boolean).map(entry=>{
    const separator=entry.indexOf('\n');
    if(separator<1)throw new Error('could not parse Git filter configuration');
    return entry.slice(0,separator);
  }))];
  const first=Number(env.GIT_CONFIG_COUNT);
  if(!Number.isInteger(first)||first<0||first+keys.length>256)throw new Error('too many Git filter settings to disable safely');
  const isolated={...env,GIT_CONFIG_COUNT:String(first+keys.length)};
  keys.forEach((key,index)=>{
    const slot=first+index;
    isolated[`GIT_CONFIG_KEY_${slot}`]=key;
    isolated[`GIT_CONFIG_VALUE_${slot}`]='/usr/bin/cat';
  });
  return isolated;
}
