// What a worker with its own computer reports about the code it ran. Every field is the worker's own statement
// (worker_reported). The bridge's own check runs are a separate record and keep their own label.
export const WORKER_RUNS_MAX = 8, RUN_COMMAND_MAX = 512, RUN_TAIL_MAX = 8192, RUN_LIMIT_MAX = 1024;
const text = (value, label, max, allowEmpty) => {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || Buffer.byteLength(value) > max) throw new Error(`invalid runs: ${label} must be a${allowEmpty ? '' : ' non-empty'} string of at most ${max} bytes`);
  return value;
};
export function parseWorkerRuns(runs, runLimit, redact = value => value) {
  if (runs !== undefined && (!Array.isArray(runs) || runs.length > WORKER_RUNS_MAX)) throw new Error(`invalid runs: expected at most ${WORKER_RUNS_MAX} entries`);
  const parsed = (runs ?? []).map(run => {
    if (!run || typeof run !== 'object' || Array.isArray(run) || Object.keys(run).some(key => !['command', 'exit_code', 'output_tail'].includes(key))) throw new Error('invalid runs: each run is {command, exit_code, output_tail}');
    if (!Number.isInteger(run.exit_code)) throw new Error('invalid runs: exit_code must be an integer');
    return { command: redact(text(run.command, 'command', RUN_COMMAND_MAX, false)), exit_code: run.exit_code, output_tail: redact(text(run.output_tail ?? '', 'output_tail', RUN_TAIL_MAX, true)) };
  });
  const limit = runLimit === undefined ? null : redact(text(runLimit, 'run_limit', RUN_LIMIT_MAX, false));
  return { runs: parsed, run_limit: limit };
}
