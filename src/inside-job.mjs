// What the `dalan` command does inside a job that `dalan worker run` started: it reads, and nothing else. That stops an
// agent from sending work on, or changing a setting, by mistake. It is no protection against a program that means to
// harm: the command has the person's own rights, and can take the mark out of its environment.
import { RUN_MARKER } from './worker-command.mjs';

// The sentence the plugin gives too.
export const INSIDE_JOB = Object.freeze({ code: 'worker_run_cannot_send', error: 'You are the worker; do this work yourself.' });

const reads = () => true;
const sub = (...names) => args => names.includes(args.find(arg => !arg.startsWith('--')));
const dryRun = args => args.includes('--dry-run');
// A command that is not listed here is refused, so a new one is refused until somebody says that it only reads.
const READS = new Map(Object.entries({
  get: reads, status: reads, jobs: reads, wait: reads, inbox: reads, 'recent-jobs': reads, events: reads,
  'admission-accuracy': reads, artifact: reads, questions: reads, audit: reads, claims: reads, metrics: reads,
  rejections: reads, breaks: reads, grants: reads, paths: reads, doctor: reads, forecast: reads, mcp: reads,
  submit: dryRun, correct: dryRun, materialize: dryRun,
  worker: sub('list', 'prompt'), checks: sub('list'), connect: sub('pending', 'list', 'clients'), publication: sub('show'),
  forge: sub('status'), pool: sub('show'), retire: sub('list'), wake: sub('status'), relationships: sub('list'),
  run: sub('list', 'get', 'tail', 'files'), tool: sub('list', 'saved'), steward: args => sub('check', 'status')(args) || dryRun(args),
  learned: args => !args.includes('--clear'),
}));

// argv: the words after `dalan`.
export const refusedInsideJob = ([command, ...args], env = process.env) => !!env[RUN_MARKER] && !READS.get(command)?.(args);
