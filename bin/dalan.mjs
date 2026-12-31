#!/usr/bin/env node
// The static imports here must load on an old Node: a module that reaches node:sqlite makes Node 20 stop before this file runs.
// `dalan try` runs before the CLI loads: it picks its own trial home. For every other command, DALAN_HOME names the
// bridge home. Setting HOME here, after Node has started, keeps version-manager shims working.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeRefusalAsJson, unsupportedRuntime } from '../src/runtime-check.mjs';
import { contractDiscovery, workContractVersionRefusal } from '../src/contract-versions.mjs';
import { resolveHelp } from '../src/cli-help.mjs';
import { onlyThroughNpx } from '../src/cli-name.mjs';
import { INSIDE_JOB, refusedInsideJob } from '../src/inside-job.mjs';
// An explicit version fence is a leading global option, never part of a job brief or child tool payload.
const versionFlag='--work-contract-version';
if(process.argv[2]===versionFlag || process.argv[2]?.startsWith(versionFlag+'=')) {
  const separate=process.argv[2]===versionFlag;
  const raw=separate?process.argv[3]:process.argv[2].slice(versionFlag.length+1);
  const refusal=workContractVersionRefusal(typeof raw==='string'&&/^[1-9]\d*$/.test(raw)?Number(raw):null);
  if(refusal) {
    process.stderr.write((process.argv.includes('--json')?JSON.stringify(refusal):`dalan: ${refusal.error} ${refusal.fix}`)+'\n');
    process.exit(1);
  }
  process.argv.splice(2,separate?2:1);
}
const versionAsked = ['--version', '-v'].includes(process.argv[2]);
const printVersion = () => {
  const discovery = contractDiscovery();
  process.stdout.write(process.argv.slice(3).includes('--json') ? `${JSON.stringify(discovery)}\n` : `${discovery.version}\n`);
  process.exit(0);
};
// Before any import that needs Node 24 (node:sqlite): an unsupported Node or platform, or a Node without its
// SQLite builtin, gets one line, not a stack trace. The version is still printed there: somebody asks for it to
// report the problem. A status or doctor call that asks for JSON gets one local error object on stderr instead.
const unsupported = unsupportedRuntime();
if (unsupported && versionAsked) printVersion();
if (unsupported) {
  process.stderr.write(runtimeRefusalAsJson(process.argv.slice(2))
    ? `${JSON.stringify({ error: unsupported, kind: 'local' })}\n` : `dalan: ${unsupported}\n`);
  process.exit(1);
}
const { READ_API_COMMANDS, READ_API_SCHEMA_VERSION } = await import('../src/read-api.mjs');
const { followTarget, handOver } = await import('../src/follow-current.mjs');
const { readDefaultHome } = await import('../src/default-home.mjs');
// These local-only modes must not hand off to an installed program.
const localReadiness = process.argv[2] === 'doctor' && process.argv.slice(3).includes('--readiness');
const localUnitPreparation = process.argv[2] === 'service' && process.argv[3] === 'install'
  && process.argv.slice(4).some(flag=>flag==='--write-units-only'||flag==='--repair-restored-home');
