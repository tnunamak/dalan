// What a newcomer reads from help, doctor, status and submit. The bridge is absent or a small stand-in on the admin
// socket, so the test needs no running server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { COMMANDS } from '../src/cli-help.mjs';
import { formatStatusScreen, formatStatusSummary, statusVerdict } from '../src/status-summary.mjs';
import { tryCommand } from '../src/try-command.mjs';
import { startLine } from '../src/worker-prompt.mjs';
import { DOCS_BASE, docsUrl } from '../src/docs-url.mjs';
import { npxLayout } from '../src/test-support/npx-layout.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-first-run-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const env = (home, extra = {}) => { const e = { ...process.env, HOME: home, NO_COLOR: '1', DALAN_CONSUMER: 'owner-digest', ...extra }; for (const k of ['DALAN_HOME', 'DALAN_WORKERS_FILE', 'DALAN_ENABLE_T3_TOOLS', 'npm_command', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) if (!(k in extra)) delete e[k]; return e; };
const launcher = extra => extra === undefined ? 'bin/dalan.mjs' : extra.PATH?.split(path.delimiter)[0] === npxBin ? path.join(npxBin, 'dalan') : 'bin/dalan.mjs';
const dalan = (args, home, extra) => spawnSync(process.execPath, [launcher(extra), ...args], { env: env(home, extra), encoding: 'utf8' });
const run = (args, home, extra, input) => new Promise(resolve => {
  const child = spawn(process.execPath, [launcher(extra), ...args], { env: env(home, extra) });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; });
  child.stderr.on('data', b => { stderr += b; });
  child.on('close', code => resolve({ code, stdout, stderr }));
  child.stdin.end(input ?? '');
});
const fresh = name => { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const JOB_EXAMPLE_URL = docsUrl('docs/manual-setup.md', 'submit-finish-and-read-the-result');
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A PATH directory whose `dalan` is this checkout's bin, the way an npm install or npx puts it there.
const binDir = fresh('bin');
fs.symlinkSync(path.resolve('bin/dalan.mjs'), path.join(binDir, 'dalan'));
const onPath = { PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
const { bin: npxBin } = npxLayout(tmp, path.resolve('bin/dalan.mjs'));
const underNpx = { PATH: `${npxBin}${path.delimiter}${process.env.PATH}`, npm_command: 'exec' };
const byPath = `node '${fs.realpathSync('bin/dalan.mjs')}'`;

test('the job example link points at the first-job JSON, and that anchor exists', () => {
  assert.match(fs.readFileSync('docs/manual-setup.md', 'utf8'), /<a id="submit-finish-and-read-the-result"><\/a>/);
  assert.equal(JOB_EXAMPLE_URL, `${DOCS_BASE}/docs/manual-setup.md#submit-finish-and-read-the-result`);
});

test('top-level help lists mcp under Everyday and shows the version command', () => {
  const text = dalan(['--help'], fresh('help')).stdout;
  const everyday = text.slice(text.indexOf('Everyday:'), text.indexOf('Operator:'));
  assert.match(everyday, /^ {2}mcp +/m);
  assert.match(text, /dalan --version/);
  assert.equal(dalan(['--version'], fresh('help')).status, 0);
});

test('inbox help states the plain-shell default that the command implements', () => {
  const help = dalan(['inbox', '--help'], fresh('inbox-help')).stdout;
  assert.match(help, /dalan inbox \[--all \| --producer ID\]/);
  assert.doesNotMatch(help, /\(--all \| --producer ID\)/, 'the synopsis must not make a flag look required');
  assert.match(help, /Outside a Claude Code, Codex or OpenCode session, plain dalan inbox lists every producer/);
});

test('try help shows an example and where to go next', () => {
  const text = dalan(['try', '--help'], fresh('help')).stdout;
  assert.match(text, /^Example: dalan try$/m);
  assert.ok(text.includes(docsUrl('README.md', 'connect-your-own-worker')), text);
});

test('try help states the home precedence and the port fallback', () => {
  const text = dalan(['try', '--help'], fresh('help')).stdout;
  assert.match(text, /--home DIR +bridge home; otherwise DALAN_HOME if set \(defaults by mode below\)/);
  assert.match(text, /local mode uses ~\/\.local\/share\/dalan-trial, a temporary public trial creates a new home, and a saved stable route uses ~\/\.local\/share\/dalan-hosted\./);
  assert.match(text, /--port N +bridge port \(default: the home's previous port, else 8799 or the next free port\)/);
});

test('init help shows how to select the bridge home in the loopback example', () => {
  const text = dalan(['init', '--help'], fresh('help')).stdout;
  assert.match(text, /^ {2}export DALAN_HOME="\$HOME\/\.local\/share\/dalan-manual-trial"$/m);
  assert.match(text, /^ {2}export DALAN_LOOPBACK=1$/m);
});

test('the status summary prints the select-home line only when DALAN_HOME is unset or differs', () => {
  const base = { home: '/h/trial', trial: true, now: 0 };
  assert.match(formatStatusSummary(sampleStatus, base), /select this bridge home/);
  assert.match(formatStatusSummary(sampleStatus, { ...base, envHome: '/h/other' }), /select this bridge home/);
  assert.doesNotMatch(formatStatusSummary(sampleStatus, { ...base, envHome: '/h/trial' }), /select this bridge home/);
});

test('submit help shows a synopsis that does not leave out the options it lists', () => {
  assert.match(dalan(['submit', '--help', '--all'], fresh('help')).stdout, /^Usage: dalan submit \(--file PATH \| --stdin \| --brief TEXT\) \[options\]$/m);
});

test('help --all hides internal maintenance commands; help --internal lists them, and they still dispatch', () => {
  const home = fresh('help');
  const all = dalan(['help', '--all'], home).stdout, internal = dalan(['help', '--internal'], home);
  assert.equal(internal.status, 0, internal.stderr);
  for (const name of ['backfill-objectives', 'break-usage-backfill', 'verify-stops']) {
    assert.doesNotMatch(all, new RegExp(`^ {2}${name} `, 'm'), name);
    assert.match(internal.stdout, new RegExp(`^ {2}${name} `, 'm'), name);
    assert.match(dalan([name, '--help'], home).stdout, new RegExp(`^Usage: dalan ${name}\\b`, 'm'));
  }
  assert.doesNotMatch(all, /rarely needed|internal or for operators/);
  assert.match(all, /dalan help --internal/);
  for (const c of COMMANDS.filter(c => c.internal)) assert.doesNotMatch(all, new RegExp(`^ {2}${c.name} `, 'm'));
});

test('doctor in a clean home says there is no bridge home yet and never shows the legacy worker', () => {
  const home = fresh('doctor-clean');
  const out = dalan(['doctor'], home);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /no bridge home here yet\. To try Dalan, run: npx @tnunamak\/dalan try/i);
  assert.doesNotMatch(out.stdout, /"dot"|\bdot:|t3 capability|repository access/);
  assert.doesNotMatch(out.stdout, /sandbox-probe-e2e|measured v1/);
});

test('doctor names the selected bridge home on its first line and whether its bridge runs', () => {
  const empty = fresh('doctor-empty');
  const first = dalan(['doctor'], fresh('doctor-real'), { DALAN_HOME: empty }).stdout.split('\n')[0];
  assert.equal(first, `bridge home: ${empty}: no bridge home here yet. To try Dalan, run: npx @tnunamak/dalan try`);
  const made = fresh('doctor-made');
  const init = dalan(['init', '--worker', 'local', '--public-url', 'http://127.0.0.1:8799'], fresh('doctor-real'), { DALAN_HOME: made, DALAN_LOOPBACK: '1' });
  assert.equal(init.status, 0, init.stderr);
  // The short text: where, what to do, and no proof that only a managed installation needs.
  const brief = dalan(['doctor'], fresh('doctor-real'), { DALAN_HOME: made }).stdout;
  assert.match(brief, /^bridge home: .* \(bridge, not running\)\nTo do:\n {2}service not running: start the service for this home /);
  assert.match(brief, /^worker "local" has no repository grants yet, which is normal/m);
  assert.match(brief, /^Every single reading, for a report: .*dalan\S* doctor --all$/m);
  assert.doesNotMatch(brief, /unqualified|blocking layer|fix \(owner\)|receipt|witness|WARNING/);
  const out = dalan(['doctor', '--all'], fresh('doctor-real'), { DALAN_HOME: made });
  assert.equal(out.stdout.split('\n')[0], `bridge home: ${made} (bridge, not running)`);
  assert.doesNotMatch(out.stdout, /DALAN_HOME is not set/);
  assert.doesNotMatch(out.stdout, /"dot"|\bdot:/);
  assert.match(out.stdout, /^ {2}local: /m);
  // A new worker has no repository grants yet. That is the normal state, not a warning or a migration.
  assert.doesNotMatch(out.stdout, /WARNING: worker "local"/);
  assert.doesNotMatch(out.stdout, /legacy-repository-policy-migration/);
  assert.ok(out.stdout.split('\n').includes('worker "local" has no repository grants yet, which is normal for a new worker; repository jobs are denied until you run: dalan worker allow local OWNER/REPO'), out.stdout);
  if (process.platform !== 'darwin') {
    assert.ok(out.stdout.split('\n').includes(`Host checks are off. The first job does not need them; to turn them on, see ${docsUrl('docs/operations.md', 'execution-capability-and-check-evidence')}`), out.stdout);
    assert.doesNotMatch(out.stdout, /sandbox-probe-e2e|measured v1/);
    // One line replaces the list of capabilities that are all unknown while host checks are off.
    assert.ok(out.stdout.split('\n').includes('declared capabilities: not checked while host checks are off'), out.stdout);
    assert.doesNotMatch(out.stdout, /^ {2}[a-z_]+: unknown$/m);
    assert.equal(out.stdout.split('\n').filter(line => line.startsWith('declared capabilities')).length, 1);
    const json = JSON.parse(dalan(['doctor', '--json'], fresh('doctor-real'), { DALAN_HOME: made }).stdout);
    assert.ok(Object.keys(json.backend.capabilities).length >= 10, '--json keeps the full capability list');
  }
});

test('doctor says the bridge is running when its admin socket accepts a connection', async () => {
  const made = fresh('doctor-running');
  const init = dalan(['init', '--worker', 'local', '--public-url', 'http://127.0.0.1:8799'], fresh('doctor-real'), { DALAN_HOME: made, DALAN_LOOPBACK: '1' });
  assert.equal(init.status, 0, init.stderr);
  const bridge = await standIn(made, () => [500, {}]);
  try {
    const out = await run(['doctor'], fresh('doctor-real'), { DALAN_HOME: made });
    assert.equal(out.stdout.split('\n')[0], `bridge home: ${made} (bridge, running)`);
  } finally { await bridge.close(); }
});

const sampleStatus = {
  paused: false, oldest_queue_age_ms: 125_000,
  counts: [{ status: 'finished', count: 2 }, { status: 'queued', count: 1 }],
  by_worker: { local: { counts: [{ status: 'finished', count: 2 }, { status: 'queued', count: 1 }], active_claims: 0, subscriptions_active: 0, last_call_at: null } },
};

test('the status screen says whether Dalan works, what waits and what to do', () => {
  const now = Date.parse('2026-11-07T00:00:00Z'), ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const worker = (last, counts = {}) => ({ last_call_at: last, counts: Object.entries(counts).map(([status, count]) => ({ status, count })) });
  const screen = (status, options = {}) => formatStatusScreen(status, { home: '/h', url: 'http://127.0.0.1:8789', now, ...options });
  const first = (status, options) => screen(status, options).split('\n')[0];
  const doNow = (status, options) => /^Do now: (.*)$/m.exec(screen(status, options))[1];
  const idle = { by_worker: { assistant: worker(ago(300), { finished: 4 }) } };
  // A hosted worker comes only when asked, so a long silence with nothing queued is not a fault.
  assert.equal(first(idle), 'Dalan is working.');
  assert.match(screen(idle), /^Address: http:\/\/127\.0\.0\.1:8789 \(this computer only\)$/m);
  assert.match(screen(idle), /^  assistant  last seen 5 h ago · 0 waiting · 0 in progress · 4 finished$/m);
  assert.match(screen(idle), /^Waiting for you: nothing$/m);
  const countedAt = minutes => ({ ...idle, unconsumed_results_computed_at: ago(minutes) });
  assert.match(screen(countedAt(1)), /^Waiting for you: nothing$/m);
  assert.match(screen(countedAt(9)), /^Waiting for you: nothing \(finished results counted 9 min ago\)$/m, 'an old count is not a plain nothing');
  assert.doesNotMatch(screen(idle, { url: 'https://bridge.example.test' }), /this computer only/);

  assert.match(first({ by_worker: {} }), /has no worker yet/);
  assert.match(first({ by_worker: { assistant: worker(null) } }), /no worker has connected yet/);
  assert.match(doNow({ by_worker: { assistant: worker(null) } }), /^connect one: dalan connect --worker assistant /);
  assert.match(first({ ...idle, paused: true, pause_reason: 'moving house' }), /paused, so no job is handed out \(moving house\)/);
  assert.equal(doNow({ ...idle, paused: true }), 'dalan resume');
  assert.equal(doNow({ ...idle, recovery_point: { code: 'recovery_point_unverified', message: 'held' } }), 'dalan backup');
  assert.equal(first({ ...idle, recovery_point: { code: 'recovery_point_unverified', enforced: false } }), 'Dalan is working.');

  const queued = { by_worker: { assistant: worker(ago(300), { queued: 2 }) } };
  assert.equal(first({ ...queued, oldest_queue_age_ms: 60_000 }), 'Dalan is working.', 'a job that was just sent is not late');
  assert.equal(first({ ...queued, oldest_queue_age_ms: 20 * 60_000 }), 'Dalan is running, but 2 jobs wait for assistant, which has not come for work.');
  assert.match(doNow({ ...queued, oldest_queue_age_ms: 20 * 60_000 }), /connect list.*dalan worker prompt assistant.*connect --worker assistant/);
  // `dalan doctor --auth` calls as the worker, so "last seen" alone never proves that an agent is there.
  const checked = { by_worker: { assistant: worker(ago(1), { queued: 1 }) }, oldest_queue_age_ms: 60_000 };
  assert.match(doNow(checked), /^wait for assistant to take its job\. If it does not, start it: dalan worker run assistant -- COMMAND\. For an agent that you connected yourself, see: dalan connect list$/);
  assert.match(doNow({ by_worker: { assistant: worker(ago(1), { queued: 2, claimed: 1 }) } }), /^nothing/, 'a job in its hands proves that it works');
  // Dalan wakes this worker with a push, so a silent one needs no second agent under its name.
  const pushed = (last, status) => ({ by_worker: { assistant: { ...worker(last, { queued: 1 }), wake_mode: { evidenced_mode: 'push' } } }, ...status });
  const woken = doNow(pushed(ago(300), { oldest_queue_age_ms: 20 * 60_000 }));
  assert.match(woken, /connect list.*dalan worker prompt assistant.*If not, connect one: dalan connect --worker assistant$/);
  assert.doesNotMatch(woken, /worker run/);
  assert.equal(doNow(pushed(ago(1), { oldest_queue_age_ms: 60_000 })), 'wait for assistant to take its job. If it does not, see if its agent is connected: dalan connect list');
  // The runner's end is known at once, however short ago its last call was.
  const down = { by_worker: { assistant: { ...worker(ago(1), { queued: 2 }), wake_mode: { evidenced_mode: 'unknown', runner: 'stopped' } } }, oldest_queue_age_ms: 60_000 };
  assert.equal(first(down), 'Dalan is running, but 2 jobs wait for assistant, whose runner (dalan worker run) is not running.');
  assert.equal(doNow(down), 'start it again: dalan worker run assistant -- COMMAND');
  const failed = { ...down, owner_attention: { unseen: { counts: { failed_commands: 1 } } } };
  assert.match(screen(failed), /^Waiting for you: 1 job whose command failed at once$/m);
  assert.equal(doNow(failed), 'see why the command failed: dalan inbox --all. Then start it again: dalan worker run assistant -- COMMAND');
  assert.deepEqual([statusVerdict(down, { now }).healthy, statusVerdict(down, { now }).workers_connected], [false, []]);
  assert.match(statusVerdict(down, { now }).summary, /no worker is connected \(the runner of assistant is not running\)/);
  assert.equal(statusVerdict({ by_worker: { assistant: worker(ago(1)) } }, { now }).healthy, true);
  const uncounted = { ...idle, owner_attention: { unseen: { total: 0, counts: { open_questions: null }, unknown: ['open_questions'] } } };
  assert.match(screen(uncounted), /^Waiting for you: some things could not be counted$/m);
  assert.match(doNow(uncounted), /dalan inbox --all$/);
  assert.equal(first({ by_worker: { assistant: worker(ago(1), { queued: 2, claimed: 1 }) }, oldest_queue_age_ms: 20 * 60_000 }), 'Dalan is working.', 'a busy worker is not late');

  const waiting = { ...idle, held_wakes: 1, owner_attention: { unseen: { total: 3, counts: { open_questions: 1, held: 2, blocked_results: 9 } } },
    waiting_for_person: { count: 2, items: [], unread_results: { count: 2, oldest_at: ago(3 * 24 * 60), more_than_yesterday: 1 } } };
  assert.match(screen(waiting), /^Waiting for you: 1 question from a worker, 2 jobs on hold, 2 finished results not read, the oldest 3 days, 1 more than yesterday, 1 message not sent yet, because the agent that asked is stopped or could not be started$/m);
  assert.match(doNow(waiting), /dalan inbox --all$/);
  assert.match(screen(idle, { trial: true }), /^In this shell, select this bridge home: export DALAN_HOME='\/h'$/m);
});

test('the status summary names the bridge, each worker and one next step', () => {
  const text = formatStatusSummary(sampleStatus, { home: '/h/trial', url: 'http://127.0.0.1:8799', trial: true, now: Date.parse('2026-11-07T00:00:00Z') });
  const lines = text.split('\n');
  assert.equal(lines[0], 'Bridge: running on http://127.0.0.1:8799 (trial home /h/trial)');
  assert.equal(lines[1], 'Worker local: no calls yet · 1 queued (oldest 2 min) · 2 finished');
  // A trial home needs DALAN_HOME for the follow-up commands, and an inline DALAN_HOME=... status leaves the shell without it.
  assert.equal(lines[2], "In this shell, select this bridge home: export DALAN_HOME='/h/trial'", 'the home line comes right before Next');
  assert.ok(lines[3].startsWith(`Next: send your worker the queued job (to connect a worker first, see ${docsUrl('README.md', 'connect-your-own-worker')})`), lines[3]);
  assert.equal(lines.at(-1), 'Full detail: dalan status --json');
  assert.match(formatStatusSummary(sampleStatus, { home: "/h/it's", trial: true, now: 0 }), /^In this shell, select this bridge home: export DALAN_HOME='\/h\/it'\\''s'$/m, 'the home is shell-quoted');
  assert.equal(lines.filter(l => l.startsWith('Next:')).length, 1);
  const now = Date.parse('2026-11-07T00:00:00Z');
  const busy = formatStatusSummary({ ...sampleStatus, by_worker: { local: { ...sampleStatus.by_worker.local, counts: [{ status: 'finished', count: 2 }], last_call_at: new Date(now - 30_000).toISOString() } } }, { home: '/h', url: null, trial: false, now });
  assert.match(busy, /^Bridge: running \(home \/h\)$/m);
  assert.match(busy, /^Worker local: last call 30 s ago · 0 queued · 2 finished$/m);
  assert.match(busy, /^Next: see what needs you: dalan inbox --all$/m);
  assert.doesNotMatch(busy, /DALAN_HOME/, 'a home that is not a trial home gets no export line');
  assert.match(formatStatusSummary({ ...sampleStatus, paused: true, pause_reason: 'maintenance' }, { home: '/h', now }), /^Next: resume handing out jobs: dalan resume$/m);
});

// A stand-in bridge: answers /status with sampleStatus and /submit with the given handler.
// `reads` answers the other routes a case needs, by route name (status, get, wait).
async function standIn(home, submit, reads = {}) {
  const root = dalan(['paths', '--data-root'], fresh('paths'), { DALAN_HOME: home }).stdout.trim();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', b => { body += b; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const route = req.url.slice(1).split('?')[0];
      if (Object.hasOwn(reads, route)) return res.end(JSON.stringify(reads[route]()));
      if (req.url === '/status') return res.end(JSON.stringify(sampleStatus));
      if (req.url === '/submit') { const [code, value] = submit(JSON.parse(body)); res.statusCode = code; return res.end(JSON.stringify(value)); }
      res.statusCode = 404; res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await new Promise(resolve => server.listen(path.join(root, 'admin.sock'), resolve));
  return { close: () => new Promise(resolve => server.close(resolve)) };
}

test('plain status prints the summary; --json keeps the full status document', async () => {
  const home = fresh('status-home');
  fs.writeFileSync(path.join(home, '.dalan-trial'), '');
  const bridge = await standIn(home, () => [500, {}]);
  try {
    const plain = await run(['status', '--all'], fresh('status-real'), { DALAN_HOME: home });
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, new RegExp(`^Bridge: running \\(trial home ${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`, 'm'));
    assert.match(plain.stdout, /^Worker local: no calls yet · 1 queued/m);
    assert.match(plain.stdout, new RegExp(`^Next: .*; list your jobs: ${escape(byPath)} inbox --all$`, 'm'));
    assert.match(plain.stdout, new RegExp(`^Full detail: ${escape(byPath)} status --json$`, 'm'));
    assert.doesNotMatch(plain.stdout, /^\{/);
    const npx = await run(['status', '--all'], fresh('status-real'), { DALAN_HOME: home, ...underNpx });
    assert.match(npx.stdout, /^Next: .*; list your jobs: npx @tnunamak\/dalan inbox --all$/m);
    assert.match(npx.stdout, /^Full detail: npx @tnunamak\/dalan status --json$/m);
    const installed = await run(['status', '--all'], fresh('status-real'), { DALAN_HOME: home, ...onPath });
    assert.match(installed.stdout, /^Next: .*; list your jobs: dalan inbox --all$/m);
    const screen = await run(['status'], fresh('status-real'), { DALAN_HOME: home, ...onPath });
    assert.match(screen.stdout, /^Dalan is running, but no worker has connected yet\.$/m);
    assert.ok(screen.stdout.trimEnd().split('\n').length <= 12, screen.stdout);
    const json = await run(['status', '--json'], fresh('status-real'), { DALAN_HOME: home });
    assert.equal(json.code, 0, json.stderr);
    const { wake, caller_routes: callerRoutes, ...statusDoc } = JSON.parse(json.stdout);
    assert.equal(callerRoutes.find(r => r.route_id === 'codex-lane').qualified, false);
    assert.match(plain.stdout, /^Codex lane requester: unqualified — Unqualified/m);
    assert.equal(typeof wake?.enabled, 'boolean');
    assert.deepEqual(statusDoc, { ...sampleStatus, trust: { isolation: 'same_uid_operator_trusted', operation: 'owner_operated', origin_assurance: 'none', recorded: false } });
    assert.match(plain.stdout, /^Origin: no remote origin recorded$/m);
    assert.match(plain.stdout, /^Isolation: same-UID, operator-trusted; not tenant-isolated \(install predates this record\)$/m);
  } finally { await bridge.close(); }
});

test('a schema error names the missing fields and the example, with no byte counts', async () => {
  const home = fresh('submit-reject');
  const message = 'invalid assignment: needs schema_version 1, brief, inputs, expected_output and execution_scope; missing or wrong: brief, expected_output (a string)';
  const bridge = await standIn(home, () => [400, { error: message, verdict: 'reject', reasons: [{ code: 'invalid_schema', field: 'assignment', message, fix: 'correct assignment (see docs/usage.md, Submit)' }], bytes: { brief: 0, instructions: 0, limits: { brief: 0, instructions: 0 } } }]);
  try {
    const job = JSON.stringify({ schema_version: 1, request_id: 'req_first_run_reject_01', inputs: [], execution_scope: 'read-only' });
    const out = await run(['submit', '--stdin'], fresh('submit-real'), { DALAN_HOME: home }, job);
    assert.equal(out.code, 2, out.stderr);
    assert.equal(out.stderr, `dalan: the job is not a valid assignment: brief is missing or invalid; expected_output must be a string\ndalan: fix: add the missing fields; a valid example: ${JOB_EXAMPLE_URL}\ndalan: nothing was queued or changed\n`);
    const json = await run(['submit', '--stdin', '--json'], fresh('submit-real'), { DALAN_HOME: home }, job);
    assert.equal(json.code, 2);
    assert.equal(JSON.parse(json.stderr).reasons[0].fix, 'correct assignment (see docs/usage.md, Submit)', '--json output is unchanged');
  } finally { await bridge.close(); }
});

test('a queued submit ends with one plain Next line', async () => {
  const home = fresh('submit-ok');
  const id = 'req_first_run_queued_01';
  const bridge = await standIn(home, () => [200, { request_id: id, status: 'queued', duplicate: false, execution: 'none' }]);
  try {
    const job = JSON.stringify({ schema_version: 1, request_id: id, brief: 'Report hi.', inputs: [], expected_output: 'hi', execution_scope: 'read-only' });
    const out = await run(['submit', '--stdin'], fresh('submit-real'), { DALAN_HOME: home }, job);
    assert.equal(out.code, 0, out.stderr);
    assert.equal(JSON.parse(out.stdout).request_id, id);
    assert.equal(out.stderr, `Next: send your worker the job, then run: ${byPath} wait ${id} (check it any time with: ${byPath} get ${id})\n`);
    const npx = await run(['submit', '--stdin'], fresh('submit-real'), { DALAN_HOME: home, ...underNpx }, job);
    assert.equal(npx.stderr, `Next: send your worker the job, then run: npx @tnunamak/dalan wait ${id} (check it any time with: npx @tnunamak/dalan get ${id})\n`);
    const installed = await run(['submit', '--stdin'], fresh('submit-real'), { DALAN_HOME: home, ...onPath }, job);
    assert.equal(installed.stderr, `Next: send your worker the job, then run: dalan wait ${id} (check it any time with: dalan get ${id})\n`);
    const json = await run(['submit', '--stdin', '--json'], fresh('submit-real'), { DALAN_HOME: home }, job);
    assert.equal(json.code, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).recovery.wake, 'not_registered_by_this_submit');
    assert.equal(json.stderr, '');
  } finally { await bridge.close(); }
});

test('a submit to a worker that is listening does not ask you to send it the job', async () => {
  const home = fresh('submit-listening');
  const id = 'req_first_run_listening_01';
  const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();
  const seen = { last: 0, mode: 'poll', paused: false, reply: {} };
  const bridge = await standIn(home, sent => [200, { request_id: sent.request_id ?? id, status: 'queued', duplicate: false, execution: 'none', ...seen.reply }], {
    status: () => ({ ...sampleStatus, paused: seen.paused, by_worker: { local: { wake_mode: { evidenced_mode: seen.mode }, subscriptions_active: 0, last_call_at: ago(seen.last) } } }),
    get: () => ({ request_id: id, status: 'queued', target_worker: 'local' }),
    wait: () => ({ request_id: id, status: 'finished' }),
  });
  const send = (extra = []) => run(['submit', '--brief', 'Report hi.', ...extra], fresh('submit-real'), { DALAN_HOME: home, ...onPath });
  const takes = /^local is waiting for jobs and takes this job by itself\.$/m;
  const asks = /Send your worker: |send your worker/;
  try {
    const listening = await send();
    assert.equal(listening.code, 0, listening.stderr);
    assert.match(listening.stderr, takes);
    assert.doesNotMatch(listening.stderr + listening.stdout, asks);
    assert.match(listening.stderr, /^Next: wait for the result with: dalan wait req_\S+ \(check it any time with: dalan get req_\S+\)/m);
    const waiting = await send(['--wait']);
    assert.match(waiting.stderr, takes);
    assert.doesNotMatch(waiting.stderr + waiting.stdout, asks);
    const json = await send(['--json']);
    assert.equal(json.stderr, '');
    assert.doesNotMatch(json.stdout, takes);
    // Silent for more than two minutes: only the time is a fact.
    Object.assign(seen, { last: 9 });
    assert.match((await send()).stderr, /^local was last seen 9 min ago\. If it still runs, it takes this job by itself\.$/m);
    // Not listening, or not sure: the text is as it was.
    for (const [name, change] of Object.entries({
      'no pulls seen': { mode: 'unknown' }, 'no call for a while': { last: 11 }, 'bridge paused': { paused: true },
      'the reply says how to start it': { reply: { how_it_starts: 'Nothing shows that local is waiting for jobs.' } },
    })) {
      Object.assign(seen, { last: 0, mode: 'poll', paused: false, reply: {} }, change);
      const out = await send();
      assert.match(out.stderr, /^Send your worker: Request req_/m, name);
      assert.match(out.stderr, /^Next: send your worker the job, then run: dalan wait /m, name);
      assert.doesNotMatch(out.stderr, takes, name);
    }
  } finally { await bridge.close(); }
});

test('submit --wait on a terminal prints the answer, or what stands in its way, and never the JSON', async () => {
  const home = fresh('submit-wait-terminal');
  const seen = {};
  const bridge = await standIn(home, sent => [200, { request_id: sent.request_id, status: 'queued', duplicate: false, execution: 'none' }], {
    status: () => ({ ...sampleStatus, by_worker: { local: { wake_mode: { evidenced_mode: 'unknown', runner: 'stopped' }, subscriptions_active: 0, last_call_at: new Date().toISOString() } } }),
    get: () => ({ status: 'queued', target_worker: 'local', ...seen.job }),
    wait: () => ({ status: seen.status }),
  });
  const send = terminal => run(['submit', '--brief', 'Report hi.', '--wait', '--timeout', '1'], fresh('submit-real'), { DALAN_HOME: home, ...onPath,
    ...(terminal ? { NODE_OPTIONS: '--import=data:text/javascript,process.stdout.isTTY=true' } : {}) });
  const stopped = /^The runner of local \(dalan worker run\) is not running, so nobody takes this job now\./m;
  try {
    Object.assign(seen, { status: 'finished', job: { status: 'finished', report: { outcome: 'completed', summary: 'said hi', result: 'hi from the worker' } } });
    const answered = await send(true);
    assert.equal(answered.code, 0, answered.stderr);
    assert.match(answered.stdout, /^Job req_\S+: finished$/m);
    assert.match(answered.stdout, /^ {2}\| hi from the worker$/m);
    assert.doesNotMatch(answered.stdout, /^\{/m);
    assert.equal(JSON.parse((await send(false)).stdout).status, 'finished', 'a program still gets the JSON');

    Object.assign(seen, { status: 'blocker', job: { dalan_notice: "local's command ended at once with an error." } });
    const failed = await send(true);
    assert.match(failed.stdout, /^local's command ended at once with an error\.$/m);
    assert.doesNotMatch(failed.stdout + failed.stderr, /^\{|read the result with/m);

    Object.assign(seen, { status: 'timeout', job: {} });
    const open = await send(true);
    assert.equal(open.code, 124);
    assert.match(open.stdout, /^Job req_\S+: still open after 1 s\. Wait longer with: dalan wait req_\S+ --timeout 3600$/m);
    assert.match(open.stdout, stopped);
    const piped = await send(false);
    assert.equal(JSON.parse(piped.stdout).status, 'timeout');
    assert.match(piped.stderr, /^Next: see where the job stands with: dalan get req_/m, 'there is no result to read');
  } finally { await bridge.close(); }
});

// A command as a person copies it from help: its words, with a double-quoted part kept whole.
const typed = line => [...line.trim().matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);
const sentId = body => /"request_id":"(req_[^"]+)"/.exec(JSON.stringify(body))?.[1];

test('the first job in submit help runs as printed: the stand-in gives its ID and answer, and wait and get read a later one', async () => {
  const home = fresh('first-job'), answer = 'An index lets the database find rows without reading every row.';
  const sent = [], seen = { done: false };
  // Like a bridge with a listening worker: the job is queued until the wait sees it finish.
  const bridge = await standIn(home, body => { sent.push(body); seen.done = false; return [200, { request_id: sentId(body), status: 'queued', duplicate: false, execution: 'none' }]; }, {
    status: () => ({ ...sampleStatus, by_worker: { local: { wake_mode: { evidenced_mode: 'poll' }, subscriptions_active: 0, last_call_at: new Date().toISOString() } } }),
    get: () => ({ request_id: sentId(sent.at(-1)), target_worker: 'local', ...(seen.done ? { status: 'finished', report: { outcome: 'completed', summary: 'answered', result: answer } } : { status: 'queued' }) }),
    wait: () => { seen.done = true; return { request_id: sentId(sent.at(-1)), status: 'finished' }; },
  });
  const help = dalan(['submit', '--help'], fresh('help'), onPath).stdout.split('\n');
  const command = start => { const line = help.find(l => l.startsWith(`  ${start}`)); assert.ok(line, start); return typed(line).slice(1); };
  const terminal = { DALAN_HOME: home, ...onPath, NODE_OPTIONS: '--import=data:text/javascript,process.stdout.isTTY=true' };
  try {
    const now = await run(command('dalan submit --wait '), fresh('first-job-real'), terminal);
    assert.equal(now.code, 0, now.stderr);
    const id = /^Request ID: (req_\S+)$/m.exec(now.stdout)?.[1];
    assert.ok(id && id === sentId(sent[0]), now.stdout);
    assert.ok(JSON.stringify(sent[0]).includes('What does a database index do?'), JSON.stringify(sent[0]));
    assert.match(now.stdout, new RegExp(`^Job ${escape(id)}: finished$`, 'm'));
    assert.match(now.stdout, new RegExp(`^ {2}\\| ${escape(answer)}$`, 'm'));
    assert.equal(sent.length, 1, 'the question is sent once');

    const later = await run(command('dalan submit --brief '), fresh('first-job-real'), { ...terminal, DALAN_CONSUMER: undefined }); // at a terminal without an agent, nobody has to be named
    assert.equal(later.code, 0, later.stderr);
    const laterId = /^Request ID: (req_\S+)$/m.exec(later.stdout)?.[1];
    assert.ok(laterId && laterId !== id && laterId === sentId(sent[1]), later.stdout);
    assert.equal(seen.done, false, 'a submit without --wait returns before the answer');
    const [wait, get] = ['dalan wait ', 'dalan get '].map(start => command(start).map(arg => arg === 'REQUEST_ID' ? laterId : arg));
    const waited = await run(wait, fresh('first-job-real'), { DALAN_HOME: home, ...onPath });
    assert.equal(waited.code, 0, waited.stderr);
    assert.equal(JSON.parse(waited.stdout).status, 'finished');
    const read = await run(get, fresh('first-job-real'), { DALAN_HOME: home, ...onPath });
    assert.equal(read.code, 0, read.stderr);
    assert.equal(JSON.parse(read.stdout).report.result, answer);
    assert.equal(sent.length, 2, 'coming back later sends nothing again');
  } finally { await bridge.close(); }
});

test('the first-job help names commands as the person can type them, under npx too, and ends before it opens a socket', () => {
  const guard = `--import=data:text/javascript,${encodeURIComponent('import { Socket } from "node:net"; Socket.prototype.connect = function () { process.exit(89); };')}`;
  // Only the system folders besides npx's own: a computer with Dalan installed would rightly be told `dalan`.
  const npxOnly = { PATH: `${npxBin}${path.delimiter}/usr/bin${path.delimiter}/bin`, npm_command: 'exec' };
  for (const [cli, spelling] of [['dalan', onPath], ['npx @tnunamak/dalan', npxOnly]]) {
    const shown = args => {
      const out = dalan(args, fresh('first-job-help'), { ...spelling, NODE_OPTIONS: guard });
      assert.equal(out.status, 0, `${cli} ${args.join(' ')}: ${out.stderr}`);
      assert.equal(out.stderr, '');
      return out.stdout;
    };
    for (const args of [['submit', '--help'], ['submit', '-h'], ['help', 'submit'], ['submit', '--help', '--all'], ['help', 'submit', '--all']]) {
      const text = shown(args);
      for (const line of [`  ${cli} submit --wait --brief "What does a database index do?"\n`, `  ${cli} submit --brief "What does a database index do?"\n`,
        `  ${cli} wait REQUEST_ID\n  ${cli} get REQUEST_ID\n`]) assert.ok(text.includes(line), `${cli} ${args.join(' ')}: ${line}${text}`);
    }
    for (const args of [['wait', '--help'], ['help', 'wait'], ['get', '--help'], ['help', 'get']])
      assert.ok(shown(args).split('\n').includes(`Example: ${cli} wait REQUEST_ID, then ${cli} get REQUEST_ID`), `${cli} ${args.join(' ')}`);
  }
});

test('a wait that ends while no worker calls says how to start the worker, with a command that works for a trial under npx', async () => {
  const home = fresh('wait-nobody'), id = 'req_first_run_nobody_01';
  const ago = seconds => new Date(Date.now() - seconds * 1000).toISOString();
  const seen = {};
  const bridge = await standIn(home, () => [200, { request_id: id, status: 'queued', duplicate: false, execution: 'none', how_it_starts: startLine('local') }], {
    status: () => ({ ...sampleStatus, by_worker: { local: { wake_mode: { evidenced_mode: seen.mode }, last_call_at: ago(seen.last), counts: [{ status: 'queued', count: 1 }] } } }),
    get: () => ({ request_id: id, status: seen.status, target_worker: 'local' }),
    wait: () => ({ status: 'timeout', request_id: id }),
  });
  const start = `Start it: DALAN_HOME='${home}' npx @tnunamak/dalan worker run local -- COMMAND `;
  const at = { DALAN_HOME: home, ...underNpx };
  try {
    const job = JSON.stringify({ schema_version: 1, request_id: id, brief: 'Report hi.', inputs: [], expected_output: 'hi', execution_scope: 'read-only' });
    const sent = await run(['submit', '--stdin', '--json'], fresh('submit-real'), at, job);
    assert.ok(JSON.parse(sent.stdout).how_it_starts.includes(start), sent.stdout + sent.stderr);
    const wait = async (change, args = ['--json']) => { Object.assign(seen, { mode: 'poll', last: 180, status: 'queued' }, change); return run(['wait', id, '--timeout', '1', ...args], fresh('submit-real'), at); };
    const nobody = await wait({});
    assert.equal(nobody.code, 124);
    assert.ok(JSON.parse(nobody.stdout).how_it_starts.includes(start), nobody.stdout);
    assert.ok((await wait({}, [])).stderr.includes(start));
    const status = await run(['status'], fresh('submit-real'), at);
    assert.ok(status.stdout.includes(`start it: ${start.slice('Start it: '.length).trimEnd()}`), status.stdout + status.stderr);
    for (const [name, change] of Object.entries({ 'the worker calls': { last: 20 }, 'it has the job': { status: 'claimed' }, 'it gets a push': { mode: 'push' } }))
      assert.equal(JSON.parse((await wait(change)).stdout).how_it_starts, undefined, name);
  } finally { await bridge.close(); }
});

test('the try approval warning speaks to someone working alone as well as with a teammate', async () => {
  const { describeAttempt } = await import('../src/try.mjs');
  const { text } = describeAttempt({ code: 'ABCD-1234', client_id: 'c', client_name: 'n', redirect_uri: 'http://127.0.0.1/callback', resource: '', scopes: ['mcp'], native: true }, 'http://127.0.0.1:8799/s/mcp');
  assert.match(text, /Approve only if this code matches the browser page you opened or your "dalan worker run" terminal, or the code the person at the worker read to you over a trusted channel\./);
  assert.doesNotMatch(text.split('\n').find(line => line.startsWith('WARNING')), /teammate/);
  // The line every sign-in gets names each case: your own page, the runner's terminal, or what a teammate reads to you.
  assert.match(text, /Approve only if you see this code on the page you opened or in the terminal where you started "dalan worker run", or your teammate read it to you\./);
});

test('get and wait fixes name the CLI the way the user ran it; --json keeps plain dalan', () => {
  const home = fresh('get-unknown');
  const plain = dalan(['get', 'req_not_a_known_job_01'], fresh('get-real'), { DALAN_HOME: home, ...underNpx });
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /^dalan: fix: check the ID and DALAN_HOME, or list your jobs with: npx @tnunamak\/dalan inbox --all$/m);
  assert.match(plain.stderr, /^dalan: fix: find active or earlier jobs in this home with: npx @tnunamak\/dalan recent-jobs$/m);
  const json = dalan(['get', 'req_not_a_known_job_01', '--json'], fresh('get-real'), { DALAN_HOME: home, ...underNpx });
  assert.deepEqual(JSON.parse(json.stderr).fix, [
    'check the ID and DALAN_HOME, or list your jobs with: dalan inbox --all',
    'find active or earlier jobs in this home with: dalan recent-jobs',
  ]);
  const wait = dalan(['wait'], fresh('get-real'), { DALAN_HOME: home, ...onPath });
  assert.match(wait.stderr, /\(list your jobs with: dalan inbox --all\)/);
  assert.match(wait.stderr, /^dalan: fix: find active or earlier jobs in this home with: dalan recent-jobs$/m);
});

test('a person who has Dalan through npx only reads npx commands in advice, on the terminal and from the MCP server', () => {
  // The folders that npx really makes: nothing here is on the person's own PATH.
  // The shared fixture launcher is the actual cached file, not a symlink out of it.
  const npx = { PATH: `${npxBin}${path.delimiter}/usr/bin${path.delimiter}/bin`, npm_command: 'exec' };
  const home = fresh('npx-only');
  assert.match(dalan(['submit', '--brief', 'x'], home, npx).stderr, /run npm install -g @tnunamak\/dalan && dalan service install --worker NAME, or npx @tnunamak\/dalan init /);
  // npx keeps the package in a cache, so no service is installed from it, and the two commands are printed as they must be typed.
  const before = fs.readdirSync(home, { recursive: true });
  const install = dalan(['service', 'install', '--worker', 'local', '--local'], home, npx);
  assert.equal(install.status, 1);
  assert.match(install.stderr, /^dalan: service: This Dalan was started with npx, [^\n]*nothing was installed\. [^\n]*\n {2}npm install -g @tnunamak\/dalan\n {2}dalan service install --worker local --local\n$/);
  assert.equal(install.stdout, '');
  assert.deepEqual(fs.readdirSync(home, { recursive: true }), before);
  const ask = env => spawnSync(process.execPath, [launcher(env), 'mcp'], { env: { ...process.env, HOME: home, DALAN_HOME: '', ...env }, encoding: 'utf8', timeout: 20_000,
    input: [['initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } }], ['tools/call', { name: 'dalan_status', arguments: {} }]]
      .map(([method, params], id) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`).join('') }).stdout;
  const fix = env => JSON.parse(ask(env).split('\n').find(line => JSON.parse(line).id === 1)).result.structuredContent.requester_advice[0].fix;
  assert.match(fix(npx), /`npx @tnunamak\/dalan service status`.*tell your user; do not install it yourself/);
  assert.match(fix(onPath), /`dalan service status`.*tell your user/, 'an installed Dalan keeps the plain command');
});

test('help --all marks accept and reject as decide shorthands; command help points to --all and --internal', () => {
  const all = dalan(['help', '--all'], fresh('help')).stdout;
  assert.match(all, /^ {2}accept +same as: dalan decide REQUEST_ID accepted$/m);
  assert.match(all, /^ {2}reject +same as: dalan decide REQUEST_ID not_useful$/m);
  for (const name of ['status', 'backfill-objectives']) {
    const text = dalan([name, '--help'], fresh('help')).stdout;
    assert.doesNotMatch(text, /for every command/);
    assert.match(text, /dalan help --all/);
    assert.match(text, /dalan help --internal/);
  }
});

// Each example must pass the real argument parser: run against a home with no bridge, it fails only for want of a bridge.
test('status, get, wait, inbox and decide help each show an example that the parser accepts', () => {
  const home = fresh('examples');
  for (const name of ['status', 'get', 'wait', 'inbox', 'decide']) {
    const text = dalan([name, '--help'], fresh('help')).stdout;
    const line = text.split('\n').find(l => l.startsWith('Example: '));
    assert.ok(line, `${name} help has an Example line`);
    for (const command of line.slice('Example: '.length).split(/, then /)) {
      assert.match(command, /^dalan /, line);
      const argv = command.replace(/^dalan /, '').split(' ').map(a => a === 'REQUEST_ID' ? 'req_example_job_0001' : a);
      const out = dalan(argv, fresh('examples-real'), { DALAN_HOME: home });
      assert.notEqual(out.status, 0, command);
      assert.match(out.stderr, /cannot reach the bridge|no job \\?"req_example_job_0001/, `${command}: ${out.stderr}`);
    }
  }
});

// Printed docs links name the release tag, never mutable main or a bare README anchor on the repository root.
test('every docs link the CLI prints is pinned to this release', () => {
  const texts = [dalan(['--help'], fresh('help')).stdout, dalan(['help', '--all'], fresh('help')).stdout, dalan(['help', '--internal'], fresh('help')).stdout,
    ...COMMANDS.map(c => dalan(['help', c.name], fresh('help')).stdout),
    dalan(['submit'], fresh('links-real'), { DALAN_HOME: fresh('links') }).stderr,
    formatStatusSummary(sampleStatus, { home: '/h', now: 0 })];
  const sources = ['bin', 'src'].flatMap(dir => fs.readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.mjs')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')));
  let links = 0;
  for (const text of [...texts, ...sources]) {
    assert.doesNotMatch(text, /github\.com\/tnunamak\/dalan\/blob\/main\//);
    assert.doesNotMatch(text, /github\.com\/tnunamak\/dalan#/);
  }
  for (const text of texts) for (const [url] of text.matchAll(/https:\/\/github\.com\/tnunamak\/dalan\S*/g)) { links++; assert.ok(url.startsWith(`${DOCS_BASE}/`), url); }
  assert.ok(links >= 3, `found ${links} printed links`);
});

test('doctor on a trial home whose bridge is stopped says how to start it; --json adds the same fix', () => {
  const trial = fresh('doctor-trial');
  const init = dalan(['init', '--worker', 'local', '--public-url', 'http://127.0.0.1:8799'], fresh('doctor-real'), { DALAN_HOME: trial, DALAN_LOOPBACK: '1' });
  assert.equal(init.status, 0, init.stderr);
  fs.writeFileSync(path.join(trial, '.dalan-trial'), '');
  const fix = `fix: start it in another terminal, then run this command again: dalan try --home '${trial}'`;
  const out = dalan(['doctor'], fresh('doctor-real'), { DALAN_HOME: trial, ...onPath });
  const lines = out.stdout.split('\n');
  assert.equal(lines[0], `bridge home: ${trial} (trial bridge, not running)`);
  assert.equal(lines[1], fix, out.stdout);
  assert.equal(JSON.parse(dalan(['doctor', '--json'], fresh('doctor-real'), { DALAN_HOME: trial, ...onPath }).stdout).bridge_home.fix, fix.slice('fix: '.length));
  const plain = dalan(['doctor'], fresh('doctor-real'), { DALAN_HOME: fresh('doctor-plain'), ...onPath });
  assert.doesNotMatch(plain.stdout, /^fix: /m, 'a home that is not a stopped trial gets no fix line');
});

test('the default trial home is started with plain dalan try; another home needs --home', () => {
  assert.equal(tryCommand('dalan', '/u/me/.local/share/dalan-trial', '/u/me'), 'dalan try');
  assert.equal(tryCommand('npx @tnunamak/dalan', '/u/me/.local/share/dalan-trial', '/u/me'), 'npx @tnunamak/dalan try');
  assert.equal(tryCommand('dalan', "/x/it's", '/u/me'), "dalan try --home '/x/it'\\''s'");
});

test('wait help gives the job example and what exit 124 means; inbox help gives the default window and how to see older jobs', () => {
  const wait = dalan(['wait', '--help'], fresh('help')).stdout;
  assert.ok(wait.includes('Example: dalan wait REQUEST_ID, then dalan get REQUEST_ID\n'), wait);
  assert.ok(wait.includes('To wait up to an hour: dalan wait REQUEST_ID --timeout 3600\n'), wait);
  assert.ok(wait.includes('Exit 124 leaves the job open; inspect it with dalan get before waiting again.'), wait);
  const inbox = dalan(['inbox', '--help'], fresh('help')).stdout;
  assert.ok(inbox.includes('Default window: jobs updated in the last 72 hours. Questions are always listed. To see older results: dalan inbox --all --since all'), inbox);
});
