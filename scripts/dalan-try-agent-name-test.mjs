// A real public trial (stand-in route, stand-in agent): the user names the agent that is signed in, and nothing goes to another one.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { beginPairing, openSession, workJob } from '../src/demo-worker.mjs';
import { hostedRun, repo } from '../src/test-support/try-hosted-world.mjs';

const AGENTS = { Muse: 'https://agent.meta.ai/api/hatch/oauth/callback', ChatGPT: 'https://chatgpt.com/connector_platform_oauth_redirect' };

for (const [signedIn, other] of [['Muse', 'ChatGPT'], ['ChatGPT', 'Muse']]) describe(`only ${signedIn} is signed in`, () => {
  let run, call;
  const cli = (args, input) => new Promise(resolve => {
    const child = execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { env: { PATH: process.env.PATH, HOME: run.home, DALAN_HOME: run.home } },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr, all: stdout + stderr }));
    child.stdin.end(input ?? '');
  });
  const submit = (id, worker, { flags = [], ...fields } = {}) => cli(['submit', '--stdin', '--json', '--execution', 'none', ...(worker ? ['--worker', worker] : []), ...flags],
    JSON.stringify({ schema_version: 1, request_id: id, action: 'Read the answer.', execution_scope: 'read-only', brief: 'Say hello.', expected_output: 'A greeting.', inputs: [], ...fields }));
  const waiting = async () => (await call('list_pending', {})).assignments.map(job => job.request_id);
  before(async () => {
    run = await hostedRun(`name-${signedIn}`);
    const { url } = await run.handoff();
    // It registers with the other one's name: the address it signs in from is what counts.
    const pairing = await beginPairing(url, { redirect: AGENTS[signedIn], clientName: other });
    await run.until(/Approve this connection\? \[y\/N\] /);
    run.input.write('y\n');
    const token = await pairing.complete(), { requestId, phrase } = await run.prompt();
    await workJob(url, token, requestId, { claimant: signedIn, report: phrase });
    call = await openSession(url, token);
  });
  after(async () => { assert.equal((await run.close()).error, undefined); });

  test('its own name reaches it, and the reply names it', async () => {
    const sent = await submit('for-the-agent-1', signedIn.toLowerCase());
    assert.equal(sent.code, 0, sent.all);
    const reply = JSON.parse(sent.stdout);
    assert.deepEqual(reply.sent_to, { agent: signedIn, worker: 'hosted', signed_in_from: new URL(AGENTS[signedIn]).origin,
      note: `In this trial "hosted" is the worker name of ${signedIn}, not another agent.` });
    assert.ok((await waiting()).includes('for-the-agent-1'));
  });

  test('the other name is refused, by a dry run, a send and a held send, and no job is made', async () => {
    for (const [id, flags] of [['for-the-other-1', ['--dry-run']], ['for-the-other-2', []], ['for-the-other-3', ['--after', 'for-the-agent-1']]]) {
      const sent = await submit(id, other, { flags });
      assert.notEqual(sent.code, 0, sent.all);
      assert.match(sent.all, new RegExp(`${other}.{0,4} is not connected to this trial`), flags.join(' '));
      assert.match(sent.all, new RegExp(`connected agent is ${signedIn}`));
    }
    assert.deepEqual((await waiting()).filter(id => id.startsWith('for-the-other')), []);
  });

  test('the same job sent again is still the same job', async () => {
    const again = await submit('for-the-agent-1', signedIn);
    assert.equal(again.code, 0, again.all);
    assert.equal(JSON.parse(again.stdout).duplicate, true);
  });
});
