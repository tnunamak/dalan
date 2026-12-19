import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {canonicalDigest} from './comparison-freeze.mjs';
import {comparisonProblem} from './lib/release-capacity-claims.mjs';
import {comparisonResult} from "./comparison-analyze.mjs";
import {fixtureManifest,fixtureEvidence} from "./lib/comparison-test-fixture.mjs";
import {capacityClaimViolations} from "./lib/release-capacity-claims.mjs";

test('a claimed progress verdict plus a matching manifest checksum is not comparison evidence',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'comparison-preregistered-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'qualification/comparison');
  fs.mkdirSync(dir,{recursive:true});
  const manifest={sample_size:12};
  fs.writeFileSync(path.join(dir,'manifest.json'),JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify({manifest_digest:canonicalDigest(manifest),verdict:'progress_supported'}));
  assert.ok(comparisonProblem(root,'qualification/comparison/result.json'));
});

test('installed comparison remains open even with consistent caller assertions',()=>{
  const manifest=fixtureManifest();
  const evidence={...fixtureEvidence(manifest),owner_approved:true,installed_evidence_verified:true,
    safety_observations:{issuer:'self-reported',status:'qualified'}};
  const {report}=comparisonResult(manifest,evidence,canonicalDigest(manifest),'fixture-evidence.json');
  assert.equal(report.verdict,'claim_open');
  assert.equal(report.measure.id,'accepted_and_used_by_deadline');
  assert.equal(report.offline_arithmetic.verdict,'thresholds_met');
  assert.ok(report.failed_conditions.includes('installed_comparison_evidence_unverified'));
  assert.ok(report.failed_conditions.includes('comparison_owner_approval_unverified'));
});

test('an offline comparison does not license a different measured claim or installed safety',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'comparison-claims-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'qualification/comparison');
  fs.mkdirSync(dir,{recursive:true});
  const manifest=fixtureManifest(), evidence=fixtureEvidence(manifest);
  const {seal}=comparisonResult(manifest,evidence,canonicalDigest(manifest),'evidence.json');
  for(const [file,data] of [['manifest.json',manifest],['evidence.json',evidence],['result.json',seal]])
    fs.writeFileSync(path.join(dir,file),JSON.stringify(data));
  for(const claim of ['Dalan finishes more jobs per hour','The installed bridge sustains 50 completed jobs per hour',
    'The installed bridge was verified safe','The installed bridge is safe','The study found zero wrong-owner effects']) {
    const [violation]=capacityClaimViolations(`- ${claim} (qualification/comparison/result.json).`,{root});
    assert.equal(violation?.code,'installed_comparison_evidence_unverified',claim);
  }
});
