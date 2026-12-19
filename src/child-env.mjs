// Purpose-specific child environment projections. Inputs come from the trusted
// parent or the separately authorized lent environment, never request fields.
const LOCALE = ['LANG','LANGUAGE','TZ','LC_ALL','LC_CTYPE','LC_NUMERIC','LC_TIME',
  'LC_COLLATE','LC_MONETARY','LC_MESSAGES','LC_PAPER','LC_NAME','LC_ADDRESS',
  'LC_TELEPHONE','LC_MEASUREMENT','LC_IDENTIFICATION'];
const USER_RUNTIME = ['PATH','HOME','USER','LOGNAME','SHELL','TERM','TMPDIR',...LOCALE];
const PROFILE = ['XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME',
  'XDG_CONFIG_DIRS','XDG_DATA_DIRS'];
const project=(env,keys)=>Object.fromEntries([...new Set(keys)]
  .filter(key=>Object.hasOwn(env,key)&&typeof env[key]==='string').map(key=>[key,env[key]]));

export const managerChildEnvironment = (env=process.env) =>
  project(env,[...USER_RUNTIME,'XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS']);
export const toolchainChildEnvironment = (env=process.env) =>
  project(env,[...USER_RUNTIME,...PROFILE,'DALAN_TOOL_PATH','DOT_BRIDGE_TOOL_PATH','MISE_TRUSTED_CONFIG_PATHS',
    'MISE_DATA_DIR','MISE_CONFIG_DIR','MISE_CACHE_DIR','MISE_STATE_DIR','RUSTUP_HOME','CARGO_HOME']);
export const hostStorageEnvironment = (env=process.env) =>
  ({...project(env,LOCALE),PATH:'/usr/bin:/bin'});
export const t3HelperEnvironment = (env=process.env) =>
  project(env,[...USER_RUNTIME,...PROFILE,'T3CODE_HOME','T3CODE_OTEL_SDK_DISABLED']);

export function lentCommandEnvironment(env,names=[]) {
  // The trusted launch descriptor records names only. Values still use
  // the existing owner-authorized EnvironmentFile and never ride in argv.
  const explicit=Array.isArray(names)?names.filter(name=>typeof name==='string'&&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)&&
    !/^(?:XDG_RUNTIME_DIR|DBUS_[A-Z0-9_]*|SYSTEMD_[A-Z0-9_]*|NOTIFY_SOCKET|LISTEN_(?:FDS|PID|FDNAMES))$/.test(name)):[];
  return project(env,[...USER_RUNTIME,'XDG_CONFIG_DIRS','XDG_DATA_DIRS','DALAN_RUN_OUT','DALAN_RUN_ID',...explicit]);
}
