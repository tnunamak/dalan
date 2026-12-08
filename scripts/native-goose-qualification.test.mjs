// Installed-Goose qualification for the packaged Dalan recipe.
//
// Default run (what CI and `node --test` segments execute): contract and
// runner-logic tests only. A mock transcript may exercise the evidence
// validator, but it can never qualify the route.
//
// Host run (the actual proof, on a machine with the approved installed
// Goose CLI and a configured Goose provider/model account):
//
//   DALAN_GOOSE_QUALIFY=1 DALAN_GOOSE_PROVIDER_CONFIGURED=1 \
//     node --test scripts/native-goose-qualification.test.mjs
//
// The host run starts a disposable loopback Dalan service (the supported
// manual-setup route: `dalan init` + the packaged server on 127.0.0.1 with
// built-in OAuth), pairs the deterministic demo worker through the real
// OAuth flow, installs the packaged recipe alone on GOOSE_RECIPE_PATH (and
// under .agents/recipes for Summon discovery), then asks the installed
// Goose parent session to delegate through Summon to the `dalan` recipe.
// Qualification requires, from bridge records plus the Goose transcript:
// native delegation, the exact original result, the selected worker, the
// subagent handle, and a distinct follow-up linked to the predecessor on
// the same handle. Nothing here installs Goose or reads provider secrets.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const repoRoot = process.env.DALAN_GOOSE_REPO_ROOT
  ? path.resolve(process.env.DALAN_GOOSE_REPO_ROOT)
  : path.resolve(import.meta.dirname, '..');
const recipePath = path.join(repoRoot, 'integrations/harnesses/goose/dalan.yaml');
const TOOLS = ['dalan_work_offer', 'dalan_work_recover', 'dalan_work_follow',
  'dalan_work_questions', 'dalan_work_answer', 'dalan_wait'];
const WORKER = 'goose-fixture';
// Summon (the native delegate/load tools) is available in Goose v1.25.0+.
const MIN_GOOSE = [1, 25, 0];

export function parseRecipeContract(text) {
  assert.match(text, /^id: dalan$/m, 'recipe id is dalan');
  assert.match(text, /^ {4}name: dalan$/m, 'one dalan extension');
  assert.match(text, /^ {4}cmd: dalan$/m, 'extension runs the packaged dalan entry point');
  assert.match(text, /^ {6}- mcp$/m, 'extension args are exactly the mcp entry point');
  const available = text.split('available_tools:\n')[1]?.split('parameters:')[0]
    .trim().split('\n').map(line => line.trim().replace(/^- /, ''));
  assert.deepEqual(available, TOOLS, 'only the six canonical tools are selected');
  assert.match(text, /- key: work_order\n {4}input_type: string\n {4}requirement: required/,
    'work_order is a required string parameter');
  assert.match(text, /dalan_work_follow/, 'follow-up route is in the packaged instructions');
  assert.match(text, /prior_request_id/, 'follow-up linkage is in the packaged instructions');
  return { id: 'dalan', cmd: 'dalan', args: ['mcp'], tools: available };
}

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return match ? match.slice(1).map(Number) : null;
}
const atLeast = (version, floor) => version !== null
  && version.some((part, i) => part !== floor[i] && part > floor[i]
    && version.slice(0, i).every((p, j) => p === floor[j]))
  || JSON.stringify(version) === JSON.stringify(floor);

// The first unsupported runtime/account prerequisite, in the order a host
// run meets them. Naming it is part of the proof: a missing prerequisite
// is a failed qualification, never a silent pass.
export function firstPrerequisite({ gooseVersion, dalanVersion, providerReady }) {
  if (!gooseVersion) return 'installed Goose CLI (`goose` on PATH) is missing';
  if (!atLeast(gooseVersion, MIN_GOOSE)) {
    return `installed Goose ${gooseVersion.join('.')} predates Summon delegate (needs >= ${MIN_GOOSE.join('.')})`;
  }
  if (!dalanVersion) return 'packaged Dalan CLI (`dalan` on PATH, the recipe extension command) is missing';
  if (!providerReady) {
    return 'Goose provider/model account is not configured for this host '
      + '(set GOOSE_PROVIDER and GOOSE_MODEL, or DALAN_GOOSE_PROVIDER_CONFIGURED=1 '
      + 'once `goose configure` has a working provider/model)';
  }
  return null;
}

