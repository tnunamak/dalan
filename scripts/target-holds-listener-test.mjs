// A call made while the bridge restarts must wait and succeed, not fail with a 502 at the public edge.
// The Gozar target is a socket-activated systemd-socket-proxyd in front of the bridge. This runs the generated
// proxy unit's own commands behind systemd-socket-activate (same accept-then-forward behaviour) and brings the
// bridge up 2 seconds after the call starts.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { until, childOutput } from '../src/test-support/until.mjs';
import { unitFiles } from '../src/service.mjs';
import { reservedPort } from '../src/test-support/port.mjs';

const PROXYD = '/usr/lib/systemd/systemd-socket-proxyd';
const ACTIVATE = ['/usr/bin/systemd-socket-activate'];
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

async function startActivate(bridgePort, wrapped) {
  const files = unitOf(bridgePort);
  const text = files[Object.keys(files).find(file => file.endsWith('-target.service'))];
  const pre = section(text, 'ExecStartPre')[0] ?? ':';
  const shell = wrapped ? `${pre.replace(/^\/usr\/bin\/timeout \d+ /, '')}; exec ${PROXYD} 127.0.0.1:${bridgePort}` : `exec ${PROXYD} 127.0.0.1:${bridgePort}`;
  return reservedPort({start: async listen => {
    const activate = spawn(ACTIVATE[0], ['-l', `127.0.0.1:${listen}`, '/bin/bash', '-c', shell], { stdio: ['ignore', 'ignore', 'pipe'] });
    let banner = '';
    activate.stderr.setEncoding('utf8').on('data', part => { banner += part; });
    try {
      await until(() => {
        if (banner.includes('Listening on')) return true;
        if (activate.exitCode !== null || activate.signalCode !== null) {
          const error=new Error(`systemd-socket-activate exited before listening: ${banner}`);
          if (banner.includes('Address already in use')) error.code='EADDRINUSE';
          throw error;
        }
        return false;
      }, childOutput(activate), { timeoutMs: 30000, label: 'systemd-socket-activate to listen' });
      return activate;
    } catch (error) { activate.kill(); throw error; }
  }});
}
const closeListener=server=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
async function callDuringRestart(wrapped, callers=1) {
  // Keep the bridge candidate bound while systemd really binds the proxy.
  // It must be unbound during the restart interval, so retry only an actual
  // EADDRINUSE on the final bridge bind, never an incorrect HTTP result.
  const {value}=await reservedPort({start:async bridgePort=>{
    const probe=net.createServer();
    probe.listen(bridgePort,'127.0.0.1');
    await once(probe,'listening');
    let activate, bridge;
    const requests=[];
    try {
      const {port:listen,value:child}=await startActivate(bridgePort,wrapped);
      activate=child;
      await closeListener(probe);
      const calls=Array.from({length:callers},()=>new Promise(resolve=>{
        const request=http.get({host:'127.0.0.1',port:listen,path:'/',timeout:15000}, response=>{response.resume();resolve(response.statusCode);});
        requests.push(request);
        request.on('error',error=>resolve(error.code??error.message));
        request.on('timeout',()=>{request.destroy();resolve('timeout');});
      }));
      // A deliberate period of downtime, not a guess at the proxy's readiness.
      await new Promise(resolve=>setTimeout(resolve,2000));
      bridge=http.createServer((_,response)=>response.end('ok'));
      bridge.listen(bridgePort,'127.0.0.1');
      await once(bridge,'listening');
      const result=await Promise.all(calls);
      return callers===1?result[0]:result;
    } finally {
      for(const request of requests) request.destroy();
      activate?.kill(); // first: a connection it still holds would keep the listener below from closing
      if(bridge?.listening) await closeListener(bridge);
      if(probe.listening) await closeListener(probe);
    }
  }});
  return value;
}

test('a call made while the bridge is down waits and succeeds', async () => {
  assert.equal(await callDuringRestart(true), 200);
});

test('control: without the wait the same call fails', async () => {
  assert.notEqual(await callDuringRestart(false), 200);
});

test('two calls arriving before the bridge comes up both wait and succeed',async()=>{
  assert.deepEqual(await callDuringRestart(true,2),[200,200]);
});
