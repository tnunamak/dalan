#!/usr/bin/env node
// routeDecision: one route, one caller pairing, the exact serving release -> {qualified, reasons, receipt_refs}. Read-only,
// never throws. The wake service and the bridge call it; they never read route records themselves.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {routeDecision} from '../qualification/route-decision.mjs';
import {loadRouteRecords, PACKET} from '../qualification/route-records.mjs';
import {writeRouteRecords} from '../src/test-support/route-records-fixture.mjs';

const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, {recursive: true});
const dir = fs.mkdtempSync(path.join(root, 'route-decision-'));
const RELEASE = 'a'.repeat(64);
const pass = message => console.log(`PASS ${message}`);
try {
  const fixtures = loadRouteRecords(new URL(`file://${writeRouteRecords(path.join(dir, 'cli'), {callers: ['cli']})}/`));
  const ask = (over = {}) => routeDecision({route_id: 'chatgpt-dots', paired_route: 'cli', serving_release_id: RELEASE, records: fixtures, ...over});

  const yes = ask();
  assert.equal(yes.qualified, true, JSON.stringify(yes));
  assert.deepEqual(yes.receipt_refs.map(r => r.scenario).sort(), [...PACKET, 'activation'].sort(), 'one receipt ref per packet scenario, plus the activation receipt Dots claims');
  for (const r of yes.receipt_refs) for (const key of ['receipt_id', 'work_id', 'evidence_ref']) assert.ok(r[key], `${key} on ${r.scenario}`);
  pass('a qualified pairing on its exact release says yes and names its receipts');

  const no = (over, pattern) => { const d = ask(over); assert.equal(d.qualified, false); assert.deepEqual(d.receipt_refs, []); assert.match(d.reasons.join(), pattern); return d; };
  no({serving_release_id: 'b'.repeat(64)}, /serving release/);
  no({serving_release_id: '0.9.86'}, /64-hex/);
  no({serving_release_id: undefined}, /64-hex/);
  no({paired_route: 'mcp-stdio'}, /no live receipt|pairing/);
  no({route_id: 'no-such-route'}, /no route record/);
  no({route_id: undefined}, /required/);
  no({paired_route: 'chatgpt-dots', route_id: 'muse-hosted'}, /./);
  pass('wrong release, label instead of digest, other caller, unknown or missing route: no, with a reason and no receipts');

  // A failing live receipt for this caller makes it a no; the receipt refs stay empty.
  const failing = fixtures.map(r => r.route.route_id !== 'chatgpt-dots' ? r
    : {...r, receipts: [...r.receipts, {...r.receipts[0], receipt_id: 'fx-late-fail', outcome: 'failed', work_id: 'fx_other_job', red_mutation: null}]});
  const broken = routeDecision({route_id: 'chatgpt-dots', paired_route: 'cli', serving_release_id: RELEASE, records: failing});
  assert.equal(broken.qualified, false);
  pass('a failing live receipt for the pairing is a no');

  // The committed records qualify nothing, and a requester route's pairing must be one it names.
  const committed = loadRouteRecords();
  assert.equal(routeDecision({route_id: 't3-child-worker-a', paired_route: 'chatgpt-dots', serving_release_id: RELEASE, records: committed}).qualified, false);
  assert.match(routeDecision({route_id: 't3-child-worker-a', paired_route: 'muse-hosted', serving_release_id: RELEASE, records: committed}).reasons.join(), /not a pairing/);
  assert.equal(routeDecision({route_id: 'chatgpt-dots', paired_route: 'cli', serving_release_id: RELEASE}).qualified, false, 'default records: nothing is qualified yet');
  // A reserved caller (Codex lane) is never a qualified pairing, even from a hand-edited record that carries its receipts.
  const reservedReceipts = fixtures.map(r => r.route.route_id !== 'chatgpt-dots' ? r : {...r, receipts: r.receipts.map(x => ({...x, paired_route: 'codex-lane'}))});
  assert.equal(routeDecision({route_id: 'chatgpt-dots', paired_route: 'codex-lane', serving_release_id: RELEASE, records: reservedReceipts}).qualified, false);
  // It never throws, whatever it is given.
  for (const bad of [null, 5, 'x', {records: 'nope'}, {route_id: 'chatgpt-dots', paired_route: 'cli', serving_release_id: RELEASE, records: [null]}])
    assert.doesNotThrow(() => routeDecision(bad));
  assert.equal(routeDecision({records: [null], route_id: 'chatgpt-dots', paired_route: 'cli', serving_release_id: RELEASE}).qualified, false);
  pass('committed records qualify nothing; a requester route answers only for its own pairing; bad input never throws');
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
console.log('PASS route-decision');
