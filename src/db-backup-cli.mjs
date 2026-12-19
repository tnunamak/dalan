// The words and option rules of `dalan backup` and `dalan restore`. The caller supplies the paths and the running-service probe.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupDatabase, completeBackupHeader, listCopies, previewCompleteBackup, restoreDatabase } from './db-backup.mjs';
import { SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { unitName } from './service.mjs';
import { witnessInsideHome, witnessRootFor } from './restore-witness.mjs';

const usage = {
  backup: 'usage: dalan backup [--out FILE] [--json]',
  restore: 'usage: dalan restore --list [--dir DIR] [--json] | dalan restore FILE [--yes] [--json] | dalan restore FILE --archive OUT [--json]',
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
export function dbBackupCommand(command, args, { dbFile, configRoot, bridgeHome, json, isRunning, witnessRoot = null }) {
  if (command === 'backup') {
    const opts = parse('backup', args, { flags: ['--json'], values: ['--out'] });
    if (opts.positional.length) throw new Error(usage.backup);
    const chosenWitness = witnessRoot ?? witnessRootFor(bridgeHome, { adopt: true });
    const copy = backupDatabase(dbFile, { out: opts.values['--out'], witnessRoot: chosenWitness, configRoot });
    // A restore replaces the bridge home's data and config; a witness kept inside the home can be overwritten with them.
    const warnings = witnessInsideHome(chosenWitness, bridgeHome)
      ? [`Warning: the witness folder ${chosenWitness} is inside the bridge home ${bridgeHome}, where a restore can overwrite it. Point DALAN_WITNESS_DIR at a folder outside the home.`] : [];
    const note = `This is the bridge database only, encrypted to this bridge's storage key (bridge.db.secrets/storage.key). Keep that key backed up apart from the copy: the copy cannot be opened without it. Keys, receipts and artifacts are not in it; see docs/operations.md#backups for the full set. A witness checkpoint of this state was recorded in ${chosenWitness} (generation ${copy.witness_generation}); a restore needs it.`;
    return json ? { result: { ...copy, note, ...(warnings.length ? { warnings } : {}) }, plain: false }
      : { result: `backup written: ${copy.path}\nsize: ${copy.size} bytes (${mb(copy.size)})\nschema: ${copy.schema}${copy.created_by_release ? ` (made by Dalan ${copy.created_by_release})` : ''}\n${note}${warnings.map(line => `\n${line}`).join('')}`, plain: true };
  }
  const opts = parse('restore', args, { flags: ['--json', '--list', '--yes'], values: ['--dir', '--archive'] });
  if (opts.flags.has('--list')) {
    if (opts.positional.length || opts.flags.has('--yes') || opts.values['--archive']) throw new Error(usage.restore);
    const copies = listCopies(dbFile, SUPPORTED_SCHEMA_VERSION, { extraDirs: opts.values['--dir'] ? [path.resolve(opts.values['--dir'])] : [] });
    if (json) return { result: { supported_schema: SUPPORTED_SCHEMA_VERSION, copies }, plain: false };
    const lines = copies.map(copy => `${copy.openable ? 'ok  ' : 'NO  '} ${copy.at}  schema ${copy.schema ?? '?'}${copy.created_by_release ? ` (Dalan ${copy.created_by_release})` : ''}  ${mb(copy.size).padStart(9)}  ${copy.kind}${copy.encrypted ? ' (encrypted)' : ''}  ${copy.path}${copy.problem ? `  (${copy.problem})` : ''}`);
    return { result: copies.length ? [`This Dalan opens schema ${SUPPORTED_SCHEMA_VERSION} and older. Newest first; "ok" means this Dalan can open the schema; restore also checks integrity. Restore with: dalan restore FILE`, ...lines].join('\n')
      : `no pre-upgrade copies or backups beside ${dbFile}. Make one with: dalan backup`, plain: true };
  }
  if (opts.positional.length !== 1 || opts.values['--dir'] || (opts.values['--archive'] && opts.flags.has('--yes'))) throw new Error(usage.restore);
  const yes = opts.flags.has('--yes');
  const target = fs.existsSync(opts.positional[0]) ? opts.positional[0] : path.join(path.dirname(dbFile), opts.positional[0]);
  if(completeBackupHeader(target)){
    if(yes||opts.values['--archive'])throw Object.assign(
      new Error('complete-set backups can be checked, not installed or extracted by this release; nothing was changed'),
      {code:'restore_complete_set_preview_only'});
    const result=previewCompleteBackup(dbFile,target);
    if(!result)throw Object.assign(new Error('backup changed during preview; nothing was changed'),{code:'restore_unreadable'});
    if(!result.verified)throw Object.assign(new Error('complete-set backup check failed: '+result.problems.map(problem=>
      [problem.store,problem.member,problem.reason].filter(Boolean).join(': ')).join('; ')+'; nothing was changed'),
      {code:'restore_complete_set_invalid',problems:result.problems});
    if(json)return {result,plain:false};
    return {result:[
      'Complete-set backup: '+result.backup.path,
      ...result.stores.map(store=>store.name+': '+store.files+' file(s) checked'),
      'All recorded member digests match. Preview only: restore authority, live history and installation compatibility were not checked. Nothing was changed.',
    ].join('\n'),plain:true};
  }
  const cmds = serviceCommands(bridgeHome);
  const plan = restoreDatabase(dbFile, target, { supported: SUPPORTED_SCHEMA_VERSION, apply: yes, archive: opts.values['--archive'] ?? null, isRunning, stopHelp: cmds.stop, startHelp: cmds.start, configRoot, witnessRoot: witnessRoot ?? witnessRootFor(bridgeHome, { dbFile }) });
  const witnessLimit = 'This single-location witness detects a missing newest checkpoint when its signed head remains, but cannot detect a rollback of the whole witness folder.';
  if (json) return { result: { ...plan, limits: [witnessLimit] }, plain: false };
  if (plan.archived) return { result: `archive written: ${plan.archived} (read-only)\nschema ${plan.backup.schema}, ${plan.backup.jobs} jobs${plan.backup.encrypted ? ', opened from an encrypted copy' : ''}. It is not the current database and carries no authority; nothing in the bridge home changed.`, plain: true };
  const lost = plan.jobs_not_in_backup;
  const lostLine = lost === null ? 'Jobs made after the backup cannot be counted here; they are not in the restored copy.'
    : lost === 0 ? 'No job in the current database is newer than the backup.'
    : `${lost} job${lost === 1 ? '' : 's'} in the current database ${lost === 1 ? 'is' : 'are'} newer than the backup and will not be in the restored copy. They stay in the kept database file.`;
  const lines = [
    `${yes ? 'Restored' : 'Plan: restore'} ${plan.backup.path} (schema ${plan.backup.schema}, ${plan.backup.jobs} jobs, ${mb(plan.backup.size)})`,
    plan.current ? `current database: ${plan.current.path} (${plan.current.jobs ?? '?'} jobs)` : 'current database: none',
    lostLine,
    plan.witness.ok ? `witness: checkpoint generation ${plan.witness.generation} (${plan.witness.at}) matches this copy and the covered live history.` : `witness: NOT OK. ${plan.witness.message}`,
    witnessLimit,
    'Only the bridge database changes; keys, receipts, artifacts and the delivery-acknowledgment ledger are left as they are.',
  ];
  if (!yes) lines.push(...(plan.witness.ok ? [`Nothing was changed. The service must be stopped first. ${cmds.stop}`, 'To go ahead, run the same command with --yes.'] : ['Nothing was changed, and --yes would refuse the same way.']));
  else {
    lines.push(plan.moved_aside ? `The database it replaced is kept at ${plan.moved_aside} (and its -wal/-shm files). Delete it yourself when you no longer need it.` : 'There was no database to move aside.');
    if (plan.restore_qualification) lines.push(`restore qualification: ${plan.restore_qualification.status} (witness generation ${plan.restore_qualification.witness_generation})`);
    if (plan.restore_check) lines.push(`restore-check (run on the copy before it replaced anything): ok ${plan.restore_check.output}`);
    lines.push(cmds.start);
  }
  return { result: lines.join('\n'), plain: true };
}