export function gooseEnv(base, { dalanHome, recipeDir }) {
  // Subagents are disabled outside autonomous permission mode.
  return { ...base, DALAN_HOME: dalanHome, GOOSE_RECIPE_PATH: recipeDir, GOOSE_MODE: 'auto' };
}

export function parentPrompt(workOrder) {
  return [
    'Use the summon delegate tool to delegate to the "dalan" recipe subagent.',
    'Do not do the delegated work yourself and do not use any other recipe or extension for it.',
    'Pass this exact work_order parameter to the dalan recipe, unchanged:',
    JSON.stringify(workOrder),
    'When the subagent returns, reply with its exact result unchanged, plus the',
    'subagent_id, selected_worker and request_id it reports. Do not summarize the result.',
  ].join('\n');
}
export const gooseParentArgs = prompt =>
  ['run', '--output-format', 'stream-json', '-t', prompt];

// Evidence validation shared by the mock runner test and the host run.
// `source: 'mock'` can never qualify, however complete the transcript looks.
export function validateEvidence({ source, transcript, first, follow, expected }) {
  const checks = {
    nativeDelegation: /delegate|summon/i.test(transcript) && /dalan/i.test(transcript),
    exactOriginalResult: first?.report?.result === expected.firstResult
      && transcript.includes(expected.firstResult),
    workerAndHandle: first?.selected_worker === WORKER
      && /^sg_[A-Za-z0-9_-]{22,80}$/.test(first?.subagent_id ?? '')
      && transcript.includes(first.subagent_id)
      && transcript.includes(WORKER),
    distinctLinkedFollowUp: Boolean(follow)
      && follow.request_id !== first?.request_id
      && follow.follows?.request_id === first?.request_id
      && follow.subagent_id === first?.subagent_id
      && follow.selected_worker === WORKER
      && follow.report?.result === expected.followResult
      && transcript.includes(expected.followResult),
  };
  return { checks, qualified: source === 'host' && Object.values(checks).every(Boolean) };
}

test('packaged goose recipe selects the dalan entry point and canonical tools', () => {
  parseRecipeContract(fs.readFileSync(recipePath, 'utf8'));
});

test('first unsupported prerequisite is named in host order', () => {
  assert.match(firstPrerequisite({ gooseVersion: null, dalanVersion: null, providerReady: false }),
    /installed Goose CLI/);
  assert.match(firstPrerequisite({ gooseVersion: [1, 24, 0], dalanVersion: [0, 9, 16], providerReady: true }),
    /predates Summon/);
  assert.match(firstPrerequisite({ gooseVersion: [1, 25, 0], dalanVersion: null, providerReady: false }),
    /packaged Dalan CLI/);
  assert.match(firstPrerequisite({ gooseVersion: [1, 25, 0], dalanVersion: [0, 9, 16], providerReady: false }),
    /provider\/model account/);
  assert.equal(firstPrerequisite({ gooseVersion: [1, 25, 0], dalanVersion: [0, 9, 16], providerReady: true }), null);
  assert.deepEqual(parseVersion('goose 1.61.1'), [1, 61, 1]);
  assert.equal(parseVersion('no version here'), null);
});

test('runner builds a summon delegation in autonomous mode', () => {
  const workOrder = { worker: WORKER, execution: 'none', assignment: { request_id: 'goose-qual-1' } };
  const prompt = parentPrompt(workOrder);
  assert.match(prompt, /summon delegate/);
  assert.ok(prompt.includes(JSON.stringify(workOrder)), 'work order passes unchanged');
  assert.deepEqual(gooseParentArgs(prompt).slice(0, 3), ['run', '--output-format', 'stream-json']);
  const env = gooseEnv({ PATH: '/bin' }, { dalanHome: '/tmp/home', recipeDir: '/tmp/recipes' });
  assert.equal(env.GOOSE_MODE, 'auto');
  assert.equal(env.GOOSE_RECIPE_PATH, '/tmp/recipes');
  assert.equal(env.DALAN_HOME, '/tmp/home');
});

