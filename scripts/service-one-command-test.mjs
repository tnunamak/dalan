// The one-command install on both systems, with fakes for launchctl, systemctl and Gozar: `service install --worker W --route R`,
// a second run that changes nothing, the update job, the default-home pointer, the CLI following the updater, and uninstall.
import { readServiceReadiness } from '../src/service-readiness.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from '../src/paths.mjs';
import { managedEntries, mergeManagedEntries } from '../src/service-manifest.mjs';
import { installService, localNextLines, serviceMain, uninstallService } from '../src/service.mjs';
import { migrateWorkers } from '../src/service-migrate-workers.mjs';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';
import { servicePlist, updatePlist, controlLaunchd, launchdLabels, MARKER } from '../src/service-launchd.mjs';
import { homePointerPath, readDefaultHome, recordDefaultHome, serviceHomeFor } from '../src/default-home.mjs';
import { followTarget } from '../src/follow-current.mjs';
import net from 'node:net';
import { controlService } from '../src/service-update-runtime.mjs';

// BEGIN retained-route removal fixture
{
  const source=fs.readFileSync(new URL('../src/service.mjs',import.meta.url),'utf8');
  const start=source.indexOf('async function uninstallServiceLocked(');
  const end=source.indexOf('  if (!receipt) fail(',start);
  assert.ok(start>=0&&end>start);
  function runRecovery(published) {
    const calls=[];
    const invoke=new Function('readReceipt','pendingInstallPath','readPendingInstall','routeNotDispatched',
      'observeRetainedRoute','closeExactRoute','fs','fail','defaultPath','requireRecoveryReadback',source.slice(start,end)+'\n}\nreturn uninstallServiceLocked;')(
      ()=>null,()=>'/pending',()=>({home:'/fixture',operationId:'fixture'}),()=>false,
      async()=>({state:'known',view:{state:'released',cleanup:{state:'confirmed'},published,handle:'fixture'}}),
      async()=>{calls.push('close');return {removed:false,detail:'fixture'};},
      {rmSync:()=>calls.push('removed receipt')},message=>{throw new Error(message);},defaultPath,()=>assert.fail('no receipt means no recovery readback'));
    return {calls, done:invoke({home:'/fixture',confirmRouteStop:async()=>true},
      {env:{},platform:'linux',gozar:{}})};
  }
  const live=runRecovery('https://fixture.invalid');
  await assert.rejects(live.done,/Retained the install operation/);
  assert.deepEqual(live.calls,['close']);
  const gone=runRecovery(null);
  await gone.done;
  assert.deepEqual(gone.calls,['removed receipt']);
  console.log('PASS recovered uninstall retains its receipt until published route removal');
}
// END retained-route removal fixture

// A short root: each test home must leave its admin socket path under the platform limit (103 bytes on macOS), which install checks.
// Include the longest default-home case when deciding whether TMPDIR needs a short fallback.
const preferred = process.env.TMPDIR ?? path.join(os.homedir(), '.tmp');
const deepest = path.join('d1-XXXXXX', 'unknown-install', '.local/share/dalan-service/.local/share/dalan/admin.sock');
const scratch = Buffer.byteLength(path.join(preferred, deepest)) <= 103 ? preferred : fs.realpathSync('/tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
// Hosted check runners may spell a disposable directory through /tmp. Use the
// real path before passing its child to the installer's unchanged path fence.
const canonicalScratch = fs.realpathSync(scratch);
const root = fs.mkdtempSync(path.join(Buffer.byteLength(path.join(canonicalScratch, deepest)) <= 103
  ? canonicalScratch : fs.realpathSync('/tmp'), 'd1-'));
const sandbox = name => {
  const userHome = path.join(root, name);
  fs.mkdirSync(path.join(userHome, '.config'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(userHome, 'Library', 'LaunchAgents'), { recursive: true, mode: 0o700 });
  return { userHome, env: { PATH: process.env.PATH, HOME: userHome, XDG_CONFIG_HOME: path.join(userHome, '.config'), GOZAR_HOME: '/' } };
};
// A launchctl that remembers which labels are loaded and logs every call.
const fakeLaunchctl = () => {
  const loaded = new Set(), log = [];
  const spawn = (cmd, args) => {
    assert.equal(cmd, 'launchctl'); log.push(args.join(' '));
    const [verb, target, file] = args, label = String(target).split('/').pop();
    if (verb === 'print') return { status: loaded.has(label) ? 0 : 113, stdout: '', stderr: loaded.has(label) ? '' : `Could not find service "${label}" in domain for user/501` };
    if (verb === 'bootstrap') { const text = fs.readFileSync(file, 'utf8'); loaded.add(/<key>Label<\/key>\s*<string>([^<]+)/.exec(text)[1]); return { status: 0, stdout: '', stderr: '' }; }
    if (verb === 'bootout') { loaded.delete(label); return { status: 0, stdout: '', stderr: '' }; }
    return { status: 0, stdout: '', stderr: '' }; // kickstart
  };
  return { spawn, loaded, log };
};
const systemctlCalls = [];
const spawnSystemctl = (cmd, args) => { systemctlCalls.push([cmd, ...args]); return { status: 0, stdout: args[1] === 'show' ? 'LoadState=loaded\nActiveState=inactive\n' : '', stderr: '' }; };
const fakePlistLint = (command, args) => {
  assert.equal(command, 'plutil');
  assert.equal(args.length, 2);
  assert.equal(args[0], '-lint');
  assert.ok(args[1].startsWith(root + path.sep), 'the fake linter only reads a disposable generated plist');
  const xml = fs.readFileSync(args[1], 'utf8');
  const generated = xml.includes(MARKER) && xml.includes('<plist version="1.0">') && xml.trimEnd().endsWith('</plist>');
  return { status: generated ? 0 : 1, stdout: '', stderr: '' };
};
const seamsFor = (name, platform, extra = {}) => {
  const box = sandbox(name), launchctl = fakeLaunchctl(), gozar = createFakeGozar({ providerIds: { cand_stable: 'qz-opaque-17' } });
  const closed = [];
  const closeRoute = gozar.closeRoute; gozar.closeRoute = async request => { closed.push(request.handle); return closeRoute(request); };
  const ensure = gozar.ensureRoute; gozar.ensureRoute = async query => { const view = await ensure(query); return { ...view, verification: { ...(view.verification ?? {}), status: 'verified', method: 'challenge' } }; };
  const seams = { env: box.env, platform, gozar, node: '/usr/bin/node', repo: path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'), spawn: spawnSystemctl,
    waitForSocket: async () => true, freePort: async () => 8789, launchd: { spawn: launchctl.spawn, plistSpawn: fakePlistLint, uid: 501, env: box.env }, consent: async () => true, ...extra };
  return { ...box, launchctl, gozar, closed, seams };
};
const options = (box, extra = {}) => ({ home: path.join(box.userHome, '.local/share/dalan-service'), auto: true, origin: null, port: null, target: null, lanPort: null,
  enableWorkspace: false, enableT3: false, workers: ['muse'], verifyCmd: null, route: 'work', autoUpdate: undefined, writeUnitsOnly: false, json: false, ...extra });

// A port that another program holds stops the install before anything is started or kept.
{
  const held = net.createServer(); await new Promise(resolve => held.listen(0, '127.0.0.1', resolve));
  const port = held.address().port, box = seamsFor('port-taken', 'linux'), before = systemctlCalls.length;
  const own = { auto: false, route: null, origin: 'https://own.example.test', port, target: { host: '127.0.0.1', port, value: `127.0.0.1:${port}` } };
  const busy = candidate => new Promise(resolve => { const probe = net.createServer(); probe.once('error', () => resolve(true)); probe.listen(candidate, '127.0.0.1', () => probe.close(() => resolve(false))); });
  await assert.rejects(installService(options(box, own), { ...box.seams, portIsTaken: busy }), new RegExp(`another program on this computer uses port ${port}, so nothing was installed`));
  assert.ok(!systemctlCalls.slice(before).some(call => call.includes('enable')), 'a service was started on a port in use');
  await new Promise(resolve => held.close(resolve));
  assert.equal((await installService(options(box, own), { ...box.seams, portIsTaken: busy })).started, true, 'the same command works once the port is free');
  console.log('PASS a port in use stops the install, and the same command works once it is free');
}
{
  const box=seamsFor('route-stop-before-close','darwin');
  const installed=await installService(options(box),box.seams);
  const file=path.join(defaultPath(installed.home,'.config/dot-bridge'),'service-install.json');
  const receipt=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.ok(receipt.route_handle);
  const cleanup={home:installed.home,confirmRouteStop:async()=>true};
  const baseline=box.seams.launchd;
  const refusing={...baseline,spawn(command,args){
    if(args[0]==='bootout')return {status:1,stderr:'fixture stop refused'};
    return baseline.spawn(command,args);
  }};
  await assert.rejects(uninstallService(cleanup,{...box.seams,launchd:refusing}),/bootout/);
  assert.deepEqual(box.closed,[],'the verified route must not be released before the local stop');
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).route_handle,receipt.route_handle);
  assert.ok(fs.existsSync(installed.home),'failed stop preserves service home');
  await uninstallService(cleanup,box.seams);
  assert.equal(box.closed.length,1);
}

