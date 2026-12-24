#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'acorn';
import { planAffectedOrdinals } from './test-affected.mjs';

const root = path.resolve(import.meta.dirname, '..');

function* sources(dir, prefix = '') {
  for (const entry of readdirSync(path.join(dir, prefix), {withFileTypes:true})) {
    const file = path.join(prefix, entry.name);
    if (entry.isDirectory() && !['node_modules', '__pycache__'].includes(entry.name)) yield* sources(dir, file);
    else if (entry.isFile() && /\.(?:[cm]?js|sh)$/.test(entry.name)) yield file;
  }
}

// Source analysis only: an observation consumes the timer's entire window.
// A timer that rejects a pending operation is a guard, not a fixture wait.
function fixtureWaitCost(source, file) {
  const shell = [...source.matchAll(/\bsleep[ \t]+(\d+(?:\.\d+)?)(?=[^\w.]|$)/g)];
  let count = shell.length, ms = shell.reduce((sum, [, seconds]) => sum + Math.ceil(Number(seconds) * 1000), 0);
  if (file.endsWith('.sh')) return [count, ms];

  const tree = parse(source, {ecmaVersion:'latest', sourceType:'module', allowHashBang:true});
  const parents = new Map(), nodes = [], bindings = new Map(), functions = new Map();
  const ownScope = n => n?.type === 'Program' || n?.type === 'BlockStatement' || /Function/.test(n?.type ?? '');
  function walk(node, parent) {
    parents.set(node,parent);
    nodes.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) walk(child,node);
      } else if (value?.type) walk(value,node);
    }
  }
  walk(tree,null);
  const ancestors = function* (node) {
    for (let n=parents.get(node); n; n=parents.get(n)) yield n;
  };

  // Lexical binding: an identifier only denotes a promise handler when no
  // intervening scope binds the same name (nested parameter, destructured
  // parameter, block declaration, catch/for binding, hoisted var, ...).
  const patternNames = (pattern, out = new Set()) => {
    if (!pattern) return out;
    if (pattern.type === 'Identifier') out.add(pattern.name);
    else if (pattern.type === 'ObjectPattern')
      for (const prop of pattern.properties) patternNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
    else if (pattern.type === 'ArrayPattern') for (const el of pattern.elements) patternNames(el, out);
    else if (pattern.type === 'RestElement') patternNames(pattern.argument, out);
    else if (pattern.type === 'AssignmentPattern') patternNames(pattern.left, out);
    return out;
  };
  const declarationNames = (stmt, out = new Set()) => {
    if (stmt?.type === 'VariableDeclaration') for (const d of stmt.declarations) patternNames(d.id, out);
    else if ((stmt?.type === 'FunctionDeclaration' || stmt?.type === 'ClassDeclaration') && stmt.id) out.add(stmt.id.name);
    return out;
  };
  // A var hoists to its nearest function or class static block, so the walk
  // stops at both: a var inside a nested static block binds only there.
  const hoistsVar = (root, name) => {
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n?.type || (n !== root && (/Function/.test(n.type) || n.type === 'StaticBlock'))) continue;
      if (n.type === 'VariableDeclaration' && n.kind === 'var' && declarationNames(n).has(name)) return true;
      for (const value of Object.values(n)) {
        if (Array.isArray(value)) {
          for (const child of value) if (child?.type) stack.push(child);
        } else if (value?.type) stack.push(value);
      }
    }
    return false;
  };
  function scopeBinds(scope, name) {
    if (/Function/.test(scope.type)) {
      if (scope.type === 'FunctionExpression' && scope.id?.name === name) return true;
      if (scope.params.some(param => patternNames(param).has(name))) return true;
      return hoistsVar(scope.body, name);
    }
    if (scope.type === 'CatchClause') return patternNames(scope.param).has(name);
    if (['ForStatement','ForInStatement','ForOfStatement'].includes(scope.type)) {
      const decl = scope.init ?? scope.left;
      return decl?.type === 'VariableDeclaration' && declarationNames(decl).has(name);
    }
    if (scope.type === 'StaticBlock')
      return (scope.body ?? []).some(stmt => declarationNames(stmt).has(name)) || hoistsVar(scope, name);
    if (scope.type === 'BlockStatement' || scope.type === 'Program')
      return (scope.body ?? []).some(stmt => declarationNames(stmt).has(name));
    if (scope.type === 'SwitchStatement')
      return scope.cases.some(c => c.consequent.some(stmt => declarationNames(stmt).has(name)));
    if (scope.type === 'ClassDeclaration' || scope.type === 'ClassExpression') return scope.id?.name === name;
    return false;
  }
  const isReference = x => {
    const parent = parents.get(x);
    if (!parent) return false;
    if (parent.type === 'MemberExpression' && parent.property === x && !parent.computed) return false;
    if (['Property','MethodDefinition','PropertyDefinition'].includes(parent.type) &&
        parent.key === x && !parent.computed && parent.value !== x) return false;
    if (['LabeledStatement','BreakStatement','ContinueStatement'].includes(parent.type) && parent.label === x) return false;
    if (parent.type === 'VariableDeclarator' && parent.id === x) return false;
    if (/Function/.test(parent.type) && parent.id === x) return false;
    if (/^(?:Import|Export)/.test(parent.type)) return false;
    return true;
  };
  // True when identifier x resolves to the executor parameter `param`,
  // i.e. no scope between x and the executor shadows the name.
  const refersTo = (x, param, executor) => {
    if (x?.type !== 'Identifier' || !param || x.name !== param.name || !isReference(x)) return false;
    for (const scope of ancestors(x)) {
      if (scope === executor) return true;
      if (scopeBinds(scope, x.name)) return false;
    }
    return false;
  };
  const method = (node, object, name) => node?.type === 'MemberExpression' && !node.computed &&
    node.object.name === object && node.property.name === name;
  const resolveCall = (node, names) => {
    const name = node?.type === 'Identifier' ? node.name : !node?.computed && node?.property?.name;
    return names.has(name);
  };
  for (const n of nodes) {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) {
      const scope = [...ancestors(n)].find(ownScope);
      if (!bindings.has(scope)) bindings.set(scope,new Map());
      bindings.get(scope).set(n.id.name,n.init);
    }
    if (n.type === 'FunctionDeclaration' && n.id) {
      const scope = [...ancestors(n)].find(ownScope);
      if (!functions.has(scope)) functions.set(scope,new Map());
      functions.get(scope).set(n.id.name,n);
    }
  }
  const bound = (n, table) => n?.type === 'Identifier' &&
    [...ancestors(n)].map(p=>table.get(p)?.get(n.name)).find(Boolean);
  function number(n, depth=0) {
    if (depth > 8) return NaN;
    if (n?.type === 'Literal' && typeof n.value === 'number') return n.value;
    if (n?.type === 'Identifier') return number(bound(n,bindings), depth+1);
    if (n?.type === 'BinaryExpression' && ['*','+','-','/'].includes(n.operator)) {
      const a=number(n.left,depth+1), b=number(n.right,depth+1);
      return n.operator==='*' ? a*b : n.operator==='+' ? a+b : n.operator==='-' ? a-b : a/b;
    }
    return NaN;
  }
  const charge = n => {
    const amount=number(n);
    count++;
    if (Number.isFinite(amount) && amount > 0) ms+=Math.ceil(amount);
  };
  const promiseTimers = new Set(['sleep','sleepMs','waitMs','delay']);
  const promiseNamespaces = new Set();
  const eventsOnce = new Set(['once']);
  for (const n of tree.body.filter(n => n.type === 'ImportDeclaration')) {
    for (const arm of n.specifiers) {
      if (/^(?:node:)?timers\/promises$/.test(n.source.value)) {
        if (arm.imported?.name === 'setTimeout') promiseTimers.add(arm.local.name);
        if (arm.type === 'ImportNamespaceSpecifier') promiseNamespaces.add(arm.local.name);
      }
      if (/^(?:node:)?events$/.test(n.source.value) && arm.imported?.name === 'once') eventsOnce.add(arm.local.name);
    }
  }
  const promised = n => n?.type === 'NewExpression' && n.callee.name === 'Promise';
  const calls = nodes.filter(n=>n.type==='CallExpression');
  const insideResolver = (callback, param, executor) => refersTo(callback, param, executor) ||
    (callback && /Function/.test(callback.type) &&
      calls.some(n=>refersTo(n.callee, param, executor) && n.start>=callback.start && n.end<=callback.end));
  const abort = n => n?.type==='CallExpression' && method(n.callee,'AbortSignal','timeout');
  // Do not treat a race whose only possible observations are timers as a guard.
  // Follow local aliases and promise chains so wrapping a delay in .then() or a
  // local Promise constructor does not turn it into a readiness observation.
  function timerOnly(n, seen = new Set()) {
    if (!n || seen.has(n)) return false;
    const next = new Set(seen).add(n);
    if (n.type==='Identifier') return timerOnly(bound(n,bindings),next);
    if (promised(n)) {
      const executor=n.arguments[0];
      if (!executor || !/Function/.test(executor.type)) return false;
      const handlers=executor.params.slice(0,2).filter(p=>p.type==='Identifier');
      const uses=nodes.filter(x=>x.type==='Identifier' && x.start>=executor.body.start &&
        x.end<=executor.body.end && handlers.some(p=>refersTo(x,p,executor)));
      return uses.length>0 && uses.every(x=>[...ancestors(x)].some(parent=>{
        if(parent.type!=='CallExpression')return false;
        const callback=parent.arguments[0];
        if (callback===x || (callback?.start<=x.start && x.end<=callback?.end)) {
          if (parent.callee.name==='setTimeout' && !promiseTimers.has(parent.callee.name)) return true;
        }
        if (parent.callee.type!=='MemberExpression'||parent.callee.property.name!=='addEventListener'||
            parent.arguments[0]?.value!=='abort') return false;
        const listener=parent.arguments[1], signal=parent.callee.object;
        return listener?.start<=x.start && x.end<=listener?.end && (abort(signal)||abort(bound(signal,bindings)));
      }));
    }
    if (n.type!=='CallExpression') return false;
    if (method(n.callee,'Promise','race')||method(n.callee,'Promise','all')||method(n.callee,'Promise','any')||
        method(n.callee,'Promise','allSettled')) {
      const arms=n.arguments[0];
      return arms?.type==='ArrayExpression' && arms.elements.length>0 && arms.elements.every(arm=>timerOnly(arm,next));
    }
    if (resolveCall(n.callee,promiseTimers) ||
        (n.callee.type==='MemberExpression' && n.callee.property.name==='setTimeout' && promiseNamespaces.has(n.callee.object.name))) return true;
    if (resolveCall(n.callee,eventsOnce) && n.arguments[1]?.value==='abort') {
      const signal=n.arguments[0];
      return abort(signal)||abort(bound(signal,bindings));
    }
    return n.callee.type==='MemberExpression' &&
      ['then','catch','finally','unref'].includes(n.callee.property.name) && timerOnly(n.callee.object,next);
  }
  // These expressions bound an independent readiness/exit operation.
  const raceGuards = new Set();
  for (const n of calls) {
    if (!method(n.callee,'Promise','race') || n.arguments[0]?.type!=='ArrayExpression') continue;
    const arms=n.arguments[0].elements.filter(Boolean);
    if (!arms.some(arm=>!timerOnly(arm))) continue;
    for (const item of arms) {
      raceGuards.add(item);
      const binding=bound(item,bindings);
      if (binding) raceGuards.add(binding);
    }
  }
  const timedGuard = n => {
    if (raceGuards.has(n)) return true;
    const method=parents.get(n), chain=parents.get(method);
    return method?.type==='MemberExpression' &&
      ['then','catch','finally','unref'].includes(method.property.name) && chain?.type==='CallExpression' &&
      raceGuards.has(chain);
  };
  const windows = new Set(), wrappers = new Map();
  const chargeAtCall = (window, delay) => {
    const f=[...ancestors(window)].find(p=>/Function/.test(p.type));
    const param=f?.params.findIndex(p => p.type==='Identifier' && p.name===delay?.name);
    if (param>=0 && (f.id || parents.get(f)?.type==='VariableDeclarator')) wrappers.set(f,param);
    else charge(delay);
  };
  for (const n of calls) {
    let signal;
    if (timedGuard(n)) continue;
    if (resolveCall(n.callee,eventsOnce) && n.arguments[1]?.value === 'abort') signal=n.arguments[0];
    if (n.callee.type === 'MemberExpression' && n.callee.property.name === 'addEventListener' &&
        n.arguments[0]?.value === 'abort') {
      const promise=[...ancestors(n)].find(promised);
      const executor=promise?.arguments[0], resolver=executor?.params?.[0];
      if (resolver?.name && !timedGuard(promise) && insideResolver(n.arguments[1],resolver,executor)) signal=n.callee.object;
    }
    const timer=abort(signal) ? signal : bound(signal,bindings);
    if (!abort(timer) || windows.has(timer)) continue;
    windows.add(timer);
    chargeAtCall(timer,timer.arguments[0]);
  }
  // Callback timers only count when a promise actually waits for that timer.
  // If another branch can resolve it (banner, socket, exit), it is a guard.
  for (const n of calls) {
    if (!(n.callee.type==='Identifier' && n.callee.name==='setTimeout') ||
        promiseTimers.has(n.callee.name) || parents.get(n)?.type==='AwaitExpression') continue;
    const promise=[...ancestors(n)].find(promised), callback=promise?.arguments[0];
    const resolver=callback?.params?.[0];
    if (!resolver?.name || !insideResolver(n.arguments[0],resolver,callback) || timedGuard(promise)) continue;
    // A resolver outside this timer is a second exit path. Other resolver
    // references inside the one timer callback (e.g. a delayed mock read) are fine.
    // Identifiers shadowed by a nested binding are not this resolver.
    if (nodes.some(x => x!==resolver && refersTo(x,resolver,callback) &&
        x.start>=callback.start && x.end<=callback.end && (x.start<n.start || x.end>n.end))) continue;
    chargeAtCall(promise,n.arguments[1]);
  }
  for (const n of calls) {
    if (timedGuard(n)) continue;
    const wrapped=bound(n.callee,bindings) || bound(n.callee,functions);
    if (wrappers.has(wrapped)) { charge(n.arguments[wrappers.get(wrapped)]); continue; }
    if (resolveCall(n.callee,promiseTimers) ||
        (n.callee.type==='MemberExpression' && n.callee.property.name==='setTimeout' && promiseNamespaces.has(n.callee.object.name)) ||
        (n.callee.name==='setTimeout' && parents.get(n)?.type==='AwaitExpression')) charge(n.arguments[0]);
  }
  return [count, ms];
}

