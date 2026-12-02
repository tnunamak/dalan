import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [mode, root] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
const journal = JSON.parse(fs.readFileSync(path.join(root,'journal.json'),'utf8'));
const old = journal.old ?? journal.writer;
const home = old.home;
const roots = ['.config/dalan','.local/share/dalan','.local/state/dalan','.tmp/dalan','.dalan','resource-url'];
const data = path.join(home, config.data_dir);
const conf = path.join(home, config.config_dir);
const stat = file => {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const databases = [
  'bridge.db','delivery-acks.db','notify-sent.db','bridge.db.secrets/owner.sqlite',
].map(name=>path.join(data,name)).concat([
  'as.sqlite','as-owner.sqlite','workers-audit-checkpoint.sqlite',
].map(name=>path.join(conf,name)));
if (mode === 'holders') {
  const visible = databases.flatMap(file=>['','-wal','-shm','-journal'].map(suffix=>file+suffix))
    .filter(file=>stat(file)?.isFile());
  if (!visible.length) {
    console.log(JSON.stringify({event:'holder-observation',status:'no-targets'}));
  } else {
    const executable = config.test_parent && fs.existsSync(path.join(root,'private-test')) && config.test_lsof
      ? config.test_lsof : '/usr/bin/lsof';
    const result = spawnSync(executable,['-nP','-O','-t','+w','--',...visible],
      {encoding:'utf8',timeout:1500,killSignal:'SIGKILL'});
    const output = result.stdout ?? '';
    const pids = /^([1-9][0-9]*\n)*$/.test(output) ? output.trim().split('\n').filter(Boolean).map(Number) : null;
    console.log(JSON.stringify({event:'holder-observation',targets:visible.length,pids,status:result.status,
      signal:result.signal,error:result.error?.code,stderr:(result.stderr ?? '').slice(0,4096)}));
  }
  process.exit(0);
}

const runtime = config.releases.old;
const {defaultPath,workspaceRoot} = await import(pathToFileURL(path.join(runtime,'src/paths.mjs')));
const {adminSocketPath} = await import(pathToFileURL(path.join(runtime,'src/admin-socket.mjs')));
const logical = config.home;
if (fs.realpathSync(logical) !== home) throw new Error('OLD pointer and journal disagree');
const actual = [
  defaultPath(logical,'.config/dot-bridge'),
  defaultPath(logical,'.local/share/dot-bridge'),
  defaultPath(logical,'.local/state/dot-bridge'),
  workspaceRoot(logical),
];
if (actual.some((value,index)=>value!==path.join(logical,roots[index])) || adminSocketPath(actual[1])!==config.socket) {
  throw new Error('Effective Dalan roots or admin socket differ from configured production layout');
}
for (const key of ['DALAN_WORKERS_FILE','DOT_BRIDGE_WORKERS_FILE','DALAN_WORKSPACE_ROOT','DOT_BRIDGE_WORKSPACE_ROOT']) {
  if (process.env[key]) throw new Error('Path overrides require an explicit installation layout');
}
if (stat(path.join(home,'update-transaction.json'))) throw new Error('Stock updater has unfinished recovery');

// Shared stores require no copy-rate calibration or snapshot path. Backups qualify separately.
if(mode!=='preflight') throw new Error('shared-store controller does not copy data');
if(path.dirname(home)!==path.join(root,'generations')||fs.realpathSync(home)!==home)
  throw new Error('shared-store physical root differs');
console.log(JSON.stringify({event:'shared-store-preflight',home}));
