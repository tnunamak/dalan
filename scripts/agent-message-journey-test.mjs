#!/usr/bin/env node
// An agent without a job writes to its owner; the owner finds, reads and answers it in the CLI; the agent gets the answer.
// A real bridge process, the real sign-in of a worker, and the real command. No chat thread is set, so the inbox is the only way.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Bridge } from './w6a-bridge-fixture.mjs';

let root, bridge, lark, duet, first;
const words = 'I can take the second part too.\nShall I?';
const call = async (access, name, args) => { const out = await bridge.tool(access, name, args); assert.equal(out.error, false, out.text); return JSON.parse(out.text); };
const cli = (...args) => { const out = bridge.cli(args); assert.equal(out.code, 0, out.stderr + out.stdout); return out; };

before(async () => {
  root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'agent-message-'));
  bridge = new Bridge(root, { lark: {}, duet: {} });
  await bridge.start();
  lark = (await bridge.pair('lark')).access; duet = (await bridge.pair('duet')).access;
});
after(async () => { await bridge?.stop(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

test('an agent with no job and no special right writes, and learns that the message is saved', async () => {
  assert.deepEqual((await call(lark, 'list_pending', {})).assignments, []);
  first = await call(lark, 'notify_owner', { text: words });
  assert.match(first.message_id, /^amsg_/); assert.equal(first.state, 'stored');
});

test('the inbox lists it until it is opened; a look with --peek does not open it', async () => {
  assert.match(cli('inbox').stdout, new RegExp(`${first.message_id}.*lark`));
  const listed = cli('inbox', '--json').json().agent_messages;
  assert.equal(listed.total, 1); assert.equal(listed.items[0].worker, 'lark');
  assert.equal(cli('get', first.message_id, '--peek', '--json').json().text, words);
  assert.equal(cli('inbox', '--json').json().agent_messages.total, 1);
  assert.equal(cli('get', first.message_id, '--json').json().text, words);
  assert.equal(cli('inbox', '--json').json().agent_messages, undefined);
});

test('the answer reaches the agent that wrote, with the ID of its message, and nobody else', async () => {
  cli('tell', '--reply', first.message_id, 'Yes, take it.', '--json');
  const got = (await call(lark, 'list_pending', {})).assignments.find(item => item.in_reply_to === first.message_id);
  assert.ok(got, 'the answer is in list_pending');
  assert.equal((await call(lark, 'get', { request_id: got.message_id })).message.text, 'Yes, take it.');
  assert.doesNotMatch(JSON.stringify(await call(duet, 'list_pending', {})), new RegExp(first.message_id));
  assert.equal(cli('get', first.message_id, '--json').json().replies[0].text, 'Yes, take it.');
});

test('an answer to a message that does not exist, or with a second addressee, is refused', () => {
  assert.notEqual(bridge.cli(['tell', '--reply', 'amsg_00000000-0000-4000-8000-000000000000', 'Hello']).code, 0);
  assert.notEqual(bridge.cli(['tell', '--reply', first.message_id, '--worker', 'duet', 'Hello']).code, 0);
});
