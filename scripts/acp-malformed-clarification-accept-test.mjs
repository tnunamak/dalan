import { withAnswerReceipt, ownerQuestionReadback } from '../src/answer-owner-receipt.mjs';
import { liveClaimQuestions } from '../src/live-claim-questions.mjs';
import { quoted, REPORT_NOTICE_LINE, workerLines } from '../src/owner-report-return.mjs';
import { terminalSafe } from '../src/terminal-safe.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compileFunction } from 'node:vm';
import { answerThroughJournal, journalPath, readJournal } from '../src/answer-journal.mjs';

const src = await readFile(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
const start = src.indexOf('async function handleQuestions(');
const end = src.indexOf('async function readRowOrThrow(', start);
assert.ok(start >= 0 && end > start, 'expected the production requester handler');
const chatSafe = /^const chatSafe = .*?\)\);/m.exec(src)?.[0];
assert.ok(chatSafe, 'the adapter defines chatSafe');
const stateDir = await mkdtemp(path.join(tmpdir(), 'dalan-acp-answer-'));
try {
  const rid = 'fixture-clarification-job';
  const question = { question_id: 'fixture-q', text: 'Choose one', epoch: 1, claim_id: 'claim_fixture' };
  const row = { status: 'claimed', protocol_revision: 1,
    claim: { state: 'active', epoch: 1, claim_id: question.claim_id, lease_expires_at: new Date(Date.now() + 60_000).toISOString() } };
  const posts = [];
  const call = async (route, id, options) => {
    assert.equal(id, rid);
    if (route.startsWith('/questions?')) return { request_id:rid, questions: [question] };
    assert.equal(route, '/answer');
    assert.equal(options.method, 'POST');
    posts.push(options.payload);
    question.answer = options.payload.text ?? options.payload.answer;
    question.answered_at = new Date().toISOString();
    return withAnswerReceipt({request_id:rid,question_id:question.question_id,answered:true},options.payload);
  };
  const handler = compileFunction(chatSafe + '\nlet elicitationUnsupported = false;\n' + src.slice(start, end) + '\nreturn handleQuestions;',
    ['path','P','call','readRowOrThrow','readJournal','journalPath','answerThroughJournal','acp','liveClaimQuestions','ownerQuestionReadback','quoted','REPORT_NOTICE_LINE','workerLines','terminalSafe'])(
    path, { stateDir }, call, async () => row, readJournal, journalPath, answerThroughJournal,
    { methods: { client: { elicitation: { create: 'fixture-ask' } } } }, liveClaimQuestions,ownerQuestionReadback, quoted, REPORT_NOTICE_LINE, workerLines, terminalSafe);
  const responses = [{ action: 'accept', content: { answer: '   ' } }, { action: 'accept', content: { answer: 'valid' } }];
  const client = { request: async () => responses.shift() };
  const ctl = { pending: { rid } };
  const file = journalPath(path.join(stateDir, 'answers'), rid, question.question_id);
  const notices = [];
  const say = async (_session, text) => notices.push(text);
  await handler({ id: 'session-fixture' }, ctl, say, client, {});
  assert.equal(posts.length, 0);
  assert.equal(readJournal(file, rid, question.question_id), null);
  assert.equal(ctl.askedQuestions?.has(question.question_id) ?? false, false);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /still open/);
  await handler({ id: 'session-fixture' }, ctl, say, client, {});
  assert.equal(posts.length, 1);
  assert.equal(readJournal(file, rid, question.question_id)?.state, 'committed');
  assert.equal(ctl.askedQuestions?.has(question.question_id), true);

  question.question_id = 'fixture-repeated';
  delete question.answer;
  delete question.answered_at;
  const previousNotices = notices.length;
  responses.push({ action: 'accept', content: { answer: '' } },
    { action: 'accept', content: { answer: ['not text'] } }, { action: 'accept', content: { answer: 'unused' } });
  for (let i = 0; i < 3; i++) await handler({ id: 'session-fixture' }, ctl, say, client, {});
  assert.equal(posts.length, 1, 'invalid responses never reach /answer');
  assert.equal(responses.length, 1, 'after one retry the open question is held');
  assert.equal(notices.length, previousNotices + 1);
  assert.equal(readJournal(journalPath(path.join(stateDir, 'answers'), rid, question.question_id), rid, question.question_id), null);
  // M-431: bridge expires_at is compared with bridge time, not the requester clock.
  const bridgeNow = Date.now();
  const parked = expires => ({ question_id: 'parked-skew', park: { state: 'parked', expires_at: new Date(expires).toISOString() } });
  const queued = bridge_time => ({ status: 'queued', bridge_time: new Date(bridge_time).toISOString() });
  assert.equal(liveClaimQuestions(queued(bridgeNow + 3_600_000), [parked(bridgeNow + 1_800_000)]).length, 0,
    'requester clock behind bridge must not offer a question already expired on the bridge');
  assert.equal(liveClaimQuestions(queued(bridgeNow - 3_600_000), [parked(bridgeNow - 1_800_000)]).length, 1,
    'requester clock ahead of bridge must not hide a question still live on the bridge');
} finally { await rm(stateDir, { recursive: true, force: true }); }
