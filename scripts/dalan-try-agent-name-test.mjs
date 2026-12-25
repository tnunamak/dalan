// A real public trial (stand-in route, stand-in agent): the user names the agent that is signed in, and nothing goes to another one.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { beginPairing, openSession, workJob } from '../src/demo-worker.mjs';
import { runWithHumanHandoff } from '../src/human-confirmation.mjs';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { hostedRun, repo } from '../src/test-support/try-hosted-world.mjs';

const AGENTS = { Muse: 'https://agent.meta.ai/api/hatch/oauth/callback', ChatGPT: 'https://chatgpt.com/connector_platform_oauth_redirect' };

const commandsOf = current => {
  const env = () => ({ PATH: process.env.PATH, HOME: current().home, DALAN_HOME: current().home });
  const cli = (args, input) => new Promise(resolve => {
    const child = execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { env: env() },
      (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr, all: stdout + stderr }));
    child.stdin.end(input ?? '');
  });
  const submit = (id, worker, { flags = [], ...fields } = {}) => cli(['submit', '--stdin', '--json', '--execution', 'none', ...(worker ? ['--worker', worker] : []), ...flags],
    JSON.stringify({ schema_version: 1, request_id: id, action: 'Read the answer.', execution_scope: 'read-only', brief: 'Say hello.', expected_output: 'A greeting.', inputs: [], ...fields }));
  // The owner lets another agent in while the trial runs, which ends the sign-in of the one before.
  const replaceWith = async (url, redirect, clientName) => {
    await cli(['connect', 'stop']); // the window of the sign-in before may still be open
    const window = await cli(['connect', 'start', '--worker', 'hosted']);
    assert.equal(window.code, 0, window.all);
    const pairing = await beginPairing(url, { redirect, clientName });
    await runWithHumanHandoff({ home: current().home, command: process.execPath, args: [path.join(repo, 'bin/dalan.mjs'), 'connect', 'approve', pairing.code, '--worker', 'hosted', '--replace', '--json'],
      env: env(), cwd: repo, timeout: 30_000 });
    return openSession(url, await pairing.complete());
  };
  return { cli, submit, replaceWith };
};

for (const [signedIn, other] of [['Muse', 'ChatGPT'], ['ChatGPT', 'Muse']]) describe(`only ${signedIn} is signed in`, () => {
  let run, call, address, signIn, shown = false;
  const { cli, submit } = commandsOf(() => run);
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
    [address, signIn] = [url, token];
  });
  after(async () => {
    assert.equal((await run.close()).error, undefined);
    // Claude Code keeps the trial's entry after the trial, so the end names the command that removes it, once.
    if (shown) assert.equal(run.out.match(/In that project, run:\n {2}claude mcp remove dalan --scope local\n/g)?.length, 1, run.out);
  });

  test('its own name reaches it, and the reply names it', async () => {
    const sent = await submit('for-the-agent-1', signedIn.toLowerCase());
    assert.equal(sent.code, 0, sent.all);
    const reply = JSON.parse(sent.stdout);
    assert.deepEqual(reply.sent_to, { agent: signedIn, worker: 'hosted', signed_in_from: new URL(AGENTS[signedIn]).origin,
      note: `In this trial "hosted" is the worker name of ${signedIn}, not another agent.` });
    assert.ok((await waiting()).includes('for-the-agent-1'));
  });

  test('a job for Muse that states no time says that Muse hands long jobs back more often; no other job does', async () => {
    const note = 'Muse hands a long job back unfinished more often than a short one. If this one takes more than about ten minutes, split it.';
    const sent = [await submit('length-1', 'hosted'), await submit('length-2', 'hosted', { flags: ['--minutes', '5'] }), await submit('length-1', 'hosted')].map(reply => { assert.equal(reply.code, 0, reply.all); return JSON.parse(reply.stdout).job_length_note; });
    assert.deepEqual(sent, [signedIn === 'Muse' ? note : undefined, undefined, undefined], 'no time, a time, the same job again');
    const person = await cli(['submit', '--worker', 'hosted', '--brief', 'Say hello.']);
    assert.equal(person.code, 0, person.all);
    assert.equal(person.stderr.includes(note), signedIn === 'Muse', person.stderr);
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

  test('after the demo, the printed command lets another agent on this computer send a real job into the same trial', async t => {
    await run.until(/Accept this result\? \[y\/N\] /);
    run.input.write('y\n');
    shown = true;
    const [, steps] = await run.until(/Recorded as accepted\.\n([\s\S]*Ctrl-C stops the trial\.)\n/);
    assert.match(steps, new RegExp(`^\\nIt works: ${signedIn} did a job for you\\. For at most (2 h \\d\\d|3 h 00) min more, you can send it real jobs\\.\\nWhoever provides the address may be able to read what passes through it, so keep private code out of this trial\\.\\n1\\. `), 'the warning stands before the first step');
    assert.match(steps, new RegExp(`In the chat with ${signedIn}, say: "Take the next Dalan job\\."\\n`));
    assert.ok(steps.includes(`ask it: "npm test fails. Have ${signedIn} fix it with Dalan."\n`), steps);
    const shop = /^ {2}cd '(.+)'$/m.exec(steps)[1];
    // The command as a shell reads it. Its program runs in the person's own home, outside the trial's process.
    const typed = /^ {2}(claude mcp add dalan .+)$/m.exec(steps)[1];
    const words = await new Promise((resolve, reject) => execFile('sh', ['-c', `printf '%s\\0' ${typed}`], (error, stdout) => error ? reject(error) : resolve(stdout.split('\0').slice(0, -1))));
    assert.deepEqual(words.slice(0, 7), ['claude', 'mcp', 'add', 'dalan', '--env', `DALAN_HOME=${run.home}`, '--']);
    const person = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-own-agent-'));
    const client = new Client({ name: 'own-agent', version: '0' });
    t.after(async () => { await client.close(); fs.rmSync(person, { recursive: true, force: true }); });
    await client.connect(new StdioClientTransport({ command: words[7], args: words.slice(8), cwd: person, stderr: 'pipe', env: { PATH: process.env.PATH, HOME: person, DALAN_HOME: run.home } }));
    const tool = async (name, args) => { const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }); assert.notEqual(reply.isError, true, JSON.stringify(reply)); return reply; };
    const sent = (await tool('dalan_submit', { brief: `npm test fails. Repair src/cart.js:\n${fs.readFileSync(path.join(shop, 'src/cart.js'), 'utf8')}`, worker: signedIn })).structuredContent;
    assert.equal(sent.status, 'queued', JSON.stringify(sent));
    await workJob(address, signIn, sent.request_id, { claimant: signedIn, report: 'export const repaired = true;' });
    assert.match(JSON.stringify(await tool('dalan_result', { request_id: sent.request_id })), /export const repaired = true;/);
    // Repositories stay as they were: none is allowed here until the owner allows it.
    const code = await submit('for-a-repository-1', signedIn, { inputs: [{ github_repo: 'some/private-code', base_sha: 'a'.repeat(40) }] });
    assert.notEqual(code.code, 0, code.all);
    assert.match(code.all, /not allowed/);
  });
});