// Follow the version the service runs, so the CLI and the service never drift. Then find the recorded home without DALAN_HOME.
let followed;
try { followed = localReadiness || localUnitPreparation ? null : followTarget({ ownBin: fileURLToPath(import.meta.url), argv: process.argv.slice(2) }); }
catch (error) {
  if (error?.code !== 'DALAN_CURRENT_UNAVAILABLE') throw error;
  process.stderr.write(`dalan: ${error.message}\n`);
  process.exit(1);
}
if (followed) handOver(followed);
else {
if (!process.env.DALAN_HOME && !['try', 'service', 'setup'].includes(process.argv[2])) { const recorded = readDefaultHome(); if (recorded) process.env.DALAN_HOME = recorded; }
if (versionAsked) printVersion();
// Help requests, no command and unknown commands are answered here, before the trial-home guard and the CLI load.
const help = resolveHelp(process.argv.slice(2), { freeTextCommandHelp: true });
if (help) {
  const pathHelp = help.code === 0 && (process.argv[2] === 'paths' ||
    (process.argv[2] === 'help' && process.argv[3] === 'paths'));
  const extra = pathHelp ? '\n  dalan paths --backup-inputs [--json]   List selected workers, journal, audit log and checkpoint locations.' : '';
  // Somebody who has Dalan through npx only gets help with commands that they can run. An error may repeat the user's words.
  const own = help.code === 0 && onlyThroughNpx(process.argv[1]) ? (await import('../src/connect-cli.mjs')).ownCommands : text => text;
  (help.stream === 'stdout' ? process.stdout : process.stderr).write(own(`${help.text}${extra}\n`));
  process.exitCode = help.code;
} else if (refusedInsideJob(process.argv.slice(2))) {
  process.stderr.write(process.argv.includes('--json') ? `${JSON.stringify(INSIDE_JOB)}\n` : `dalan: ${INSIDE_JOB.error}\n`);
  process.exitCode = 1;
} else if (process.argv[2] === 'paths' && process.argv.slice(3).includes('--backup-inputs')) {
  const args = process.argv.slice(3);
  if (new Set(args).size !== args.length || args.some(arg => arg !== '--backup-inputs' && arg !== '--json')) {
    process.stderr.write('usage: dalan paths --backup-inputs [--json]\n');
    process.exitCode = 1;
  } else {
    const { backupInputPaths } = await import('../src/paths.mjs');
    const home = process.env.DALAN_HOME || os.homedir();
    console.log(JSON.stringify(backupInputPaths(home)));
  }
} else if (localReadiness) {
  const args = process.argv.slice(3), json = args.includes('--json');
  if (new Set(args).size !== args.length || args.some(arg => arg !== '--readiness' && arg !== '--json')) {
    const error = 'doctor --readiness only accepts --json and cannot be combined with other modes';
    process.stderr.write((json ? JSON.stringify({ error, kind: 'local' }) : `dalan: ${error}`) + '\n');
    process.exitCode = 1;
  } else {
    const { readServiceReadiness, formatServiceReadiness, withHomeStorage } = await import('../src/service-readiness.mjs');
    const selected = process.env.DALAN_HOME ? path.resolve(process.env.DALAN_HOME) : null;
    const report = withHomeStorage(readServiceReadiness(selected), selected);
    console.log(json ? JSON.stringify(report) : formatServiceReadiness(report));
  }
} else if (process.argv[2] === 'listen' && process.argv[3] === '--claude-hook' && process.argv.length === 5) {
  // Private handshake with the plugin. Only the small shell remains while Claude Code is idle.
  try {
    const { prepareClaudeHook } = await import('../src/agent-doors.mjs');
    const pipe = await prepareClaudeHook(process.env, Number(process.argv[4]), JSON.parse(fs.readFileSync(0, 'utf8')));
    if (pipe) console.log(pipe);
  } catch { /* a missing bridge must never hold up a turn */ }
} else if (process.argv[2] === 'mcp') {
  // stdout is the protocol channel: nothing else may print to it. The tools run the CLI, which applies the DALAN_HOME rules.
  try {
    const args = process.argv.slice(3);
    let clientProfile;
    if (args.length) {
      if (args.length !== 2 || args[0] !== '--client') throw new Error('usage: dalan mcp [--client NAME]');
      clientProfile = (await import('../src/requester-client-profile.mjs')).requesterClientProfile(args[1]);
    }
    await (await import('../src/mcp-stdio.mjs')).main({clientProfile});
  } catch (error) {
    process.stderr.write(`dalan: ${error.message}\n`);
    process.exitCode = 1;
  }
} else if (process.argv[2] === 'setup') {
  await (await import('../src/setup.mjs')).main(process.argv.slice(3));
} else if (process.argv[2] === 'service') {
  const automaticRecovery = process.argv[3] === 'recover' && process.argv.slice(4).includes('--quiet');
  const { RECOVERY_HELD_EXIT, RECOVERY_FAILED_EXIT } = await import('../src/service-recovery-exit.mjs');
  try {
    const result = await (await import('../src/service.mjs')).serviceMain(process.argv.slice(3));
    if (automaticRecovery && result?.outcome === 'held') process.exitCode = RECOVERY_HELD_EXIT;
    if (process.argv[3] === 'update' && !process.argv.slice(4).includes('--help')) {
      // Only a confirmed update or an unchanged current release is success.
      // A check reports availability without promising a switch.
      const outcomes = process.argv.slice(4).includes('--check')
        ? ['up_to_date', 'update_available'] : ['up_to_date', 'updated'];
      if (!outcomes.includes(result?.outcome)) process.exitCode = 1;
    }
  }
  catch (error) {
    const { explainRouteError } = await import('../src/gozar-routes.mjs');
    const { fix } = explainRouteError(error);
    const { ownCommands } = await import('../src/connect-cli.mjs');
    const { plainDiskFull } = await import('../src/disk-full.mjs');
    process.stderr.write(process.argv.slice(4).includes('--json') ? `${JSON.stringify({ error: plainDiskFull(error.message), kind: 'local', ...(fix ? { fix: [fix] } : {}) })}\n`
      : ownCommands(`dalan: service: ${plainDiskFull(error.message)}\n${fix ? `Next: ${fix}\n` : ''}`));
    process.exitCode = automaticRecovery ? RECOVERY_FAILED_EXIT : 1;
  }
} else if (process.argv[2] === 'try') {
  await (await import('../src/try.mjs')).main();
} else {
  const command = process.argv[2];
  // Only needed to point at the trial bridge when DALAN_HOME is unset; os.homedir() throws when
  // HOME is unset and the uid has no passwd entry (the installation runner starts resume-run so).
  let trial = null;
  if (!process.env.DALAN_HOME) { try { trial = path.join(os.homedir(), '.local/share/dalan-trial'); } catch {} }
  // doctor is exempt: it diagnoses a missing bridge home and reports it as a finding.
  if (trial && command && !['help', '--help', '-h', 'paths', 'doctor'].includes(command) && fs.existsSync(path.join(trial, '.dalan-trial'))) {
    const message = `DALAN_HOME is not set, so "dalan ${command}" does not know which bridge home to use. To use the trial bridge, run this, then run the command again:\n  export DALAN_HOME='${trial.replaceAll("'", "'\\''")}'`;
    const error = { error: message, kind: 'local' };
    const payload = READ_API_COMMANDS.includes(command) ? { schema_version: READ_API_SCHEMA_VERSION, ...error } : error;
    process.stderr.write(process.argv.includes('--json') ? `${JSON.stringify(payload)}\n` : `dalan: ${message}\n`);
    process.exit(1);
  }
  // Keep the caller's own HOME: a Claude Code session started without CLAUDE_CONFIG_DIR keeps its transcripts under it,
  // and the session record must name that folder, not the bridge home.
  if (process.env.DALAN_HOME) { if (process.env.HOME) process.env.DALAN_CALLER_HOME ??= process.env.HOME; process.env.HOME = path.resolve(process.env.DALAN_HOME); }
  if (command === 'forecast') {
    process.argv.splice(2, 1, 'submit', '--dry-run');
  } else if (command === 'correct') {
    const id = process.argv[3];
    if (!/^(?!--)[-\w]{8,128}$/.test(id ?? '') || process.argv.slice(4).some(arg => arg === '--revises' || arg.startsWith('--revises='))) {
      const error = 'usage: dalan correct REQUEST_ID (--file PATH | --stdin | --brief TEXT) [options]';
      process.stderr.write(process.argv.includes('--json') ? JSON.stringify({error,kind:'local'}) + '\n' : error + '\n');
      process.exit(2);
    }
    process.argv.splice(2, 2, 'submit', '--revises', id);
  }
  if (command === 'worker' && process.argv[3] === 'run') {
    await (await import('../src/worker-run.mjs')).main(process.argv.slice(4));
  } else if (command === 'offer' || command === 'follow' || command === 'correct-active') {
    await (await import('../src/requester-evidence-offer.mjs')).requesterEvidenceOfferMain(process.argv.slice(3), {follow:command==='follow',correct:command==='correct-active'});
  } else if (READ_API_COMMANDS.includes(command)) {
    (await import('../src/read-api.mjs')).readMain(command, process.argv.slice(3), os.homedir());
  } else await import('./dot-worker.mjs');
}
}
