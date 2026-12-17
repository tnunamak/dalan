// Route records for fixture bridges. Fixture evidence is not live evidence: these records exist only so a fixture
// bridge can exercise the qualified path. The committed records stay unqualified.
import fs from 'node:fs';
import path from 'node:path';
import {loadRouteRecords, PACKET, SCENARIO_T_IDS} from '../../qualification/route-records.mjs';
import {ACP_FACADE_ADAPTER, shippedFacadeFingerprint} from '../caller-route-status.mjs';

const RELEASE = 'a'.repeat(64);

const qualify = (record, callers, requesters) => {
  const route = record.route, partners = route.role === 'worker' ? callers : requesters.includes(route.route_id) ? route.pairing : [];
  const receipts = [];
  for (const paired_route of partners) for (const scenario of PACKET)
    receipts.push({receipt_id: `fx-${paired_route}-${scenario}`, wave_id: 'fx-wave', serving_release_id: RELEASE, scenario, scenario_id: SCENARIO_T_IDS[scenario],
      evidence_ref: `fixture-pass#${route.route_id}/${paired_route}/${scenario}`,
      red_mutation: {scenario_id: SCENARIO_T_IDS[scenario], description: 'fixture: the broken case', evidence_ref: `fixture-red#${route.route_id}/${paired_route}/${scenario}`}, paired_route, work_id: `fx_${route.route_id}_${paired_route}_${scenario}`.replaceAll('-', '_'),
      attempt_id: scenario === 'submit' ? null : `fx_attempt_${route.route_id}_${paired_route}_${scenario}`.replaceAll('-', '_'),
      store_binding: {method: 'bridge_db_readonly'}, outcome_kind: 'live', outcome: 'passed', issuer: 'wave-operator'});
  // A worker route that claims activation also needs the activated run of each listed caller: the submitted work, woken again.
  if (route.activation_claimed) for (const paired_route of partners) {
    const [submit] = receipts.filter(r => r.paired_route === paired_route && r.scenario === 'submit');
    receipts.push({...submit, receipt_id: `fx-${paired_route}-activation`, scenario: 'activation', scenario_id: SCENARIO_T_IDS.activation,
      evidence_ref: `fixture-pass#${route.route_id}/${paired_route}/activation`,
      red_mutation: {scenario_id: SCENARIO_T_IDS.activation, description: 'fixture: the broken case', evidence_ref: `fixture-red#${route.route_id}/${paired_route}/activation`},
      attempt_id: `fx_attempt_${route.route_id}_${paired_route}_activation`.replaceAll('-', '_'), wake_enabled: true,
      activated_run: {work_id: submit.work_id, attempt_id: `fx_attempt_${route.route_id}_${paired_route}_activation`.replaceAll('-', '_'), target: route.activation_target}});
  }
  // A qualified ACP facade route pins the facade it ran against (src/caller-route-status.mjs); the fixture pins this checkout's.
  const pins = record.adapter_id === ACP_FACADE_ADAPTER ? {...record.pins, catalog_fingerprint: shippedFacadeFingerprint()} : record.pins;
  return {...record, pins, qualification: {...record.qualification, state: 'passed_for_declared_scope'}, route: {...route, serving_release_id: RELEASE}, receipts};
};

/** Writes one record per route into dir. Each worker route carries live receipts for the listed callers only, and each listed requester route (e.g. a T3 child route) for its own paired worker. */
export function writeRouteRecords(dir, {callers = [], requesters = []} = {}) {
  fs.mkdirSync(dir, {recursive: true});
  for (const record of loadRouteRecords())
    fs.writeFileSync(path.join(dir, `${record.route.route_id}.json`), JSON.stringify(callers.length || requesters.length ? qualify(record, callers, requesters) : record));
  return dir;
}
