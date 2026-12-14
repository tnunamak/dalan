// The words and option rules of `dalan backup` and `dalan restore`. The caller supplies the paths and the running-service probe.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupDatabase, listCopies, restoreDatabase } from './db-backup.mjs';
import { SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { unitName } from './service.mjs';

const usage = {
  backup: 'usage: dalan backup [--out FILE] [--json]',
  restore: 'usage: dalan restore --list [--dir DIR] [--json] | dalan restore FILE [--yes] [--json]',
};
function parse(command, args, { flags, values }) {
  const out = { flags: new Set(), values: {}, positional: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags.includes(arg)) out.flags.add(arg);
    else if (values.includes(arg)) { if (args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(`${arg} needs a value; ${usage[command]}`); out.values[arg] = args[++i]; }
    else if (arg.startsWith('-')) throw new Error(`${command}: unknown option ${JSON.stringify(arg)}; ${usage[command]}`);
    else out.positional.push(arg);
  }
  return out;
}
const mb = bytes => bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;

// How to stop and start the service for this home, as exact commands when its unit file is found.
export function serviceCommands(bridgeHome, realHome = os.userInfo().homedir) {
  const unit = `${unitName(bridgeHome)}.service`;
  if (fs.existsSync(path.join(realHome, '.config/systemd/user', unit))) return { stop: `Stop it with: systemctl --user stop ${unit}.`, start: `Start it with: systemctl --user start ${unit}` };
  return { stop: 'Stop it the way you started it (for a service installed by `dalan service install`, `systemctl --user stop <unit>` on Linux; see docs/dalan-upgrade.md#go-back-to-an-earlier-version).', start: 'Start the service the way you stopped it, then check `dalan status`.' };
}

// Returns { result, plain }: plain text for people, an object for --json.
export function dbBackupCommand(command, args, { dbFile, configRoot, bridgeHome, json, isRunning }) {
  if (command === 'backup') {
    const opts = parse('backup', args, { flags: ['--json'], values: ['--out'] });
    if (opts.positional.length) throw new Error(usage.backup);
    const copy = backupDatabase(dbFile, { out: opts.values['--out'] });
    const note = 'This is the bridge database only. Keys, receipts and artifacts are not in it; see docs/operations.md#backups for the full set.';
    return json ? { result: { ...copy, note }, plain: false }
      : { result: `backup written: ${copy.path}\nsize: ${copy.size} bytes (${mb(copy.size)})\nschema: ${copy.schema}\n${note}`, plain: true };
  }
  const opts = parse('restore', args, { flags: ['--json', '--list', '--yes'], values: ['--dir'] });
  if (opts.flags.has('--list')) {
    if (opts.positional.length || opts.flags.has('--yes')) throw new Error(usage.restore);
    const copies = listCopies(dbFile, SUPPORTED_SCHEMA_VERSION, { extraDirs: opts.values['--dir'] ? [path.resolve(opts.values['--dir'])] : [] });
    if (json) return { result: { supported_schema: SUPPORTED_SCHEMA_VERSION, copies }, plain: false };
    const lines = copies.map(copy => `${copy.openable ? 'ok  ' : 'NO  '} ${copy.at}  schema ${copy.schema ?? '?'}  ${mb(copy.size).padStart(9)}  ${copy.kind}  ${copy.path}${copy.problem ? `  (${copy.problem})` : ''}`);
    return { result: copies.length ? [`This Dalan opens schema ${SUPPORTED_SCHEMA_VERSION} and older. Newest first; "ok" means this Dalan can open the schema; restore also checks integrity. Restore with: dalan restore FILE`, ...lines].join('\n')
      : `no pre-upgrade copies or backups beside ${dbFile}. Make one with: dalan backup`, plain: true };
  }
  if (opts.positional.length !== 1 || opts.values['--dir']) throw new Error(usage.restore);
  const yes = opts.flags.has('--yes'), cmds = serviceCommands(bridgeHome);
  const target = fs.existsSync(opts.positional[0]) ? opts.positional[0] : path.join(path.dirname(dbFile), opts.positional[0]);
  const plan = restoreDatabase(dbFile, target, { supported: SUPPORTED_SCHEMA_VERSION, apply: yes, isRunning, stopHelp: cmds.stop, startHelp: cmds.start, configRoot });
  if (plan.restore_check && !plan.restore_check.ok) process.exitCode = 1;
  if (json) return { result: plan, plain: false };
  const lost = plan.jobs_not_in_backup;
  const lostLine = lost === null ? 'Jobs made after the backup cannot be counted here; they are not in the restored copy.'
    : lost === 0 ? 'No job in the current database is newer than the backup.'
    : `${lost} job${lost === 1 ? '' : 's'} in the current database ${lost === 1 ? 'is' : 'are'} newer than the backup and will not be in the restored copy. They stay in the kept database file.`;
  const lines = [
    `${yes ? 'Restored' : 'Plan: restore'} ${plan.backup.path} (schema ${plan.backup.schema}, ${plan.backup.jobs} jobs, ${mb(plan.backup.size)})`,
    plan.current ? `current database: ${plan.current.path} (${plan.current.jobs ?? '?'} jobs)` : 'current database: none',
    lostLine,
    'Only the bridge database changes; keys, receipts, artifacts and the delivery-acknowledgment ledger are left as they are.',
  ];
  if (!yes) lines.push(`Nothing was changed. The service must be stopped first. ${cmds.stop}`, 'To go ahead, run the same command with --yes.');
  else {
    lines.push(plan.moved_aside ? `The database it replaced is kept at ${plan.moved_aside} (and its -wal/-shm files). Delete it yourself when you no longer need it.` : 'There was no database to move aside.');
    if (plan.restore_check) lines.push(plan.restore_check.ok ? `restore-check: ok ${plan.restore_check.output}` : `restore-check FAILED: ${plan.restore_check.output}\nThe copy is in place but the check above must be fixed before you start the service.`);
    lines.push(cmds.start);
  }
  return { result: lines.join('\n'), plain: true };
}
