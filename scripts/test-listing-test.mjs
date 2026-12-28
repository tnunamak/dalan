// Every test file must run in the suite: it is listed in scripts/test-segments.json (directly or by a *.ext glob),
// or it is named below with the reason it is left out.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const NOT_IN_SUITE = {
  'scripts/release/rehearse-upgrade-test.mjs': 'runs through package-contents-test.mjs',
  'scripts/acceptance/grade-run.test.mjs': 'runs through package-contents-test.mjs',
  'scripts/release/upgrade-0991-test.mjs': 'runs through package-contents-test.mjs',
  'scripts/acp-malformed-clarification-accept-test.mjs': 'runs through case 108 of acp-review-test.mjs',
  'scripts/update-probe-unsettled-scratch-test.mjs': 'runs through service-update-runtime-test.mjs',
  'scripts/service-update-probe-deadline-test.mjs': 'runs through service-update-runtime-test.mjs',
  'scripts/w4-darwin-boot-clock.test.mjs': 'runs through w4-clock.test.mjs',
  'scripts/test-performance.test.mjs': 'runs in the Performance policy PR job',
  'scripts/hosted-test-shards-test.mjs': 'runs through test-performance.test.mjs',
  'scripts/request-log-material-test.mjs': 'machine-speed scan thresholds run only on demand: npm run test:perf (the suite runs request-log-ratio-test.mjs)',
};
const isTest = file => /(-test|\.test|-e2e)\.mjs$/.test(file);
const walk = dir => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? (['node_modules', '__pycache__'].includes(entry.name) ? [] : walk(path.join(dir, entry.name))) : [path.join(dir, entry.name)]);

const listed = new Set();
for (const segment of JSON.parse(fs.readFileSync(path.join(root, 'scripts/test-segments.json'), 'utf8'))) {
  for (const word of segment.split(/\s+/)) {
    if (!/\.mjs$/.test(word)) continue;
    if (!word.includes('*')) { listed.add(path.normalize(word)); continue; }
    const dir = path.dirname(word), pattern = new RegExp(`^${path.basename(word).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`);
    for (const name of fs.readdirSync(path.join(root, dir))) if (pattern.test(name)) listed.add(path.join(dir, name));
  }
}

const tests = ['scripts', 'packages', 'integrations', 'src'].filter(dir => fs.existsSync(path.join(root, dir))).flatMap(walk).filter(isTest);
const missing = tests.filter(file => !listed.has(file) && !(file in NOT_IN_SUITE));
assert.deepEqual(missing, [], 'test files that never run: add each to scripts/test-segments.json, or to NOT_IN_SUITE with a reason');
for (const [file, reason] of Object.entries(NOT_IN_SUITE)) {
  assert.ok(tests.includes(file), `NOT_IN_SUITE names a file that does not exist: ${file}`);
  assert.ok(reason.trim(), `NOT_IN_SUITE needs a reason for ${file}`);
}
console.log(`PASS every one of ${tests.length} test files runs in the suite`);

// A direct Workspace fixture may use the default worktrees path before it makes
// its own folder. Keep the existing stand-in tests visible until audited; a new
// one must explicitly choose its home/root instead of inheriting the caller's.
const pendingWorkspaceHomeReview = new Set([
  'scripts/builtin-claim-admission-e2e.mjs',
  'scripts/w2-verification-gate-test.mjs',
  'scripts/check-metadata-test.mjs',
  'scripts/prepared-env-test.mjs',
  'scripts/checker-lanes.test.mjs',
  'scripts/whole-repo-read-scope-test.mjs',
  'scripts/restart-seven-jobs-test.mjs',
  'scripts/delegated-result-transaction-test.mjs',
  'scripts/claim-fence-await-race-e2e.mjs',
  'scripts/finish-handoff-test.mjs',
  'scripts/claim-binding-followups-e2e.mjs',
  'scripts/patch-evidence-binding-test.mjs',
  'scripts/w2-inbox-dispositions-test.mjs',
  'scripts/check-companions-binding-test.mjs',
  'scripts/delegated-result-receipts-test.mjs',
  'src/w5-owner-plan-receipt.test.mjs',
  'src/uploaded-apply-patch.test.mjs',
  'src/route-authz.test.mjs',
]);
const workspaceHomeProblem = (file, source) => {
  if (!/\b(?:Workspace\.prototype|new\s+Workspace\s*\()/.test(source)) return null;
  if (/import[^\n]*['"][^'"]*test-support\/isolated-home\.mjs['"]/.test(source)) return null;
  const staticWorkspace = /^import[ \t].*workspace\.mjs/m.test(source);
  if (!staticWorkspace && /process\.env\.(?:HOME|DALAN_WORKSPACE_ROOT|DOT_BRIDGE_WORKSPACE_ROOT)\s*=|Object\.assign\(process\.env,\{[^\n]*(?:HOME|DALAN_WORKSPACE_ROOT|DOT_BRIDGE_WORKSPACE_ROOT):|(?:env:|env\s*=)\s*\{[^\n]*(?:HOME|DALAN_WORKSPACE_ROOT|DOT_BRIDGE_WORKSPACE_ROOT):/.test(source)) return null;
  return `${file}: fixture may write to HOME/.tmp/dalan/worktrees (or legacy dot-bridge); import isolated-home.mjs before product modules`;
};
assert.match(workspaceHomeProblem('fixture-test.mjs', 'const ws = new Workspace(store, false);'), /fixture-test\.mjs:.*worktrees/);
assert.match(workspaceHomeProblem('fixture-test.mjs', "import {Workspace} from './workspace.mjs';\nprocess.env.HOME=home;\nnew Workspace(store,false);"), /fixture-test\.mjs:/);
assert.equal(workspaceHomeProblem('fixture-test.mjs', "import '../src/test-support/isolated-home.mjs';\nconst ws = new Workspace(store, false);"), null);
const homeRisks = tests.filter(file=>!pendingWorkspaceHomeReview.has(file))
  .map(file=>workspaceHomeProblem(file,fs.readFileSync(path.join(root,file),'utf8'))).filter(Boolean);
assert.deepEqual(homeRisks, [], 'new Workspace fixtures must not write to the invoking home');

// Exercise the helper on a stand-in, with an empty disposable invoking home.
const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-home-guard-'));
try {
  const invoking = path.join(outer, 'caller'), temp = path.join(outer, 'scratch');
  fs.mkdirSync(path.join(invoking, '.tmp/dot-bridge'), { recursive:true });
  fs.mkdirSync(temp);
  const env = { ...process.env, HOME: invoking, USERPROFILE: invoking, TMPDIR:temp, TEMP:temp, TMP:temp };
  for (const key of ['NODE_OPTIONS','DALAN_WORKSPACE_ROOT','DOT_BRIDGE_WORKSPACE_ROOT']) delete env[key];
  const fixture = `await import(${JSON.stringify(pathToFileURL(path.join(root,'src/test-support/isolated-home.mjs')).href)});
    const {Workspace}=await import(${JSON.stringify(pathToFileURL(path.join(root,'src/workspace.mjs')).href)});
    new Workspace({},false);
    console.log(process.env.HOME);`;
  const child = spawnSync(process.execPath, ['--input-type=module','-e',fixture], {env,encoding:'utf8'});
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.trim().startsWith(temp + path.sep), 'fixture home belongs to the test scratch');
  assert.equal(fs.existsSync(path.join(invoking,'.tmp/dot-bridge/worktrees')), false, 'invoking home has no new worktrees');
  assert.deepEqual(fs.readdirSync(temp), [], 'fixture home is removed at process exit');
} finally { fs.rmSync(outer,{recursive:true,force:true}); }