// The tests below are one story, in order: Muse signs in, works, loses its sign-in, and others take its place.
describe('the agent changes while the trial runs', () => {
  let run, url, pairing, scratch, endSignIn, expireToken, noNote;
  const { cli, submit, replaceWith } = commandsOf(() => run);
  const sentTo = sent => { assert.equal(sent.code, 0, sent.all); return JSON.parse(sent.stdout).sent_to; };
  const status = async () => JSON.parse((await cli(['status', '--json'])).stdout);
  const refused = (sent, pattern) => { assert.notEqual(sent.code, 0, sent.all); assert.match(sent.all, /agent_not_connected/); assert.match(sent.all, pattern); };
  before(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-agent-name-'));
    endSignIn = path.join(scratch, 'end-sign-in'); expireToken = path.join(scratch, 'expire-token'); noNote = path.join(scratch, 'no-note');
    // While that file is there, the sign-in ends right after the bridge has looked up who is signed in, as when the owner
    // lets another agent in at that moment. The next step that waits lets it happen. The other file lets the hour of the
    // agent's access token pass; the token that renews it stays.
    fs.writeFileSync(path.join(scratch, 'end-sign-in.mjs'), `import fs from 'node:fs';
      import { AsStore } from ${JSON.stringify(new URL('../src/as-store.mjs', import.meta.url).href)};
      const { clientRows, signedIn } = AsStore.prototype;
      AsStore.prototype.signedIn = function (connection) {
        if (fs.existsSync(${JSON.stringify(noNote)}) && new Error().stack.includes('lengthNote')) { fs.unlinkSync(${JSON.stringify(noNote)}); throw new Error('fixture: the sign-in cannot be read'); }
        if (fs.existsSync(${JSON.stringify(expireToken)})) {
          fs.unlinkSync(${JSON.stringify(expireToken)});
          this.db.prepare("UPDATE oidc SET expires_at=1 WHERE model='AccessToken'").run();
        }
        return signedIn.call(this, connection);
      };
      AsStore.prototype.clientRows = function () {
        if (fs.existsSync(${JSON.stringify(endSignIn)})) {
          fs.unlinkSync(${JSON.stringify(endSignIn)});
          queueMicrotask(() => this.revokeGrant(this.activeConnection('hosted').grant_id, 'owner_revoked'));
        }
        return clientRows.call(this);
      };`);
    run = await hostedRun('name-changes', { spawnServer: (command, args, options) => spawn(command, ['--import', path.join(scratch, 'end-sign-in.mjs'), ...args], options) });
    ({ url } = await run.handoff());
    pairing = await beginPairing(url, { redirect: AGENTS.Muse, clientName: 'Muse' });
    await run.until(/Approve this connection\? \[y\/N\] /);
    run.input.write('y\n');
  });
  after(async () => { await run.close(); fs.rmSync(scratch, { recursive: true, force: true }); });

  test('an agent that was approved but has not finished its sign-in is not connected', async () => {
    for (let waited = 0; !JSON.parse((await cli(['connect', 'list', '--json'])).stdout).connections.some(c => c.revoked_at === null); waited++) assert.ok(waited < 60, 'never approved');
    assert.equal((await status()).trial_agent, undefined);
    refused(await submit('too-early-1', 'Muse'), /no agent is connected to this trial/);
    const token = await pairing.complete();
    assert.equal((await status()).trial_agent?.agent, 'Muse');
    const { requestId, phrase } = await run.prompt();
    await workJob(url, token, requestId, { claimant: 'Muse', report: phrase });
    assert.equal(sentTo(await submit('done-by-muse-1', 'Muse')).agent, 'Muse');
    await workJob(url, token, 'done-by-muse-1', { claimant: 'Muse', report: 'Hello.' });
  });

  test('its name works for a follow-up and a correction, and the worker name in other capitals too', async () => {
    for (const [id, worker, flags] of [['follow-by-name-1', 'Muse', ['--follows', 'done-by-muse-1']], ['correct-by-name-1', 'muse', ['--revises', 'done-by-muse-1']],
      ['in-capitals-1', 'Hosted', []], ['follow-in-capitals', 'Hosted', ['--follows', 'done-by-muse-1']]])
      assert.equal(sentTo(await submit(id, worker, { flags })).agent, 'Muse', id);
  });

  test('an agent that has been asleep for longer than its token lasts is still connected', async () => {
    fs.writeFileSync(expireToken, '');
    assert.equal((await status()).trial_agent?.agent, 'Muse');
    assert.equal(sentTo(await submit('while-asleep-1', 'Muse')).agent, 'Muse');
    assert.equal(fs.existsSync(expireToken), false, 'the token expired');
  });

  test('a stored job stays a successful send when the note about its length cannot be made', async () => {
    fs.writeFileSync(noNote, '');
    const sent = await submit('no-note-1', 'Muse');
    assert.equal(sentTo(sent).agent, 'Muse');
    assert.equal(fs.existsSync(noNote), false, 'the note failed');
    assert.equal(JSON.parse(sent.stdout).job_length_note, undefined);
    assert.ok(JSON.parse((await submit('no-note-2', 'Muse')).stdout).job_length_note);
  });

  test('a job is not stored for an agent whose sign-in ended while the job was checked', async () => {
    fs.writeFileSync(endSignIn, '');
    refused(await submit('caught-between-1', 'Muse'), /no agent is connected to this trial/);
    assert.equal(fs.existsSync(endSignIn), false, 'the sign-in ended during the send');
    assert.notEqual((await cli(['get', 'caught-between-1', '--peek'])).code, 0, 'no job was made');
  });

  test('after another agent took its place, the name is refused for every kind of job, and old jobs still name who did them', async () => {
    await replaceWith(url, AGENTS.ChatGPT, 'ChatGPT');
    for (const [id, flags] of [['new-for-muse-1', []], ['follow-for-muse', ['--follows', 'done-by-muse-1']], ['correct-for-muse', ['--revises', 'done-by-muse-1']]]) {
      const sent = await submit(id, 'Muse', { flags });
      refused(sent, /Muse.{0,4} is not connected to this trial, so nothing was sent\. The one connected agent is ChatGPT/);
      assert.doesNotMatch(sent.all, /name one of these/);
    }
    const again = sentTo(await submit('done-by-muse-1', 'Muse'));
    assert.deepEqual([again.agent, again.signed_in_from], ['Muse', new URL(AGENTS.Muse).origin]);
    assert.match(again.note, /took the job\. Its sign-in has ended/);
    assert.equal(sentTo(await submit('in-capitals-1', 'Hosted')).agent, 'ChatGPT', 'a job that nobody took goes to the agent that is there now');
    assert.equal((await cli(['cancel', 'in-capitals-1'])).code, 0);
    assert.equal(sentTo(await submit('in-capitals-1', 'Hosted')), undefined, 'a job that ended before anybody took it went to nobody');
  });

  test('an agent that calls itself Muse at another address gets no job for Muse', async () => {
    await replaceWith(url, 'https://agent.meta.ai.example.com/cb', 'Muse');
    refused(await submit('for-false-muse', 'Muse'), /agent\.meta\.ai\.example\.com, which is not the known address of Muse/);
    assert.equal(sentTo(await submit('for-the-worker-1', 'hosted')).signed_in_from, 'https://agent.meta.ai.example.com');
  });
});