// Each check names the measured decision and the cost of undoing it.
// Count call sites where a removed startup or database open could hide behind
// an otherwise identical fixture API. Independent lifecycle checks stay in scope.
const fixtureContracts = [
  ['dalan-try-test', 'one persisted trial home', 'EOF, saved-route refusals and restart share two real bridge starts',
    source => {
      const trial = source.match(/^test\('one persisted trial home[^]*?^\}\);/m)?.[0] ?? '';
      const attempts = trial.match(/\bstart(?:Auto)?Try\(/g)?.length ?? 0;
      const portless = (trial.match(/startTry\(\['--home',\s*home\]\)/g)?.length ?? 0) === 4;
      const changedRoute = (trial.match(/startTry\(\['--home',\s*home,\s*'--port',\s*String\(other\)\]\)/g)?.length ?? 0) === 1;
      return attempts === 5 && portless && changedRoute &&
        (trial.match(/await t\.test\(/g)?.length ?? 0) === 3 &&
        trial.includes('the occupied-port fixture is closed before rebind');
    }],
  ['claim-binding-followups-e2e', 'one native bridge for the held workspace matrix',
    'each isolated case can reuse the authenticated bridge and clean up its own claims and grants',
    source => /workspaceBridge\s*\?\?=\s*fixture\(/.test(source) &&
      (source.match(/await workspaceFixture\(t\)/g)?.length ?? 0) === 2],
  ['backup-recipe-test', 'one successful backup fixture',
    'restore rejection cases can copy one backup instead of starting another bridge',
    source => /if \(sharedSuccessfulBackup\) return sharedSuccessfulBackup/.test(source) &&
      /const shared = successfulBackupFixture\(\)/.test(source) &&
      /copyTreePreservingModes\(shared\.dir, dir\)/.test(source)],
  ['finish-handoff-test', 'condition-based lease waits and one live bridge',
    'watch for requeue and stop the previous server before starting its replacement',
    source => /await bridge\?\.stop\(\);\s*bridge = await startBridge\(/.test(source) &&
      (source.match(/await \w+\.awaitRequeue\(/g)?.length ?? 0) >= 5],
  ['drained-slot-test', 'wait for process exit and slot ownership',
    'observe the replacement slot and reap the child as soon as it exits',
    source => /await first\.exit/.test(source) && /while \([^\n]*!replacementOwnsSlot\(\)/.test(source)],
  ['acp-e2e', 'observe repository preparation',
    'let the Git readiness and release barriers drive cancellation without waiting out a timer',
    source => source.includes('existsSync(gitEntered)') && source.includes('writeFile(gitReleased,')],
  ['acp-review-test', 'observe the preview and Git barriers',
    'release held fixtures as soon as the caller reaches the asserted state',
    source => source.includes('await bounded(previewEntered.promise') &&
      source.includes('await bounded(previewSent.promise') && source.includes('await writeFile(release,')],
  ['dalan-try-hosted-test', 'observe hosted trial output and release watchdogs',
    'completion messages and the virtual deadline let the fixture finish promptly',
    source => source.includes('await run.until(/not as the demo asked') &&
      /finally\s*\{\s*clearTimeout\(timer\)/.test(source) && source.includes('trialClock') && /await run\.until\([^\n]+\n\s+expire\(\);/.test(source)],
  ['src/test-support/try-hosted-world', 'retry the initial trial bind',
    'use a successful bind rather than trusting a released candidate port',
    source => /reservedPort\(\{\s*attempts: 3, start:/.test(source)],
  ['mcp-sse-idle-test', 'reserve streaming fixture ports through bind',
    'retry collisions for both the auth fixture and the bridge',
    source => (source.match(/reservedPort\(\{[^{}]*\bstart:/g)?.length ?? 0) >= 2],
  ['webhook-deadline-test', 'webhook listeners on kernel-assigned ports',
    'let the kernel pick ports to avoid collisions with concurrent fixture runs',
    source => /server\.listen\(0,'127\.0\.0\.1'/.test(source)],
  ['submission-policy-e2e', 'one shared read-only admission query',
    'avoid reopening the database and running Store initialization for each refusal',
    source => (source.match(/new DatabaseSync\(/g)?.length ?? 0) === 1 &&
      /\{readOnly:true\}/.test(source) &&
      /async function denied\([^]*?hasStoredAssignment\.get\(a\.request_id\)[^]*?^\}/m.test(source) &&
      (source.match(/\bnew Store\(/g)?.length ?? 0) <= 9],
  ['destination-revision-admission-test', 'in-memory admission databases',
    'ordinary cases avoid database writes and durable cases can reopen the same file',
    source => /durable\s*=\s*false/.test(source) &&
      /database\s*=\s*durable\s*\?\s*file\s*:\s*':memory:'/.test(source) &&
      (source.match(/\bnew Store\((?!['"]:memory:['"])/g)?.length ?? 0) <= 7],
  ['tool-registry-admission-test', 'in-memory registry admission databases',
    'keep persistence costs in the reopen case',
    source => /function fixture\(t, file = ':memory:'\)/.test(source) &&
      (source.match(/\bnew Store\(/g)?.length ?? 0) <= 2],
  ['tool-registry-test', 'in-memory registry databases',
    'only persistence and multi-connection cases need file-backed Stores',
    source => (source.match(/\bnew Store\((?!['"]:memory:['"])/g)?.length ?? 0) <= 9],
];

// A check names a script by its name alone, and a shared fixture by its path.
const fixtureFile = fixture => `${fixture.includes('/') ? fixture : `scripts/${fixture}`}.mjs`;

export function checkFixturePerformance(files, waitBudgets = {}) {
  const violations = [];
  for (const [file, source] of Object.entries(files)) {
    // The policy's mutation controls contain intentionally invalid source text.
    if (file === 'scripts/test-performance.test.mjs') continue;
    if (/(?:-test|\.test|-e2e|-fixture)\.[cm]?js$|(?:^|\/)test-support\/|(?:^|\/)test\/|\.sh$/.test(file)) {
      const [count, ms] = fixtureWaitCost(source, file);
      const [allowedCount, allowedMs] = waitBudgets[file] ?? [0, 0];
      if (count > allowedCount || ms > allowedMs) {
        violations.push(`${file}: fixed fixture waits increased (${count} calls, ${ms} ms). Wait for the event or condition, or advance a test clock.`);
      }
    }
  }
  for (const [fixture, decision, why, holds] of fixtureContracts) {
    const file = fixtureFile(fixture);
    if (Object.hasOwn(files, file) && !holds(files[file])) violations.push(`${file}: keep ${decision}. ${why}.`);
  }
  return violations;
}

export function checkPerformance(dir = root) {
  const read = file => readFileSync(path.join(dir, file), 'utf8');
  const json = file => JSON.parse(read(file));
  const files = Object.fromEntries(['scripts', 'src', 'packages', 'integrations'].flatMap(prefix =>
    [...sources(dir, prefix)].map(file => [file, read(file)])));
  const waitBudgets = json('scripts/test-wait-budgets.json');
  const errors = checkFixturePerformance(files, waitBudgets);
  const check = (pass, reason) => { if (!pass) errors.push(reason); };
  for (const [fixture] of fixtureContracts) {
    check(Object.hasOwn(files, fixtureFile(fixture)), `Keep the performance fixture ${fixture} registered, or move its check with it.`);
  }

  const manifest = read('scripts/test-segments.json');
  const segments = JSON.parse(manifest);
  const policy = json('scripts/test-qualification-policy.json');
  const digest = createHash('sha256').update(manifest).digest('hex');
  const reviewed = ['host','local','loopback'].flatMap(lane => policy[lane]);
  check(policy.manifest_sha256 === digest, 'Bind qualification to the exact segment manifest. Review changed ordinals and regenerate the policy digest.');
  check(new Set(reviewed).size === reviewed.length &&
    reviewed.every(ordinal => Number.isInteger(ordinal) && ordinal > 0 && ordinal <= segments.length),
  'Keep reviewed qualification ordinals unique and in range. Unreviewed ordinals run serially.');
  check(Number.isInteger(policy.local_lanes) && policy.local_lanes >= 0 && policy.local_lanes < 11 &&
    Boolean(policy.local_lanes) === Boolean(policy.local.length),
  'Reserve a qualification lane for loopback and keep the configured local lanes tied to reviewed tests.');
  for (const command of [
    'timeout --kill-after=5s 60s node scripts/wake-resource-test.mjs --isolated-resource',
    'timeout --kill-after=5s 110s node scripts/host-budget-reclaim-resource-test.mjs',
  ]) {
    const ordinal = segments.indexOf(command) + 1;
    check(ordinal > 0 && segments.lastIndexOf(command) === ordinal - 1 && !reviewed.includes(ordinal),
      `Keep ${command} in the isolated serial resource lane, never in a concurrent test lane.`);
  }
  check(['scripts/request-log-ratio-test.mjs', 'scripts/db-read-volume-test.mjs']
    .every(file => segments.some(command => command.includes(file))),
  'Run the scaling and indexed-read performance tests during full qualification.');
  check(policy.host.some(ordinal => segments[ordinal - 1]?.includes('scripts/prepared-pnpm-test.mjs')),
    'Keep prepared pnpm checks in the host lane to preserve filesystem ownership and nested sandbox access.');

  const affected = json('scripts/test-affected.json');
  check(affected.length > 0 && new Set(affected).size === affected.length,
    'Keep an explicit set of reviewed standalone tests so ordinary edits get affected feedback.');
  for (const file of affected) {
    const plan = planAffectedOrdinals({
      manifest, manifestSha256: digest, reviewedFixtures: affected, changes:[{status:'modified', path:file}],
    });
    check(/^(?:scripts\/)(?:[\w-]+\/)*[\w.-]+(?:-test|\.test|-e2e)\.mjs$/.test(file) &&
      plan.selection === 'affected' && Object.hasOwn(files,file),
    `${file}: keep affected tests behind a direct manifest command with no ambiguous invocation.`);
    const basename = path.basename(file);
    const users = Object.entries(files).filter(([other, text]) => other !== file && other !== 'scripts/test-performance.test.mjs' && text.includes(basename));
    check(users.length === 0, `${file}: affected selection requires a standalone test. Used by ${users.map(([other]) => other).join(', ')}.`);
  }

  const scripts = json('package.json').scripts;
  check(scripts.test === 'node scripts/check-test-performance.mjs && node scripts/test-segments.mjs',
    'Run the performance check before npm test so the local merge gate inherits it.');
  check(scripts['test:fast']?.endsWith('npm test -- --full'),
    'Keep the full smoke profile available even when an ordinary commit selects fewer tests.');
  const workflow = read('.github/workflows/test.yml');
  check(/^on:\n  pull_request:\n  merge_group:\n    types: \[checks_requested\]\n  push:\n    branches: \[main(?:, v3-all)?(?:, maint\/0\.9\.x)?\]\n    tags: \['v\*'\]\n  workflow_dispatch:$/m.test(workflow) &&
    workflow.includes('needs: [performance-policy, test-plan, test-shard]') &&
    workflow.includes('run: node scripts/check-test-performance.mjs') &&
    workflow.includes('run: node --test scripts/test-performance.test.mjs') &&
    workflow.includes('node scripts/hosted-test-shards.mjs') &&
    workflow.includes('node scripts/hosted-test-lanes.mjs --plan "$RUNNER_PLAN" --manifest-sha256 "$MANIFEST_SHA256"') &&
    workflow.includes("DALAN_TEST_VERIFY_DEPENDENCIES: '1'"),
  'Require the Performance policy and all manifest-bound test shards on every PR.');
  check(/assertTestPerformance\(\);\s*const result = await runTestQualification/.test(files['scripts/test-segments.mjs']),
    'Check performance before launching qualification while retaining every segment receipt.');
  return errors;
}

export function assertTestPerformance() {
  const errors = checkPerformance();
  assert(!errors.length, errors.join('\n'));
}

if (import.meta.main) {
  const errors = checkPerformance();
  if (errors.length) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else console.log('PASS test performance policy');
}