try {
  {
    const box = seamsFor('unknown-install', 'darwin');
    const installed = await installService(options(box), box.seams);
    const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(installed.home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
    const file = path.join(receipt.unit_dir, `${launchdLabels(receipt.unit).service}.plist`);
    const old = `${fs.readFileSync(file, 'utf8')}\n<!-- old configuration -->\n`;
    fs.writeFileSync(file, old);
    // The plist is an older generated one, not a hand edit: its fingerprint is what the earlier install recorded.
    const receiptFile = path.join(defaultPath(installed.home, '.config/dot-bridge'), 'service-install.json');
    fs.writeFileSync(receiptFile, `${JSON.stringify({ ...receipt, managed_entries: mergeManagedEntries(receipt.managed_entries, managedEntries(receipt.unit_dir, [path.basename(file)])) }, null, 2)}\n`);
    const receiptBefore = fs.readFileSync(path.join(defaultPath(installed.home, '.config/dot-bridge'), 'service-install.json'), 'utf8');
    for (const failure of ['unknown', 'bootout']) {
      const calls = [];
      await assert.rejects(installService(options(box), { ...box.seams, launchd: { uid: 501, spawn(_command, args) {
        calls.push(args[0]);
        if (args[0] === 'print' && failure === 'bootout') return { status: 0 };
        return { status: 1, stderr: 'Operation not permitted' };
      } } }), /Cannot determine whether launchd service|bootout/);
      assert.equal(fs.readFileSync(file, 'utf8'), old);
      assert.equal(fs.readFileSync(path.join(defaultPath(installed.home, '.config/dot-bridge'), 'service-install.json'), 'utf8'), receiptBefore);
      assert.deepEqual(calls, failure === 'unknown' ? ['print'] : ['print', 'print', 'bootout', 'print', 'print', 'print']);
    }
  }
  // A migrated capacity policy must survive the install preflight and route allocation.
  {
    const box = seamsFor('migration-capacity', 'linux');
    const sourceDir = path.join(root, 'source-capacity');
    fs.mkdirSync(sourceDir, { mode: 0o700 });
    const source = path.join(sourceDir, 'workers.json');
    fs.writeFileSync(source, JSON.stringify({ workers: { muse: { repos: [] } } }), { mode: 0o600 });
    fs.writeFileSync(path.join(sourceDir, 'limits.json'), JSON.stringify({ max_claimed_outer_assignments: 8 }), { mode: 0o600 });
    const home = path.join(box.userHome, 'home');
    const migrated = migrateWorkers({ home, sources: [source] });
    const policy = fs.readFileSync(migrated.workers_file, 'utf8');
    const capacity = fs.readFileSync(migrated.limits_file, 'utf8');
    const installed = await installService(options(box, { home }), box.seams);
    assert.equal(installed.started, true);
    assert.equal(fs.readFileSync(migrated.workers_file, 'utf8'), policy);
    assert.equal(fs.readFileSync(migrated.limits_file, 'utf8'), capacity);
    for (const kind of ['invalid-json', 'invalid-capacity', 'unsafe-mode', 'symlink']) {
      const bad = seamsFor(`bad-${kind}`, 'linux');
      const badHome = path.join(bad.userHome, 'home');
      const badMigration = migrateWorkers({ home: badHome, sources: [source] });
      if (kind === 'invalid-json') fs.writeFileSync(badMigration.limits_file, '{');
      if (kind === 'invalid-capacity') fs.writeFileSync(badMigration.limits_file, JSON.stringify({ max_claimed_outer_assignments: 0 }));
      if (kind === 'unsafe-mode') fs.chmodSync(badMigration.limits_file, 0o644);
      if (kind === 'symlink') { fs.unlinkSync(badMigration.limits_file); fs.symlinkSync(path.join(sourceDir, 'limits.json'), badMigration.limits_file); }
      let allocations = 0;
      const ensure = bad.gozar.ensureRoute;
      bad.gozar.ensureRoute = async query => { allocations++; return ensure(query); };
      await assert.rejects(installService(options(bad, { home: badHome }), bad.seams));
      assert.equal(allocations, 0, `${kind}: fail before route allocation`);
    }
  }
  // ---- plists are well formed and keep the rules of the launchd design ---------------------------------------------------------------
  const plist = servicePlist({ unit: 'dalan-abc', node: '/opt/homebrew/bin/node', home: '/Users/t/svc', port: 8789 });
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/, 'restart after a crash, not after a clean exit');
  assert.match(plist, /service recover --home \/Users\/t\/svc --quiet; case \$\? in 0\) exec \/opt\/homebrew\/bin\/node \/Users\/t\/svc\/current\/src\/server\.mjs/, 'recovery runs before the server');
  assert.ok(plist.includes(MARKER) && plist.includes('/Users/t/svc/logs/bridge.err.log'));
  assert.throws(() => servicePlist({ unit: 'x', node: '/opt/h omebrew/node', home: '/Users/t/svc', port: 1 }), /safe absolute path/);
  const update = updatePlist({ unit: 'dalan-abc', node: '/opt/homebrew/bin/node', home: '/Users/t/svc' });
  assert.match(update, /<string>org\.dalan\.dalan-abc-update<\/string>/);
  assert.match(update, /service<\/string>\s*<string>update/);
  assert.equal(update, updatePlist({ unit: 'dalan-abc', node: '/opt/homebrew/bin/node', home: '/Users/t/svc' }), 'the update time depends only on the home');

  // Exercise only fake manager calls. Reinstalling without a flag preserves the
  // recorded choice, and the schedule never directly launches an update command.
  for (const platform of ['linux', 'darwin']) {
    const box = seamsFor(platform + '-schedule', platform);
    const receiptAt = home => JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
    const install = (...flags) => serviceMain(['install', '--accept-same-uid', '--worker', 'muse', '--route', 'work', ...flags],
      { ...box.seams, out: () => {} });
    const callsFrom = offset => platform === 'linux' ? systemctlCalls.slice(offset).map(args=>args.join(' ')) : box.launchctl.log.slice(offset);
    const offset = () => platform === 'linux' ? systemctlCalls.length : box.launchctl.log.length;
    let before = offset();
    const first = await install();
    const {unit,unit_dir} = receiptAt(first.home);
    const update = platform === 'linux' ? `${unit}-update.timer` : launchdLabels(unit).update;
    const schedule = path.join(unit_dir, platform==='linux'?update:`${update}.plist`);
    const enabling = line => platform==='linux' ? line===`systemctl --user enable --now ${update}` : line.startsWith('bootstrap ')&&line.endsWith(schedule);
    assert.equal(receiptAt(first.home).auto_update,false);
    assert.equal(callsFrom(before).some(enabling),false);
    if(platform==='darwin')assert.equal(fs.existsSync(schedule),false);
    before=offset();
    await install('--auto-update');
    assert.equal(receiptAt(first.home).auto_update,true);
    assert.equal(callsFrom(before).filter(enabling).length,1);
    const scheduleText=fs.readFileSync(schedule,'utf8');
    if(platform==='linux') {
      assert.match(scheduleText,/^OnCalendar=daily$/m);
      assert.match(scheduleText,/^RandomizedDelaySec=1h$/m);
      const command=fs.readFileSync(path.join(unit_dir,`${unit}-update.service`),'utf8');
      assert.ok(command.includes(`${first.home}/current/bin/dalan.mjs service update --home ${first.home} --json`));
      assert.ok(callsFrom(before).every(line=>!/^systemctl --user (?:start|restart).*update\.service/.test(line)));
    } else {
      assert.match(scheduleText,/<key>StartCalendarInterval<\/key>/);
      assert.doesNotMatch(scheduleText,/<key>RunAtLoad<\/key>/);
      assert.ok(callsFrom(before).every(line=>!(line.startsWith('kickstart ')&&line.includes(update))));
    }
    await install();
    assert.equal(receiptAt(first.home).auto_update,true);
    assert.equal(fs.readFileSync(schedule,'utf8'),scheduleText,'same schedule and command after a flagless reinstall');
    before=offset();
    await install('--no-auto-update');
    assert.equal(receiptAt(first.home).auto_update,false);
    if(platform==='linux') assert.ok(callsFrom(before).includes(`systemctl --user disable --now ${update}`));
    else {
      assert.ok(callsFrom(before).includes(`bootout user/501/${update}`));
      assert.equal(box.launchctl.loaded.has(update),false);
      assert.equal(fs.existsSync(schedule),false);
    }
    before=offset();
    await install();
    assert.equal(receiptAt(first.home).auto_update,false);
    assert.equal(callsFrom(before).some(enabling),false,'opt-out persists without an enabling flag');
  }

  // Where a plain `dalan` uses another home, every line names this one, and a shell reads a space in it as part of the name.
  for (const [home, word] of [['/srv/dalan-two', '/srv/dalan-two'], ['/srv/dalan two', "'/srv/dalan two'"]]) {
    const next = localNextLines({ worker: 'assistant', home, env: { HOME: path.join(root, 'nobody'), PATH: '' } }).join('\n');
    assert.ok(next.includes(`\n  DALAN_HOME=${word} `) && / worker run assistant -- claude -p /.test(next), next);
    assert.ok(next.includes(`claude mcp add --scope user dalan --env DALAN_HOME=${word} -- `), next);
  }

  // Without a `dalan` in the person's shell the plugin would start nothing: the tools alone, by the file that runs now.
  {
    const userHome = path.join(root, 'no-dalan-on-path'), home = path.join(userHome, 'service'), env = { HOME: userHome, PATH: '' };
    fs.mkdirSync(path.join(home, '.config'), { recursive: true }); recordDefaultHome(home, env);
    const next = localNextLines({ worker: 'assistant', home, env }).join('\n');
    assert.match(next, /^ {2}claude mcp add --scope user dalan -- node '.+' mcp$/m); assert.doesNotMatch(next, /plugin install/);
  }

  // ---- an agent on this computer: no route, no public address, on both systems ----------------------------------------------------------
  for (const platform of ['linux', 'darwin']) {
    const box = seamsFor(`${platform}-local`, platform);
    const lines = [], routeCalls = [];
    // The plugin starts a plain `dalan`, so the person's shell has one here.
    const ownBin = path.join(box.userHome, 'bin'); fs.mkdirSync(ownBin); fs.writeFileSync(path.join(ownBin, 'dalan'), '#!/bin/sh\n', { mode: 0o755 }); box.seams.env.PATH = `${ownBin}${path.delimiter}${box.seams.env.PATH}`;
    const gozar = new Proxy(box.gozar, { get: (target, name) => { routeCalls.push(name); return target[name]; } });
    const install = (...flags) => serviceMain(['install', '--accept-same-uid', '--worker', 'assistant', ...flags], { ...box.seams, gozar, out: line => lines.push(line) });
    const receiptAt = home => JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
    for (const [flag, ...value] of [['--route', 'work'], ['--gozar'], ['--public-url', 'https://own.example.test'], ['--target', '127.0.0.1:8789']]) {
      await assert.rejects(install('--local', flag, ...value), new RegExp(`cannot be combined with ${flag}`));
    }
    const local = await install('--local');
    assert.equal(local.origin, 'http://127.0.0.1:8789');
    assert.equal(local.local, true); assert.equal(local.route, null); assert.equal(local.route_checked, false);
    assert.deepEqual(routeCalls, [], 'a local-only service asks for no route');
    assert.ok(fs.readFileSync(local.resource_url_file, 'utf8').startsWith('http://127.0.0.1:8789/'));
    const receipt = receiptAt(local.home);
    assert.equal(receipt.origin_assurance, 'loopback'); assert.equal(receipt.route_handle, undefined);
    const unit = fs.readFileSync(path.join(receipt.unit_dir, platform === 'linux' ? `${receipt.unit}.service` : `${launchdLabels(receipt.unit).service}.plist`), 'utf8');
    if (platform === 'linux') {
      assert.match(unit, /^Environment=DALAN_LOOPBACK=1$/m);
      assert.doesNotMatch(unit, /^UnsetEnvironment=.*\bDALAN_LOOPBACK\b/m, 'the unit must not drop the setting it needs');
    } else assert.match(unit, /<key>DALAN_LOOPBACK<\/key>\s*<string>1<\/string>/);
    const text = lines.join('\n');
    assert.match(text, /Address: http:\/\/127\.0\.0\.1:8789 \(this computer only\)/);
    assert.doesNotMatch(text, /Public address|route service/);
    // `worker run` opens its own sign-in: a window from `connect start` would send its approval to another terminal.
    assert.match(text, /^Dalan is installed and running\.$/m, 'who is connected cannot be read here, so nothing is said about it');
    assert.match(text, /^Next: start the agent .*\nThe agent can then run any command on this computer as you, without asking, .*\n {2}dalan worker run assistant -- claude -p --allowedTools Bash --permission-mode acceptEdits$/m);
    assert.doesNotMatch(text, /connect start|connect approve|unqualified/);
    // The same one way as in the README: with the tools alone, Claude Code would hand out no work by itself.
    const [, inReadme] = /^(claude plugin install .+)$/m.exec(fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8'));
    assert.ok(text.includes(`hand out work by itself. For Claude Code:\n  ${inReadme}\n`), text);
    assert.doesNotMatch(text, /^ *claude mcp add|service plugins on/m);
    assert.match(text, /take that entry out, in the folder where you added it:\n {2}claude mcp remove dalan$/m);
    assert.doesNotMatch(text, /DALAN_HOME/, 'a plain dalan finds this home');
    // What the running service records about connections decides whether the screen says that nobody is connected.
    const signIns = new DatabaseSync(path.join(defaultPath(local.home, '.config/dot-bridge'), 'as.sqlite'));
    signIns.exec('CREATE TABLE connections(worker TEXT, revoked_at INTEGER); CREATE TABLE static_clients(client_id TEXT)');
    lines.length = 0; await install();
    assert.match(lines.join('\n'), /^Dalan is installed and running\. No worker is connected yet\.$/m);
    signIns.exec("INSERT INTO connections VALUES('assistant', NULL)"); signIns.close();
    lines.length = 0; await install();
    assert.match(lines.join('\n'), /^Dalan is installed and running\.$/m);
    // A rerun without the flag keeps the service local; a public address never replaces it silently.
    assert.equal((await install()).already_installed, true);
    assert.equal(receiptAt(local.home).origin, 'http://127.0.0.1:8789');
    await assert.rejects(install('--route', 'work'), /is a local-only service/);
    assert.equal(fs.readFileSync(path.join(receipt.unit_dir, platform === 'linux' ? `${receipt.unit}.service` : `${launchdLabels(receipt.unit).service}.plist`), 'utf8'), unit);

    const hosted = seamsFor(`${platform}-public`, platform);
    await serviceMain(['install', '--accept-same-uid', '--worker', 'assistant', '--route', 'work'], { ...hosted.seams, out() {} });
    await assert.rejects(serviceMain(['install', '--accept-same-uid', '--worker', 'assistant', '--local'], { ...hosted.seams, out() {} }), /has the public address|with the public address/);

    // A laptop behind a home router: every lasting route is out of reach, and the only setup step belongs to a route that cannot serve.
    const router = seamsFor(`${platform}-router`, platform);
    const catalogRoutes = router.gozar.catalogRoutes;
    let label; // what Gozar calls the provider
    router.gozar.catalogRoutes = async query => { const list = await catalogRoutes(query); label = list.candidates[0].display.label; return { ...list, candidates: list.candidates.map(c => ({ ...c, eligible: false, candidateToken: null, setup: { ...c.setup, state: 'unknown' },
      unmet: [{ requirement: 'setup', actual: { known: false, reason: 'provider_unavailable' }, reasonCode: 'unknown' }] })) }; };
    router.gozar.ensureRoute = async () => { throw Object.assign(new Error('fixture has no route'), { code: 'setup_required' }); };
    await assert.rejects(serviceMain(['install', '--accept-same-uid', '--worker', 'assistant'], { ...router.seams, out() {} }), error => {
      assert.match(error.message, /nothing was installed/);
      assert.match(error.message, /dalan service install --worker assistant --local/);
      assert.ok(error.message.includes(label), 'the provider that lacks only its setup is named in Gozar\'s words');
      assert.match(error.message, /--public-url https:\/\/HOST/);
      assert.match(error.message, /how-your-bridge-gets-a-public-address/);
      assert.match(error.message, /connect your agent again/);
      assert.match(error.message, /Waiting jobs may expire/);
      assert.doesNotMatch(error.message, /\(shortest\)/);
      return true;
    });
    assert.equal(fs.existsSync(path.join(router.userHome, '.local/share/dalan-service', '.config')), false, 'nothing was installed');

    // The usual new computer: a provider could serve after its setup. Without a terminal nobody can say yes, so the other ways are printed.
    const fresh = seamsFor(`${platform}-fresh`, platform), freshRoutes = fresh.gozar.catalogRoutes;
    fresh.gozar.catalogRoutes = async query => { const list = await freshRoutes(query); return { ...list, candidates: list.candidates.map(c => ({ ...c, eligible: true, candidateToken: null, setup: { ...c.setup, state: 'action-required' } })) }; };
    fresh.gozar.ensureRoute = router.gozar.ensureRoute;
    fresh.gozar.runSetupAction = async () => assert.fail('no setup step runs before a yes');
    await assert.rejects(serviceMain(['install', '--accept-same-uid', '--worker', 'assistant'], { ...fresh.seams, out() {} }), error => {
      assert.match(error.message, /nothing was installed/);
      assert.match(error.message, /--worker assistant --local/);
      assert.match(error.message, /run this command again in a terminal and answer y/);
      return true;
    });
    assert.equal(fs.existsSync(path.join(fresh.userHome, '.local/share/dalan-service', '.config')), false, 'nothing was installed');
  }

  // ---- macOS: one command, then nothing to change on the second run -----------------------------------------------------------------
  const mac = seamsFor('mac', 'darwin');
  const first = await serviceMain(['install', '--accept-same-uid', '--worker', 'muse', '--route', 'work', '--auto-update'], { ...mac.seams, out: () => {} });
  const labels = launchdLabels(path.basename(first.home) && JSON.parse(fs.readFileSync(path.join(defaultPath(first.home, '.config/dot-bridge'), 'service-install.json'), 'utf8')).unit);
  assert.equal(first.started, true); assert.equal(first.already_installed, false);
  assert.match(first.origin, /^https:\/\/fake-\d+\.route\.invalid$/, 'the public address comes from the route, not the command line');
  assert.equal(first.port, 8789);
  assert.ok(mac.launchctl.loaded.has(labels.service) && mac.launchctl.loaded.has(labels.update), 'service and update agents are loaded');
  assert.ok(fs.existsSync(path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`)));
  assert.ok(mac.launchctl.log.some(line => line.startsWith(`kickstart user/501/${labels.service}`)), 'kickstart after bootstrap');
  assert.ok(fs.existsSync(first.resource_url_file) && fs.readFileSync(first.resource_url_file, 'utf8').startsWith(`${first.origin}/`));
  assert.equal(readDefaultHome(mac.env), first.home, 'the install records the default home');
  assert.equal(serviceHomeFor(mac.env), first.home);
  assert.equal(serviceHomeFor({ ...mac.env, DALAN_HOME: '/elsewhere/h' }), '/elsewhere/h', 'DALAN_HOME still overrides');
  const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(first.home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
  assert.equal(receipt.platform, 'darwin'); assert.equal(receipt.auto_update, true); assert.equal(receipt.route, 'work'); assert.ok(receipt.route_handle?.id);
  const before = mac.launchctl.log.length, stat = fs.statSync(path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`)).mtimeMs;
  const second = await installService(options(mac), mac.seams);
  assert.equal(second.already_installed, true); assert.equal(second.origin, first.origin, 'the same address on the second run');
  assert.equal(fs.statSync(path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`)).mtimeMs, stat, 'the second run leaves the plist alone');
  assert.ok(!mac.launchctl.log.slice(before).some(line => line.startsWith('bootout')), 'the second run does not unload a running agent');
  // A plist the owner edited by hand is never overwritten by a re-install, the same as a systemd unit.
  const plistFile = path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`), plistOriginal = fs.readFileSync(plistFile);
  fs.writeFileSync(plistFile, Buffer.concat([plistOriginal, Buffer.from('<!-- hand edit -->\n')]));
  const edited = fs.readFileSync(plistFile);
  await assert.rejects(installService(options(mac), mac.seams), error => error.message.startsWith(`managed_entry_drift: ${plistFile} was changed by hand`));
  assert.deepEqual(fs.readFileSync(plistFile), edited, 'the hand-edited plist is untouched');
  fs.writeFileSync(plistFile, plistOriginal);
  const lines = []; await serviceMain(['install', '--accept-same-uid', '--worker', 'muse', '--route', 'work'], { ...mac.seams, out: line => lines.push(line) });
  const text = lines.join('\n');
  assert.match(text, /Connector URL \(keep private\): in .*resource-url/); assert.match(text, /Next: dalan connect --worker muse/); assert.match(text, /Check: dalan doctor --auth/);
  assert.ok(!text.includes(fs.readFileSync(first.resource_url_file, 'utf8').trim()), 'the secret URL is never printed');

  // the updater controls the launchd agent
  const controlLog = []; const receiptView = { ...receipt, unit_dir: receipt.unit_dir };
  await controlService(receiptView, 'restart', { launchd: (r, action) => controlLog.push([r.platform, action]) }); await controlService(receiptView, 'stop', { launchd: (r, action) => controlLog.push([r.platform, action]) });
  assert.deepEqual(controlLog, [['darwin', 'restart'], ['darwin', 'stop']]);
  controlLaunchd(receipt, 'restart', mac.seams.launchd); assert.ok(mac.launchctl.log.at(-1).startsWith(`kickstart -k user/501/${labels.service}`));
  controlLaunchd(receipt, 'stop', mac.seams.launchd); assert.ok(!mac.launchctl.loaded.has(labels.service));
  controlLaunchd(receipt, 'restart', mac.seams.launchd); assert.ok(mac.launchctl.loaded.has(labels.service), 'a stopped agent is bootstrapped again by restart');
  // macOS 26: a bootstrapped job stays loaded and never spawns until kickstart. Update and rollback both run stop, daemon-reload, restart.
  for (const path of ['update', 'rollback']) {
    const spawned = new Set(), loadedNow = new Set(), calls = [];
    const fake = (cmd, args) => {
      calls.push(args.join(' ')); const [verb, target, file] = args, label = String(target).split('/').pop();
      if (verb === 'print') return { status: loadedNow.has(label) ? 0 : 113, stdout: '', stderr: loadedNow.has(label) ? '' : `Could not find service "${label}" in domain for user/501` };
      if (verb === 'bootstrap') { loadedNow.add(/<key>Label<\/key>\s*<string>([^<]+)/.exec(fs.readFileSync(file, 'utf8'))[1]); return { status: 0, stdout: '', stderr: '' }; }
      if (verb === 'bootout') { loadedNow.delete(label); spawned.delete(label); return { status: 0, stdout: '', stderr: '' }; }
      if (verb === 'kickstart') { if (!loadedNow.has(label)) return { status: 113, stdout: '', stderr: 'not loaded' }; spawned.add(label); return { status: 0, stdout: '', stderr: '' }; }
      return { status: 0, stdout: '', stderr: '' };
    };
    const seams = { spawn: fake, uid: 501, env: mac.env };
    loadedNow.add(labels.service); spawned.add(labels.service);
    controlLaunchd(receipt, 'stop', seams); controlLaunchd(receipt, 'daemon-reload', seams); controlLaunchd(receipt, 'restart', seams);
    assert.ok(spawned.has(labels.service), `${path}: the agent is spawned, not just loaded`);
  }

  // a plist someone else wrote is never overwritten
  fs.writeFileSync(path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`), '<plist>hand made</plist>');
  await assert.rejects(installService(options(mac), mac.seams), /managed_entry_drift: .* was changed by hand/);
  assert.equal(fs.readFileSync(path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`), 'utf8'), '<plist>hand made</plist>');

  // Unknown launchctl state must stop uninstall before updates, routes or files change.
  const plistDir = path.join(mac.userHome, 'Library/LaunchAgents');
  const savedPlists = fs.readdirSync(plistDir).map(name => [name, fs.readFileSync(path.join(plistDir, name), 'utf8')]);
  const unknownCalls = [];
  await assert.rejects(uninstallService({ home: first.home, confirmRouteStop: async () => true }, { ...mac.seams, launchd: { uid: 501, spawn(command, args) {
    unknownCalls.push(args[0]);
    return { status: 1, stderr: 'Operation not permitted' };
  } } }), /Cannot determine whether launchd service/);
  assert.deepEqual(unknownCalls, ['print']);
  for (const [name, text] of savedPlists) assert.equal(fs.readFileSync(path.join(plistDir, name), 'utf8'), text);
  assert.equal(mac.closed.length, 0, 'route was not closed');
  assert.equal(fs.existsSync(homePointerPath(mac.env)), true, 'default home remains recorded');
  assert.equal(JSON.parse(fs.readFileSync(path.join(defaultPath(first.home, '.config/dot-bridge'), 'service-install.json'), 'utf8')).auto_update, true);

  // uninstall: agents gone, plists gone, route closed, pointer forgotten, home kept
  fs.writeFileSync(path.join(mac.userHome, 'Library/LaunchAgents', `${labels.service}.plist`), servicePlist({ unit: receipt.unit, node: '/usr/bin/node', home: first.home, port: 8789 }));
  await assert.rejects(uninstallService({ home: first.home, confirmRouteStop: async handle => {
    assert.deepEqual(handle, receipt.route_handle);
    return false;
  } }, mac.seams), /explicit approval/);
  assert.equal(mac.closed.length, 0, 'decline made no Gozar stop call');
  assert.ok(fs.existsSync(first.home), 'decline retained the service home');
  const gone = await uninstallService({ home: first.home, confirmRouteStop: async () => true }, mac.seams);
  assert.ok(gone.removed.some(line => line.startsWith('removed') && line.endsWith(`${labels.service}.plist`)));
  assert.equal(fs.readdirSync(path.join(mac.userHome, 'Library/LaunchAgents')).length, 0, 'no agent file is left');
  assert.equal(mac.launchctl.loaded.size, 0, 'nothing stays loaded');
  assert.equal(mac.closed.length, 1, 'the durable route is released'); assert.equal(fs.existsSync(homePointerPath(mac.env)), false);
  assert.ok(!fs.existsSync(first.home) && fs.existsSync(gone.moved_to), 'the home is moved aside, not deleted');
  assert.ok(fs.existsSync(path.join(gone.moved_to, 'resource-url')));

  // ---- Linux: the same one command, through systemd ----------------------------------------------------------------------------------
  {
    const box = seamsFor('uninstall-no-manager', 'linux');
    const installed = await installService(options(box), box.seams);
    const receipt = JSON.parse(fs.readFileSync(path.join(defaultPath(installed.home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
    assert.ok(fs.readdirSync(receipt.unit_dir).length > 0);
    const calls = [];
    const units = fs.readdirSync(receipt.unit_dir);
    await assert.rejects(uninstallService({ home: installed.home, confirmRouteStop: async () => true }, {
      ...box.seams,
      spawn(command, args) {
        calls.push([command, ...args]);
        return { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' };
      },
    }), /Failed to connect to bus/);
    assert.deepEqual(calls, [['systemctl', '--user', 'show-environment']]);
    assert.deepEqual(fs.readdirSync(receipt.unit_dir), units);
    assert.equal(fs.existsSync(installed.home), true);
    assert.equal(box.closed.length, 0, 'unconfirmed service stop does not release the route');
  }

  // An interrupted receipt adoption leaves route custody in the install journal.
  {
    const box = seamsFor('pending-stop', 'linux');
    const installed = await installService(options(box), box.seams);
    const receiptFile = path.join(defaultPath(installed.home, '.config/dot-bridge'), 'service-install.json');
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    const view = box.gozar.fake.state.pins.get('dalan-main').view;
    const pendingFile = path.join(box.env.XDG_CONFIG_HOME, 'dalan/route-installs', createHash('sha256').update(installed.home).digest('hex') + '.json');
    const pending = JSON.stringify({ home: receipt.gozar_home, port: receipt.port, operationId: view.operationId, handle: receipt.route_handle });
    delete receipt.route_handle;
    fs.writeFileSync(receiptFile, JSON.stringify(receipt));
    fs.writeFileSync(pendingFile, pending);
    await assert.rejects(uninstallService({ home: installed.home, confirmRouteStop: async () => true }, {
      ...box.seams,
      spawn: () => ({ status: 1, stderr: 'fixture user manager unavailable' }),
    }), /fixture user manager unavailable/);
    assert.equal(box.closed.length, 0, 'pending route stays owned until the service stop is confirmed');
    assert.equal(fs.readFileSync(pendingFile, 'utf8'), pending, 'failed stop retains the recovery journal');
    assert.equal(fs.existsSync(pendingFile + '.lock.sqlite'), true, 'and its lock file');
    const events = [];
    const closeRoute = box.gozar.closeRoute;
    box.gozar.closeRoute = async request => { events.push('close'); return closeRoute(request); };
    await uninstallService({ home: installed.home, confirmRouteStop: async () => true }, {
      ...box.seams,
      spawn(command, args) { events.push(args[1]); return spawnSystemctl(command, args); },
    });
    assert.ok(events.indexOf('close') > events.lastIndexOf('show'), 'release follows every service stop confirmation');
    assert.equal(box.closed.length, 1);
    assert.equal(fs.existsSync(pendingFile), false);
  }

  // After an uninstall Dalan leaves no lock file and no empty folder of its own in the config folder; what is not its own stays.
  {
    const box = seamsFor('config-leftovers', 'linux'), config = path.join(box.env.XDG_CONFIG_HOME, 'dalan');
    const uninstall = () => uninstallService({ home: options(box).home, confirmRouteStop: async () => true }, box.seams);
    await installService(options(box), box.seams);
    assert.ok(fs.readdirSync(path.join(config, 'route-installs')).some(name => name.endsWith('.lock.sqlite')), 'the install made the lock file');
    await uninstall();
    assert.equal(fs.existsSync(config), false, 'nothing is left');
    assert.equal(fs.existsSync(box.env.XDG_CONFIG_HOME), true, 'the config folder of the user stays');
    fs.mkdirSync(path.join(config, 'route-installs'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(config, 'route-installs/other.json'), '{}');
    await assert.rejects(uninstall(), /no Dalan service is installed/);
    assert.deepEqual(fs.readdirSync(config, { recursive: true }).sort(), ['route-installs', 'route-installs/other.json'], 'the record of another install stays');
  }

  const linux = seamsFor('linux', 'linux');
  const linuxStart = systemctlCalls.length;
  const lin = await installService(options(linux), linux.seams);
  assert.equal(lin.started, true); assert.match(lin.origin, /^https:\/\//);
  assert.equal(lin.auto_update, false);
  assert.ok(!systemctlCalls.slice(linuxStart).some(call => call.includes('enable') && call.some(arg => String(arg).endsWith('-update.timer'))), 'the fresh install leaves the update timer off');
  assert.equal(readDefaultHome(linux.env), lin.home);
  const again = await installService(options(linux), linux.seams); assert.equal(again.already_installed, true); assert.equal(again.origin, lin.origin);
  const linuxReceipt = JSON.parse(fs.readFileSync(path.join(defaultPath(lin.home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
  const unitDir = path.join(linux.userHome, '.config/systemd/user');
  const contentsBeforeStop = () => Object.fromEntries(fs.readdirSync(unitDir).sort().map(name => [name, fs.readFileSync(path.join(unitDir, name), 'utf8')]));
  const unitsBeforeStop = contentsBeforeStop();
  const receiptFile = path.join(defaultPath(lin.home, '.config/dot-bridge'), 'service-install.json');
  const receiptBeforeStop = fs.readFileSync(receiptFile, 'utf8');
  const failedStopCalls = [];
  await assert.rejects(uninstallService({ home: lin.home, confirmRouteStop: async () => true }, {
    ...linux.seams,
    spawn(command, args, spawnOptions) {
      failedStopCalls.push(args);
      assert.equal(command, 'systemctl');
      assert.ok(spawnOptions.timeout > 0);
      if (args[1] === 'show-environment') return { status: 0, stdout: '', stderr: '' };
      return { status: null, signal: 'SIGTERM', error: new Error('fixture stop timeout') };
    },
  }), /disable --now .* could not run \(spawn_failed\)/, 'a failed stop reports the command and a code, never the raw error text');
  assert.deepEqual(failedStopCalls.map(args => args[1]), ['show-environment', 'disable'], 'unconfirmed stop never reaches reload');
  assert.deepEqual(contentsBeforeStop(), unitsBeforeStop);
  assert.equal(fs.readFileSync(receiptFile, 'utf8'), receiptBeforeStop);
  assert.equal(readDefaultHome(linux.env), lin.home);
  const activeStopCalls = [];
  await assert.rejects(uninstallService({ home: lin.home, confirmRouteStop: async () => true }, {
    ...linux.seams,
    spawn(command, args) {
      assert.equal(command, 'systemctl');
      activeStopCalls.push(args[1]);
      return { status: 0, stdout: args[1] === 'show' ? 'LoadState=loaded\nActiveState=active\n' : '', stderr: '' };
    },
  }), /could not confirm.*stopped/i);
  assert.deepEqual(activeStopCalls, ['show-environment', 'disable', 'show']);
  assert.deepEqual(contentsBeforeStop(), unitsBeforeStop);
  assert.equal(fs.readFileSync(receiptFile, 'utf8'), receiptBeforeStop);
  assert.equal(readDefaultHome(linux.env), lin.home);
  const removedLinux = await uninstallService({ home: lin.home, confirmRouteStop: async () => true }, linux.seams);
  assert.ok(removedLinux.removed.some(line => line.endsWith('.service')));
  assert.deepEqual(fs.readdirSync(path.join(linux.userHome, '.config/systemd/user')), [], 'no unit file is left');
  assert.ok(systemctlCalls.some(call => call.includes('disable') && call.includes(`${linuxReceipt.unit}.service`)));

  // --route also accepts the exact catalog ID Gozar supplied.
  const byId = seamsFor('opaque', 'linux');
  const selected = await installService(options(byId, { route: 'qz-opaque-17' }), byId.seams);
  assert.match(selected.origin, /^https:\/\//);
  const unknown = seamsFor('unknown-opaque', 'linux');
  await assert.rejects(installService(options(unknown, { route: 'nonesuch' }), unknown.seams), error => error.code === 'route_not_found');
  assert.deepEqual(unknown.gozar.fake.state.effects, []);
  const label = seamsFor('label', 'linux');
  await assert.rejects(installService(options(label, { route: 'public' }), label.seams), error => error.code === 'route_not_found');
  assert.deepEqual(label.gozar.fake.state.effects, [], 'matching a label substring cannot select a route');
  const automatic = seamsFor('automatic', 'linux');
  const installed = await serviceMain(['install', '--accept-same-uid', '--worker', 'muse'], { ...automatic.seams, out() {} });
  assert.match(installed.origin, /^https:\/\//, 'Gozar ranks the available routes when the owner gives no name');

  // ---- a read-only preflight refusal allocates no public route ---------------------------------------------------
  {
    const unitDirOf = box => path.join(box.env.XDG_CONFIG_HOME, 'systemd/user');
    const untouched = (box, home, why) => {
      assert.deepEqual(box.gozar.fake.state.calls, [], `${why}: Gozar is not asked for anything`);
      assert.deepEqual(box.gozar.fake.state.effects, [], `${why}: no route is allocated`);
      assert.equal(fs.existsSync(home), false, `${why}: no home is created`);
      assert.equal(fs.existsSync(unitDirOf(box)), false, `${why}: no unit file is written`);
    };
    // A home whose standard admin socket path is over the platform limit is not refused: the socket gets a short path.
    for (const [platform, limit, name] of [['linux', 107, 'sl'], ['darwin', 103, 'sm']]) {
      for (const extra of [0, 1, 40]) {
        const box = seamsFor(`${name}${extra}`, platform);
        const suffix = Buffer.byteLength(path.join(box.userHome, '/.local/share/dalan/admin.sock'));
        const home = path.join(box.userHome, 'h'.repeat(limit + extra - suffix - 1));
        assert.equal(Buffer.byteLength(path.join(home, '.local/share/dalan/admin.sock')), limit + extra);
        const reached = new Error('the socket check passed');
        let ports = 0;
        await assert.rejects(installService(options(box, { home }), { ...box.seams, freePort: async () => { ports++; throw reached; } }), error => error === reached);
        assert.equal(ports, 1, `socket ${platform} +${extra}: the home is accepted`);
      }
    }
    // An unreachable user systemd manager is named, with the command that shows why, before any route is allocated.
    {
      const box = seamsFor('nomgr', 'linux'), home = options(box).home, calls = [];
      await assert.rejects(installService(options(box), { ...box.seams, spawn: (cmd, args) => { calls.push([cmd, ...args]); return { status: 1, stdout: '', stderr: 'Failed to connect to bus: No medium found' }; } }), error => {
        assert.match(error.message, /user systemd manager is not reachable/);
        assert.ok(error.message.includes('systemctl --user status'), error.message);
        assert.ok(error.message.includes('login session') && error.message.includes('loginctl enable-linger'), error.message);
        assert.ok(error.message.includes('Failed to connect to bus'), 'the system reason is kept');
        return true;
      });
      assert.deepEqual(calls, [['systemctl', '--user', 'show-environment']]);
      untouched(box, home, 'no systemd manager');
    }
    // A worker profile, a unit-name collision and an unsafe Gozar state path are all found before the allocation.
    {
      const box = seamsFor('noprof', 'linux'), home = options(box).home;
      await assert.rejects(installService(options(box, { workers: [] }), box.seams), /pass --worker NAME/);
      untouched(box, home, 'no worker profile');
    }
    // A package in the npx cache can change or go away, so no new service is made from it. Its real place counts, not the name that leads to it.
    {
      const box = seamsFor('npx', 'linux'), home = options(box).home, out = [];
      const cached = path.join(box.userHome, '.npm/_npx/0a1b/node_modules/@tnunamak/dalan'), link = path.join(box.userHome, 'linked');
      fs.mkdirSync(cached, { recursive: true }); fs.symlinkSync(cached, link);
      let asked = 0;
      const install = repo => serviceMain(['install', '--worker', 'muse', '--route', 'work'], { ...box.seams, repo, out: line => out.push(line), sameUidOptIn: async () => { asked++; return false; } });
      for (const repo of [cached, link]) await assert.rejects(install(repo), error => {
        assert.match(error.message, /started with npx.*nothing was installed/);
        assert.deepEqual(error.message.split('\n').slice(1), ['  npm install -g @tnunamak/dalan', '  dalan service install --worker muse --route work']);
        return true;
      });
      assert.deepEqual([asked, out], [0, []], 'refused before the first question');
      untouched(box, home, 'a package in the npx cache');
      // A service that was installed this way before can still be installed again: an installed `dalan` hands its runs to this very package.
      fs.mkdirSync(home, { recursive: true }); fs.symlinkSync(cached, path.join(home, 'current'));
      await assert.rejects(install(cached), /Pass --accept-same-uid/);
      assert.equal(asked, 1);
    }
    {
      const box = seamsFor('clash', 'linux'), home = options(box).home;
      const unit = `dalan-${createHash('sha256').update(home).digest('hex').slice(0, 10)}.service`;
      fs.mkdirSync(unitDirOf(box), { recursive: true }); fs.writeFileSync(path.join(unitDirOf(box), unit), '[Unit]\nDescription=someone else\n');
      await assert.rejects(installService(options(box), box.seams), /already exists with different contents/);
      assert.deepEqual(box.gozar.fake.state.calls, [], 'a unit collision: Gozar is not asked for anything');
      assert.equal(fs.existsSync(home), false);
    }
    // Fresh macOS collisions must be rejected before even asking Gozar about routes.
    for (const agent of ['service', 'update']) {
      const testName = `macOS fresh-home ${agent} plist collision preflight`;
      const box = seamsFor(agent === 'service' ? 'mc' : 'mu', 'darwin'), home = options(box).home;
      const unit = `dalan-${createHash('sha256').update(home).digest('hex').slice(0, 10)}`;
      const dir = path.join(box.userHome, 'Library', 'LaunchAgents');
      const file = path.join(dir, `${launchdLabels(unit)[agent]}.plist`), text = 'handwritten agent\n';
      fs.writeFileSync(file, text);
      await assert.rejects(installService(options(box), box.seams), /not generated by dalan/);
      assert.deepEqual(box.gozar.fake.state.calls, [], `${testName}: zero Gozar calls`);
      assert.deepEqual(box.gozar.fake.state.effects, [], `${testName}: no route effects`);
      assert.equal(fs.existsSync(home), false, `${testName}: no home creation`);
      assert.deepEqual(box.launchctl.log, [], `${testName}: no launchctl calls`);
      assert.deepEqual(fs.readdirSync(dir), [path.basename(file)], `${testName}: no plist creation`);
      assert.equal(fs.readFileSync(file, 'utf8'), text, `${testName}: collision unchanged`);
      console.log(`PASS ${testName}`);
    }
    {
      const box = seamsFor('gzst', 'linux'), home = options(box).home, open = path.join(box.userHome, 'gz');
      fs.mkdirSync(open); fs.chmodSync(open, 0o777);
      await assert.rejects(installService(options(box), { ...box.seams, env: { ...box.env, GOZAR_HOME: open } }), /may be able to write to [^\n]*\/gz, [^]*chmod go-w /);
      untouched(box, home, 'an unsafe Gozar state path');
    }
    // --write-units-only writes the units and allocates nothing.
    {
      const box = seamsFor('wuo', 'linux');
      const written = await installService(options(box, { writeUnitsOnly: true }), box.seams);
      assert.equal(written.started, false); assert.equal(written.route, null);
      assert.deepEqual(box.gozar.fake.state.calls, [], '--write-units-only: Gozar is not asked for anything');
      assert.ok(written.units.every(unit => fs.existsSync(path.join(unitDirOf(box), unit))));
    }
    // A failed ordinary Linux write must not leave a malformed unit under a final name.
    {
      const box = seamsFor('wuo-part', 'linux'), home = options(box).home, dir = unitDirOf(box);
      const unexpected = () => { throw new Error('offline unit preview performed a live operation'); };
      const prepare = () => installService(options(box, { writeUnitsOnly: true }),
        { ...box.seams, spawn: unexpected, waitForSocket: unexpected, freePort: unexpected });
      const write = fs.writeFileSync;
      let attempted = 0;
      try {
        fs.writeFileSync = (file, value, options) => {
          if (typeof file === 'string' && file.startsWith(dir + path.sep) && ++attempted === 2) {
            write.call(fs, file, value.slice(0, 7), options);
            throw Object.assign(new Error('fixture partial unit write'), { code: 'EIO' });
          }
          return write.call(fs, file, value, options);
        };
        await assert.rejects(prepare(), /fixture partial unit write/);
      } finally { fs.writeFileSync = write; }
      assert.equal(attempted, 2, 'the second unit write was interrupted after bytes were written');
      assert.deepEqual(fs.readdirSync(dir), [], 'OfflineLinuxPreviewDoesNotPublishAnIncompleteUnitSet');
      const written = await prepare();
      const files = written.units.map(name => path.join(dir, name));
      const inodes = files.map(file => fs.lstatSync(file, { bigint: true }).ino);
      const bytes = files.map(file => fs.readFileSync(file, 'utf8'));
      assert.ok(bytes.every(contents => contents.length > 7));
      assert.deepEqual((await prepare()).units, written.units);
      assert.deepEqual(files.map(file => fs.lstatSync(file, { bigint: true }).ino), inodes);
      assert.deepEqual(fs.readdirSync(dir).sort(), [...written.units].sort(), 'private staging is cleaned up');
      assert.equal(fs.existsSync(home), false);
      assert.deepEqual(box.gozar.fake.state.calls, []);
      console.log('PASS OfflineLinuxPreviewDoesNotPublishAnIncompleteUnitSet');
    }
    // Offline launchd preparation is create-only even if the existing file
    // still carries Dalan's own generation marker.
    {
      const box = seamsFor('wuo-mac', 'darwin'), home = options(box).home;
      const prepare = () => installService(options(box, { writeUnitsOnly: true }), box.seams);
      const written = await prepare();
      assert.equal(written.started, false);
      assert.equal(written.route, null);
      const file = path.join(box.userHome, 'Library', 'LaunchAgents', written.units[0]);
      const original = fs.readFileSync(file, 'utf8');
      const before = fs.lstatSync(file, { bigint: true });
      assert.ok(original.includes(MARKER));
      assert.deepEqual((await prepare()).units, written.units);
      assert.equal(fs.lstatSync(file, { bigint: true }).ino, before.ino, 'identical offline retry replaces no file');
      const edited = original + '\n<!-- retained operator edit -->\n';
      fs.writeFileSync(file, edited);
      await assert.rejects(prepare(), /offline unit preview will not replace a different file/,
        'OfflineLaunchdPreviewPreservesAnEditedGeneratedUnit');
      assert.equal(fs.readFileSync(file, 'utf8'), edited, 'a generation marker does not authorize a preview overwrite');
      assert.equal(fs.existsSync(home), false);
      assert.deepEqual(box.launchctl.log, [], 'no actual or simulated supervisor operation');
      assert.deepEqual(box.gozar.fake.state.calls, [], 'no route provider operation');
    }
    // A preparation that changes while the fake supervisor check is pending
    // is not the plan this invocation may confirm or publish.
    {
      const box = seamsFor('plan-binding', 'linux'), home = options(box).home;
      let observedFile;
      await assert.rejects(installService(options(box), { ...box.seams, waitForSocket: async () => {
        observedFile = path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json');
        const pending = JSON.parse(fs.readFileSync(observedFile, 'utf8'));
        fs.writeFileSync(observedFile, JSON.stringify({ ...pending, workers: ['changed-fixture-worker'] }));
        return true;
      } }), /no longer matches the inspected install plan/, 'InstallDoesNotConfirmChangedReviewedPlan');
      const preserved = JSON.parse(fs.readFileSync(observedFile, 'utf8'));
      assert.deepEqual(preserved.workers, ['changed-fixture-worker'], 'the mismatched record is not silently repaired');
      assert.equal(preserved.install_phase, 'prepared');
      assert.equal(fs.existsSync(path.join(home, 'resource-url')), false);
      assert.equal(readServiceReadiness(home).installation, 'unknown');
    }
    // The fake supervisor keeps the receipt bytes but replaces their directory.
    // Reusing the same pathname is not continuation of the same preparation.
    {
      const box = seamsFor('home-binding', 'linux'), home = options(box).home;
      let observedFile, original;
      await assert.rejects(installService(options(box), { ...box.seams, waitForSocket: async () => {
        const config = defaultPath(home, '.config/dot-bridge');
        observedFile = path.join(config, 'service-install.json');
        original = fs.readFileSync(observedFile);
        fs.renameSync(config, config + '-fixture-old');
        fs.mkdirSync(config, { mode: 0o700 });
        fs.writeFileSync(observedFile, original, { mode: 0o600 });
        return true;
      } }), /no longer the inspected service home/, 'InstallDoesNotContinueInReplacedServiceHome');
      assert.deepEqual(fs.readFileSync(observedFile), original, 'the unchanged receipt is not rewritten');
      assert.equal(JSON.parse(original.toString('utf8')).install_phase, 'prepared');
      assert.equal(fs.existsSync(path.join(home, 'resource-url')), false);
      assert.equal(readServiceReadiness(home).installation, 'unknown');
      assert.equal(readServiceReadiness(home).reason, 'installer-home-binding-mismatch');
    }
    // A failure after the allocation keeps the route's handle in the receipt, so `dalan service uninstall` releases it.
    {
      const box = seamsFor('late', 'linux'), home = options(box).home;
      await assert.rejects(installService(options(box), { ...box.seams, waitForSocket: async () => false }), /did not start on its admin socket/);
      const pin = box.gozar.fake.state.pins.get('dalan-main');
      assert.ok(pin, 'the route was allocated');
      const kept = JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
      assert.deepEqual(kept.route_handle, pin.view.handle, 'the receipt holds the handle of the allocated route');
      assert.match(kept.install_plan_sha256, /^[0-9a-f]{64}$/, 'the prepared receipt binds the original setup plan');
      assert.match(kept.install_home_sha256, /^[0-9a-f]{64}$/, 'the prepared receipt binds the actual local directories');
      assert.equal(kept.install_phase, 'prepared', 'an interrupted install must not publish a completion milestone');
      assert.equal(readServiceReadiness(home).installation, 'prepared');
      const resumed = await installService(options(box), box.seams);
      assert.equal(resumed.started, true);
      const complete = JSON.parse(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json'), 'utf8'));
      assert.equal(complete.install_phase, 'completed', 'successful retry records completion after the original preparation');
      assert.equal(complete.install_plan_sha256, kept.install_plan_sha256, 'retry preserves the exact prepared plan binding');
      assert.equal(complete.install_home_sha256, kept.install_home_sha256, 'retry keeps the same owned directories');
      assert.deepEqual(complete.route_handle, pin.view.handle, 'recovery retains the single original route record');
      const observation = readServiceReadiness(home);
      assert.equal(observation.installation, 'completed');
      assert.equal(observation.runtime, 'not-checked');
      assert.equal(observation.managed_readiness, 'unqualified');
      await uninstallService({ home, confirmRouteStop: async () => true }, box.seams);
      assert.deepEqual(box.closed, [pin.view.handle], 'uninstall releases the route the failed install allocated');
    }
  }

  // ---- the default home pointer -------------------------------------------------------------------------------------------------------
  const pointer = sandbox('pointer');
  assert.equal(readDefaultHome(pointer.env), null);
  const home = path.join(pointer.userHome, 'h'); fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  recordDefaultHome(home, pointer.env); assert.equal(readDefaultHome(pointer.env), home);
  assert.equal(fs.statSync(homePointerPath(pointer.env)).mode & 0o777, 0o600);
  fs.writeFileSync(homePointerPath(pointer.env), 'relative/path\n'); assert.equal(readDefaultHome(pointer.env), null, 'a relative record is ignored');
  fs.writeFileSync(homePointerPath(pointer.env), `${path.join(pointer.userHome, 'missing')}\n`); assert.equal(readDefaultHome(pointer.env), null, 'a record with no Dalan home is ignored');

  // A second install with --home keeps the working default and says how to reach the new one. A default that is gone is replaced.
  for (const platform of ['linux', 'darwin']) {
    const two = seamsFor(`second-home-${platform}`, platform), said = [];
    const install = (...flags) => { said.length = 0; return serviceMain(['install', '--accept-same-uid', '--worker', 'muse', '--route', 'work', ...flags], { ...two.seams, out: line => said.push(line) }); };
    const one = await install();
    assert.equal(readDefaultHome(two.env), one.home);
    assert.ok(said.includes('Plain dalan commands use this install.'), said.join('\n'));
    const secondHome = path.join(two.userHome, 'second');
    const other = await install('--home', secondHome);
    assert.equal(readDefaultHome(two.env), one.home, 'the working install stays the default');
    assert.equal(other.default_home, one.home);
    assert.ok(said.includes(`Plain dalan commands still use the install in ${one.home}. To use this one, run this first in your terminal: export DALAN_HOME='${secondHome}' (or put that line in your shell profile to keep it)`), said.join('\n'));
    // Each next step works as printed: it names the new install, because a plain command reaches the first one.
    const here = `DALAN_HOME='${secondHome}' dalan`;
    for (const line of [`Next: ${here} connect --worker muse`, `Check: ${here} doctor --auth`]) assert.ok(said.includes(line), said.join('\n'));
    assert.ok(said.some(line => line === 'Updates: automatic, once a day' || line === `Dalan does not update itself. To turn that on: ${here} service auto-update on`), said.join('\n'));
    assert.deepEqual(said.filter(line => /(?<!' )\bdalan (?:connect|doctor|service|worker)\b/.test(line)), [], 'no plain command is printed');
    fs.renameSync(one.home, `${one.home}.gone`);
    const only = await install('--home', secondHome);
    assert.equal(only.default_home, secondHome);
    assert.equal(readDefaultHome(two.env), secondHome, 'a default that no longer exists is replaced');
    assert.ok(said.includes('Next: dalan connect --worker muse'), 'the default install needs no prefix');
    said.length = 0;
    const removed = await serviceMain(['uninstall', '--home', secondHome], { ...two.seams, confirmRouteStop: async () => true, out: line => said.push(line) });
    assert.equal(removed.was_default, true);
    assert.ok(said.some(line => /^Plain dalan commands used this install and now reach none\..*export DALAN_HOME=/.test(line)), said.join('\n'));
  }

  // ---- the CLI on PATH follows the service's current version ------------------------------------------------------------------------
  const follow = sandbox('follow'), fhome = path.join(follow.userHome, 'svc'), pkg = path.join(fhome, 'versions/9.9.9/bin');
  fs.mkdirSync(path.join(fhome, '.config'), { recursive: true }); fs.mkdirSync(pkg, { recursive: true }); fs.writeFileSync(path.join(pkg, 'dalan.mjs'), '');
  fs.symlinkSync(path.join(fhome, 'versions/9.9.9'), path.join(fhome, 'current'));
  const own = path.join(follow.userHome, 'global/bin/dalan.mjs'); fs.mkdirSync(path.dirname(own), { recursive: true }); fs.writeFileSync(own, '');
  recordDefaultHome(fhome, follow.env);
  assert.equal(followTarget({ ownBin: own, env: follow.env }), fs.realpathSync(path.join(pkg, 'dalan.mjs')), 'the CLI hands over to the version the service runs');
  assert.equal(followTarget({ ownBin: path.join(pkg, 'dalan.mjs'), env: follow.env }), null, 'no handover when already that version');
  assert.equal(followTarget({ ownBin: own, env: { ...follow.env, DALAN_NO_FOLLOW: '1' } }), null);
  assert.equal(followTarget({ ownBin: own, env: { ...follow.env, DALAN_FOLLOWED: '1' } }), null, 'one handover at most');
  // An explicit --home names another home, so the default home's version is not the one to run. DALAN_HOME still selects its own.
  for (const argv of [['service', 'status', '--home', '/different/home'], ['service', 'status', '--home=/different/home']]) {
    assert.equal(followTarget({ ownBin: own, env: follow.env, argv }), null, `an explicit home does not follow the default home: ${argv.join(' ')}`);
  }
  assert.equal(followTarget({ ownBin: own, env: follow.env, argv: ['service', 'status'] }), fs.realpathSync(path.join(pkg, 'dalan.mjs')));
  assert.equal(followTarget({ ownBin: own, env: { ...follow.env, DALAN_HOME: fhome }, argv: [] }), fs.realpathSync(path.join(pkg, 'dalan.mjs')), 'DALAN_HOME still selects its own package');
  {
    // The real entry point passes its arguments: with --home it stays in this package; without, it hands over.
    const real = sandbox('follow-bin'), rhome = path.join(real.userHome, 'svc'), rpkg = path.join(rhome, 'versions/9.9.9/bin');
    fs.mkdirSync(path.join(rhome, '.config'), { recursive: true }); fs.mkdirSync(rpkg, { recursive: true });
    fs.writeFileSync(path.join(rpkg, 'dalan.mjs'), "process.stdout.write('followed\\n');\n");
    fs.symlinkSync(path.join(rhome, 'versions/9.9.9'), path.join(rhome, 'current'));
    recordDefaultHome(rhome, real.env);
    const bin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
    const run = args => spawnSync(process.execPath, [bin, ...args], { env: real.env, encoding: 'utf8' });
    const ownVersion = `${JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`;
    assert.equal(run(['--version']).stdout, 'followed\n', 'without --home the CLI hands over to the default home');
    assert.equal(run(['--version', '--home', path.join(real.userHome, 'other')]).stdout, ownVersion, 'an explicit --home stays in this package');
    assert.equal(run(['--version', `--home=${path.join(real.userHome, 'other')}`]).stdout, ownVersion, 'an explicit --home= stays in this package');
  }
  // Trials without an explicit bridge home never consult a remembered service.
  {
    const env={}, ownBin='/fixture/global/dalan.mjs';
    const readHome=()=>{throw new Error('recorded service is unavailable');};
    assert.equal(followTarget({ownBin,env,argv:['try'],readHome}),null);
    assert.throws(()=>followTarget({ownBin,env,argv:['status'],readHome}),/recorded service is unavailable/);
  }
  console.log('service-one-command-test: ok');
} finally { if (!process.env.KEEP) fs.rmSync(root, { recursive: true, force: true }); }
