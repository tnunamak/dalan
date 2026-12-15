// Route records for fixture bridges. Fixture evidence is not live evidence: these records exist only so a fixture
// bridge can exercise the qualified path. The committed records stay unqualified.
import fs from 'node:fs';
import path from 'node:path';
import {loadRouteRecords, PACKET, SCENARIO_T_IDS} from '../../qualification/route-records.mjs';

const qualify = (record, callers) => {
  const route = record.route, partners = route.role === 'worker' ? callers : [];
  const receipts = [];
  for (const paired_route of partners) for (const scenario of PACKET)
    receipts.push({receipt_id: `fx-${paired_route}-${scenario}`, scenario, scenario_id: SCENARIO_T_IDS[scenario],
      evidence_ref: `fixture-pass#${route.route_id}/${paired_route}/${scenario}`,
      red_mutation: {scenario_id: SCENARIO_T_IDS[scenario], description: 'fixture: the broken case', evidence_ref: `fixture-red#${route.route_id}/${paired_route}/${scenario}`}, paired_route, work_id: `fx_${route.route_id}_${paired_route}_${scenario}`.replaceAll('-', '_'),
      attempt_id: scenario === 'submit' ? null : `fx_attempt_${route.route_id}_${paired_route}_${scenario}`.replaceAll('-', '_'),
      store_binding: {method: 'bridge_db_readonly'}, outcome_kind: 'live', outcome: 'passed', issuer: 'wave-operator'});
  return {...record, qualification: {...record.qualification, state: 'passed_for_declared_scope'}, route: {...route, serving_release_id: 'a'.repeat(64)}, receipts};
};

/** Writes one record per route into dir. Each worker route carries live receipts for the listed callers only. */
export function writeRouteRecords(dir, {callers = []} = {}) {
  fs.mkdirSync(dir, {recursive: true});
  for (const record of loadRouteRecords())
    fs.writeFileSync(path.join(dir, `${record.route.route_id}.json`), JSON.stringify(callers.length ? qualify(record, callers) : record));
  return dir;
}