test('a mock transcript tests the runner but cannot qualify the route', () => {
  const handle = 'sg_' + 'a'.repeat(32);
  const evidence = {
    transcript: `delegate summon dalan exact-one ${handle} ${WORKER} exact-two`,
    first: { request_id: 'goose-qual-1', subagent_id: handle, selected_worker: WORKER,
      report: { result: 'exact-one' } },
    follow: { request_id: 'goose-qual-2', subagent_id: handle, selected_worker: WORKER,
      follows: { request_id: 'goose-qual-1' }, report: { result: 'exact-two' } },
    expected: { firstResult: 'exact-one', followResult: 'exact-two' },
  };
  const mock = validateEvidence({ source: 'mock', ...evidence });
  assert.ok(Object.values(mock.checks).every(Boolean), 'mock exercises every check');
  assert.equal(mock.qualified, false, 'a mock cannot qualify the installed route');
  assert.equal(validateEvidence({ source: 'host', ...evidence }).qualified, true);
  const tampered = validateEvidence({ source: 'host', ...evidence,
    first: { ...evidence.first, report: { result: 'exact-one ' } } });
  assert.equal(tampered.checks.exactOriginalResult, false, 'trailing space breaks exactness');
  assert.equal(tampered.qualified, false);
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function runSync(cmd, args, { env, cwd, timeout = 60_000 } = {}) {
  const result = spawnSync(cmd, args, { env, cwd, encoding: 'utf8', timeout });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
    error: result.error };
}
function runAsync(cmd, args, { env, cwd, timeout = 360_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

const qualify = process.env.DALAN_GOOSE_QUALIFY === '1';
test('installed goose delegates through the packaged dalan recipe (host qualification)',
  { skip: qualify ? false
      : 'host-only: set DALAN_GOOSE_QUALIFY=1 on a host with the approved installed Goose CLI',
    timeout: 900_000 }, async () => {
    const gooseVersionRun = runSync('goose', ['--version']);
    const dalanVersionRun = runSync('dalan', ['--version']);
    const providerReady = Boolean(process.env.GOOSE_PROVIDER && process.env.GOOSE_MODEL)
      || process.env.DALAN_GOOSE_PROVIDER_CONFIGURED === '1';
    const prerequisite = firstPrerequisite({
      gooseVersion: gooseVersionRun.status === 0 ? parseVersion(gooseVersionRun.stdout + gooseVersionRun.stderr) : null,
      dalanVersion: dalanVersionRun.status === 0 ? parseVersion(dalanVersionRun.stdout + dalanVersionRun.stderr) : null,
      providerReady,
    });
    assert.equal(prerequisite, null,
      `first unsupported prerequisite: ${prerequisite}. The route is not qualified.`);
    const gooseVersion = (gooseVersionRun.stdout + gooseVersionRun.stderr).trim();
    const dalanVersion = (dalanVersionRun.stdout + dalanVersionRun.stderr).trim();

    // The recipe extension runs `dalan mcp` from PATH; the disposable
    // service must be that same installed package, not a checkout drift.
    const dalanPath = runSync('sh', ['-c', 'command -v dalan']).stdout.trim();
    assert.ok(dalanPath, 'dalan resolved on PATH');
    const packageRoot = path.dirname(path.dirname(fs.realpathSync(dalanPath)));
    const serverPath = path.join(packageRoot, 'src/server.mjs');
    assert.ok(fs.existsSync(serverPath), `installed package server at ${serverPath}`);

    const { reservedPort } = await import('../src/test-support/port.mjs');
    const { beginPairing, openSession, workJob, DEMO_REDIRECT } =
      await import('../src/demo-worker.mjs');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-goose-qual-'));
    const home = path.join(root, 'home');
    const recipeDir = path.join(root, 'recipes');
    const project = path.join(root, 'project');
    fs.mkdirSync(recipeDir, { recursive: true });
    fs.mkdirSync(path.join(project, '.agents/recipes'), { recursive: true });
    const recipeBytes = fs.readFileSync(recipePath);
    parseRecipeContract(recipeBytes.toString('utf8'));
    fs.writeFileSync(path.join(recipeDir, 'dalan.yaml'), recipeBytes);
    fs.writeFileSync(path.join(project, '.agents/recipes/dalan.yaml'), recipeBytes);

    const port = await reservedPort();
    const serviceEnv = { ...process.env, DALAN_HOME: home, HOME: home,
      DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port) };
    const dalan = (args, options = {}) =>
      runSync('dalan', args, { env: serviceEnv, cwd: project, ...options });
    let server = null;
    let secret = '';
    const scrub = text => String(text)
      .replaceAll(secret || '\0', '<secret>').replaceAll(root, '<fixture>');
    try {
      const init = dalan(['init', '--worker', WORKER,
        '--public-url', `http://127.0.0.1:${port}`]);
      assert.equal(init.status, 0, scrub(init.stdout + init.stderr));

      server = spawn(process.execPath, [serverPath],
        { env: serviceEnv, cwd: project, stdio: ['ignore', 'pipe', 'pipe'] });
      let serverOut = '';
      server.stdout.on('data', chunk => { serverOut += chunk; });
      server.stderr.on('data', chunk => { serverOut += chunk; });
      const deadline = Date.now() + 30_000;
      while (!/^MCP listening on /m.test(serverOut)) {
        assert.ok(server.exitCode === null, `disposable service exited: ${scrub(serverOut)}`);
        assert.ok(Date.now() < deadline, `disposable service did not listen: ${scrub(serverOut)}`);
        await sleep(50);
      }

      const envFile = ['.config/dalan/env', '.config/dot-bridge/env']
        .map(rel => path.join(home, rel)).find(file => fs.existsSync(file));
      assert.ok(envFile, 'bridge env file exists in the disposable home');
      secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(envFile, 'utf8'))?.[1]?.trim();
      assert.ok(secret, 'bridge path secret present (never printed)');
      const mcpUrl = `http://127.0.0.1:${port}/${secret}/mcp`;

      // Pair the deterministic fixture worker through the real OAuth flow.
      assert.equal(dalan(['connect', 'allow-callback', 'http://127.0.0.1/callback']).status, 0);
      assert.equal(dalan(['connect', 'start', '--worker', WORKER]).status, 0);
      const pairing = await beginPairing(mcpUrl,
        { clientName: 'goose qualification fixture worker' });
      const approve = dalan(['connect', 'approve', pairing.code,
        '--worker', WORKER, '--confirm-redirect', DEMO_REDIRECT]);
      assert.equal(approve.status, 0, scrub(approve.stdout + approve.stderr));
      const token = await pairing.complete();
      assert.ok(token, 'fixture worker paired');

      const env = gooseEnv(process.env, { dalanHome: home, recipeDir });
      // Loading proof before any model call: the installed CLI parses the
      // packaged recipe and reports its parameter.
      const explain = runSync('goose',
        ['run', '--recipe', path.join(recipeDir, 'dalan.yaml'),
          '--explain', '--params', 'work_order={}'],
        { env, cwd: project, timeout: 60_000 });
      assert.equal(explain.status, 0,
        `installed Goose could not load the packaged recipe: ${scrub(explain.stdout + explain.stderr)}`);
      assert.match(explain.stdout + explain.stderr, /Dalan/);
      assert.match(explain.stdout + explain.stderr, /work_order/);

      const serve = async (requestId, result) => {
        const end = Date.now() + 330_000;
        let lastError;
        while (Date.now() < end) {
          try {
            return await workJob(mcpUrl, token, requestId,
              { claimant: WORKER, report: result });
          } catch (error) {
            lastError = error;
            if (!/not pending/.test(error.message)) {
              // A session may race the offer; only a finished job ends this.
              const call = await openSession(mcpUrl, token).catch(() => null);
              const pending = call ? await call('list_pending', {}).catch(() => null) : null;
              if (pending && !pending.assignments.some(a => a.request_id === requestId)) {
                await sleep(1000);
                continue;
              }
            }
            await sleep(1000);
          }
        }
        throw new Error(`fixture worker never finished ${requestId}: ${lastError?.message}`);
      };
      const getJob = requestId => {
        const got = dalan(['get', requestId, '--json']);
        assert.equal(got.status, 0, scrub(got.stdout + got.stderr));
        const job = JSON.parse(got.stdout);
        return { ...job, request_id: job.request_id ?? requestId,
          subagent_id: job.subagent_id ?? job.offer?.subagent_id,
          selected_worker: job.selected_worker ?? job.offer?.selected_worker,
          follows: job.follows ?? (job.follows_request_id
            ? { request_id: job.follows_request_id } : undefined) };
      };
      const delegate = async (workOrder, result) => {
        const served = serve(workOrder.assignment.request_id, result);
        served.catch(() => {}); // surfaced below after Goose returns
        const run = await runAsync('goose', gooseParentArgs(parentPrompt(workOrder)),
          { env, cwd: project });
        await served;
        assert.equal(run.status, 0,
          `installed Goose delegation failed: ${scrub(run.stdout + run.stderr).slice(-4000)}`);
        return run.stdout + run.stderr;
      };

      const firstId = `goose-qual-${randomUUID()}`;
      const followId = `goose-qual-${randomUUID()}`;
      const firstResult = `goose qualification exact result ${randomUUID()}\nsecond line preserved`;
      const followResult = `goose qualification follow-up result ${randomUUID()}\nsecond line preserved`;
      const assignment = (requestId, result) => ({
        schema_version: 1, request_id: requestId,
        brief: `Report the exact phrase: ${result}. Do not read files, run commands or call external services.`,
        inputs: [], expected_output: 'The exact phrase in the brief, unchanged.',
        execution_scope: 'read-only',
      });

      let transcript = await delegate(
        { worker: WORKER, execution: 'none', assignment: assignment(firstId, firstResult) },
        firstResult);
      const first = getJob(firstId);
      if (!first.subagent_id) {
        first.subagent_id = /sg_[A-Za-z0-9_-]{22,80}/.exec(transcript)?.[0];
      }
      assert.ok(first.subagent_id, 'original offer returned a subagent handle');
      if (!first.selected_worker && transcript.includes(WORKER)) first.selected_worker = WORKER;

      transcript += await delegate({
        worker: WORKER, execution: 'none',
        follow: { subagent_id: first.subagent_id, prior_request_id: firstId },
        assignment: assignment(followId, followResult),
      }, followResult);
      const follow = getJob(followId);
      if (!follow.subagent_id) follow.subagent_id = first.subagent_id;
      if (!follow.selected_worker && transcript.includes(WORKER)) follow.selected_worker = WORKER;

      const evidence = validateEvidence({ source: 'host', transcript, first, follow,
        expected: { firstResult, followResult } });
      assert.ok(evidence.qualified,
        `installed Goose route not qualified: ${JSON.stringify(evidence.checks)} `
        + `(goose: ${gooseVersion}; dalan: ${dalanVersion})`);
      console.log(`PASS installed Goose (${gooseVersion}) delegated via Summon to the packaged `
        + `dalan recipe (dalan ${dalanVersion}); exact original result, worker ${WORKER}, `
        + `handle ${first.subagent_id}, linked follow-up ${followId} after ${firstId}.`);
    } finally {
      if (server && server.exitCode === null) {
        server.kill('SIGTERM');
        await Promise.race([
          new Promise(resolve => server.once('exit', resolve)), sleep(5000)]);
        if (server.exitCode === null) server.kill('SIGKILL');
      }
      if (process.env.DALAN_GOOSE_KEEP !== '1') {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
