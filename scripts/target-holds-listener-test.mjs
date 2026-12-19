// A call made while the bridge restarts must wait and succeed, not fail with a 502 at the public edge.
// The Gozar target is a socket-activated systemd-socket-proxyd in front of the bridge. This runs the generated
// proxy unit's own commands behind systemd-socket-activate (same accept-then-forward behaviour) and brings the
// bridge up 2 seconds after the call starts.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { until, childOutput } from '../src/test-support/until.mjs';
import { unitFiles } from '../src/service.mjs';

const PROXYD = '/usr/lib/systemd/systemd-socket-proxyd';
const ACTIVATE = ['/usr/bin/systemd-socket-activate'];
const freePort = () => new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const opts = port => ({ port, target: { host: '192.168.1.180', port }, enableWorkspace: false, enableT3: false });
const unitOf = port => unitFiles(opts(port), { home: '/home/x/dalan-test', repo: '/home/x/repo', node: '/usr/bin/node', proxy: PROXYD }).files;
const section = (text, key) => text.split('\n').filter(line => line.startsWith(`${key}=`)).map(line => line.slice(key.length + 1));

test('the target proxy unit follows the bridge but never starts it, and waits for it', () => {
  const files = unitOf(8792);
  const name = Object.keys(files).find(file => file.endsWith('-target.service'));
  const text = files[name];
  assert.deepEqual(section(text, 'BindsTo'), [], 'BindsTo would add a start dependency');
  assert.deepEqual(section(text, 'Wants'), [], 'no dependency may start the bridge on proxy activation');
  assert.deepEqual(section(text, 'Requires'), [], 'Requires would start the old bridge in the middle of a deploy');
  assert.equal(section(text, 'PartOf').length, 1, 'PartOf stops the proxy with the bridge');
  assert.ok(section(text, 'ExecStartPre').some(command => command.includes('/dev/tcp/127.0.0.1/8792')), 'the proxy waits for the bridge port');
  assert.ok(Number(section(text, 'TimeoutStartSec')[0]) >= 120);
});

async function callDuringRestart(ports, wrapped, callers=1) {
  const [listen, bridgePort] = ports;
  const files = unitOf(bridgePort);
  const text = files[Object.keys(files).find(file => file.endsWith('-target.service'))];
  const pre = section(text, 'ExecStartPre')[0] ?? ':';
  const shell = wrapped ? `${pre.replace(/^\/usr\/bin\/timeout \d+ /, '')}; exec ${PROXYD} 127.0.0.1:${bridgePort}` : `exec ${PROXYD} 127.0.0.1:${bridgePort}`;
  const activate = spawn(ACTIVATE[0], ['-l', `127.0.0.1:${listen}`, '/bin/bash', '-c', shell], { stdio: ['ignore', 'ignore', 'pipe'] });
  // Call only once activate has bound the listening socket, which it reports on stderr ("Listening on 127.0.0.1:PORT as 3.").
  // A fixed sleep raced that bind on a loaded runner and the call got ECONNREFUSED; the guard below only stops a hang.
  let banner = '';
  activate.stderr.setEncoding('utf8').on('data', part => { banner += part; });
  try {
    await until(() => {
      if (banner.includes('Listening on')) return true;
      if (activate.exitCode !== null || activate.signalCode !== null) throw new Error(`systemd-socket-activate exited before listening: ${banner}`);
      return false;
    }, childOutput(activate), { timeoutMs: 60000, label: 'systemd-socket-activate to listen' });
  } catch (error) { activate.kill(); throw error; }
  const calls = Array.from({length:callers},()=>new Promise(resolve => {
    const request = http.get({ host: '127.0.0.1', port: listen, path: '/', timeout: 15000 }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', error => resolve(error.code ?? error.message));
    request.on('timeout', () => { request.destroy(); resolve('timeout'); });
  }));
  await new Promise(resolve => setTimeout(resolve, 2000));
  const bridge = http.createServer((_, response) => response.end('ok')).listen(bridgePort, '127.0.0.1');
  try {
    const result=await Promise.all(calls);
    return callers===1?result[0]:result;
  } finally { bridge.close(); activate.kill(); }
}

test('a call made while the bridge is down waits and succeeds', async () => {
  assert.equal(await callDuringRestart([await freePort(), await freePort()], true), 200);
});

test('control: without the wait the same call fails', async () => {
  assert.notEqual(await callDuringRestart([await freePort(), await freePort()], false), 200);
});

test('two calls arriving before the bridge comes up both wait and succeed',async()=>{
  assert.deepEqual(await callDuringRestart([await freePort(),await freePort()],true,2),[200,200]);
});
