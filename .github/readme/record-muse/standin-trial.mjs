// A rehearsal of stopwatch.py: the real `dalan try --public` of a source checkout, with the public address faked on
// this computer and a scripted client in Muse's place. Nothing is published and nothing leaves the computer.
//   python3 stopwatch.py run FOLDER -- node standin-trial.mjs
// DALAN_SOURCE is the checkout (default: this one; run `npm ci` in it once). STANDIN_SHOW, if set, gets the lines the
// stand-in would show on its page.
import fs from 'node:fs';
import path from 'node:path';

const source = process.env.DALAN_SOURCE ?? path.resolve(import.meta.dirname, '../../..');
const load = file => import(path.join(source, file));
const { runTry } = await load('src/try.mjs');
const { fakeRoute, URL_LINE, tmp, withTrialPort } = await load('src/test-support/try-hosted-world.mjs');
const { beginPairing, claimQueued, openSession } = await load('src/demo-worker.mjs');

const home = process.argv[process.argv.indexOf('--home') + 1];
const sleep = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));
const show = line => process.env.STANDIN_SHOW && fs.appendFileSync(process.env.STANDIN_SHOW, `${line}\n`);
let said = '';
const out = { write: text => { said += text; process.stdout.write(text); } };
const printed = async pattern => { while (!pattern.test(said)) await sleep(.2); return said.match(pattern); };

async function client() {
  const [, url] = await printed(URL_LINE);
  await sleep(3);
  // Dalan takes a sign-in only from an address it knows. This one is another maker's, used as text: nothing calls it.
  const pairing = await beginPairing(url, { redirect: 'https://chatgpt.com/connector_platform_oauth_redirect', clientName: 'Stand-in, not Muse' });
  show(`Stand-in, not Muse: connect Dalan Trial? Code ${pairing.code}`);
  const token = await pairing.complete();
  const [, requestId] = await printed(/claim only (req_[0-9a-f-]+),/);
  const [, phrase] = await printed(/requested report \((bridge first report [0-9a-f]{8})\)/);
  await sleep(3);
  const call = await openSession(url, token);
  const { claim_id } = await claimQueued(call, requestId, 'stand-in');
  await sleep(3);
  const report = `Stand-in, not Muse. ${phrase}`;
  await call('finish', { request_id: requestId, claim_id, outcome: 'completed', summary: report, result: report });
  // Then it looks for more, as a scheduled task would, so that the proof that Muse looks by itself can be rehearsed.
  for (;;) {
    await sleep(10);
    const [job] = (await call('list_pending', {})).assignments;
    if (!job) continue;
    const taken = await claimQueued(call, job.request_id, 'stand-in');
    const answer = 'Stand-in, not Muse. I took this job and did no work on it.';
    await call('finish', { request_id: job.request_id, claim_id: taken.claim_id, outcome: 'completed', summary: answer, result: answer });
  }
}

const route = fakeRoute();
// As `dalan try` does: Ctrl-C ends the trial, which then removes its address.
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop.abort());
client().catch(error => out.write(`stand-in: ${error.message}\n`));
await withTrialPort(home, port => runTry({
  argv: ['--public', '--home', home, '--port', String(port)],
  env: { PATH: process.env.PATH, XDG_CONFIG_HOME: path.join(tmp, 'config'), XDG_STATE_HOME: path.join(tmp, 'state') },
  out, input: process.stdin, signal: stop.signal, errorContext: { started: false, shellCli: path.join(source, 'bin/dalan.mjs') },
  hosted: { interactive: true, gozar: route.gozar, serverEnv: { DALAN_TEST_OAUTH: '1' } },
})).catch(error => out.write(`dalan: ${error.message}\n`)).finally(() => route.closeAll());
process.exit(0);
