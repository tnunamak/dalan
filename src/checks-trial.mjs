// One run of a repository's tests on its unchanged code, right after `dalan checks enable`. A check that fails before anybody changed
// anything would mark every later job as failed; the owner hears it here instead. Same preparation and same box as a job's check. `enabled`:
// the owner has just said yes to this command, while DALAN_HOST_CHECKS is a setting of the service and not of this command line.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';
import { runHostBudget } from './host-budget.mjs';
import { workspaceRoot } from './paths.mjs';
import { mirrorPath } from './projects.mjs';
import { Workspace } from './workspace.mjs';

export const TRIAL_WALL_MS = 300000;
const LAST_LINES = 8;
const git = (...args) => {
  const run = spawnSync('git', args, { encoding: 'utf8', timeout: 120000, env: gitEnv() });
  if (run.status !== 0) throw new Error(`git ${args[0] === '-C' ? args[2] : args[0]} failed: ${(run.stderr || run.error?.message || '').trim().split('\n').at(-1)}`);
  return run.stdout.trim();
};

// {outcome:'passed'|'failed'|'timeout'|'not_run', seconds, exit?, reason?, last_lines?}. Never throws: the check is already written.
export async function tryCheck({ repo, dir, spec }, { run = options => runHostBudget({ ...options, enabled: true }), wallMs = TRIAL_WALL_MS } = {}) {
  const started = Date.now(), seconds = () => Math.round((Date.now() - started) / 1000);
  let stage;
  try {
    const caches = path.join(workspaceRoot(), 'caches');
    fs.mkdirSync(caches, { recursive: true, mode: 0o700 });
    stage = fs.mkdtempSync(path.join(caches, 'checks-trial-'));
    const work = path.join(stage, 'work');
    // The committed code only: what lies uncommitted in the owner's clone is not what a job starts from.
    git('clone', '-q', '--no-hardlinks', dir ? path.resolve(dir) : mirrorPath(repo), work);
    const base = git('-C', work, 'rev-parse', 'HEAD'), budgets = { ...spec.host_budget, wall_ms: Math.min(spec.host_budget.wall_ms, wallMs) };
    const workspace = Object.assign(Object.create(Workspace.prototype), { runSetupBudget: options => run(options) });
    if (!spec.setup) await workspace.prepareDependencies(work, base, { repo });
    const environment = await workspace.prepareEnvironment(work, base, spec, spec, { repo, budgets });
    const ended = await run({ dir: work, budgets, toolchain: environment.toolchain, preparedEnv: environment.preparedEnv, companionMount: environment.companionMount ?? null,
      phases: [{ name: 'check', argv: spec.argv }] });
    const check = ended.phases?.find(phase => phase.name === 'check'), code = check?.exit?.code;
    const last_lines = Buffer.from(ended.bytes ?? '').toString('utf8').trimEnd().split('\n').slice(-LAST_LINES);
    if (code === 0) return { outcome: 'passed', seconds: seconds() };
    if (Number.isInteger(code)) return { outcome: 'failed', exit: code, seconds: seconds(), last_lines };
    return /wall|time/i.test(ended.error ?? '') ? { outcome: 'timeout', seconds: seconds(), last_lines } : { outcome: 'not_run', seconds: seconds(), reason: ended.error ?? 'the test box gave no result' };
  } catch (error) { return { outcome: 'not_run', seconds: seconds(), reason: error.message }; }
  finally { if (stage) fs.rmSync(stage, { recursive: true, force: true }); }
}

export function describeTrial(trial, repo) {
  const output = (trial.last_lines ?? []).map(line => `  | ${line}`), undo = `Or turn the check off: dalan checks disable ${repo}`;
  if (trial.outcome === 'passed') return `tried once: the tests pass on the unchanged code (${trial.seconds} s)`;
  if (trial.outcome === 'failed') return [`tried once: the tests FAIL on the unchanged code (exit ${trial.exit}, ${trial.seconds} s). Every job on ${repo} would come back as failed, whatever it changed.`, ...output,
    'Repair the tests, or name a command that passes with --argv and --setup.', undo].join('\n');
  if (trial.outcome === 'timeout') return [`tried once: the tests were still running after ${TRIAL_WALL_MS / 60000} minutes, so this trial stopped. A job gives them its own, longer limit.`, ...output].join('\n');
  return [`tried once: the tests could not start: ${trial.reason}`, `Until that works, jobs on ${repo} come back untested.`, undo].join('\n');
}
