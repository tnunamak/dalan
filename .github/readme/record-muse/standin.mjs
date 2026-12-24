// A scripted worker in Muse's place, for rehearsals only: it signs in, takes one job and sends back a fixed file.
// node standin.mjs DALAN_PACKAGE_DIR BRIDGE_ENV_FILE PORT CODE_FILE
// STANDIN_PROMPTED is a file it waits for before it takes the job (the line typed in its page), STANDIN_PICKUP and
// STANDIN_WORK are seconds it waits, STANDIN_SHOW gets the lines its page shows. Every text it sends says what it is.
import fs from 'node:fs';
import path from 'node:path';

const [, , pkg, envFile, port, codeFile] = process.argv;
const { beginPairing, openSession } = await import(path.resolve(pkg, 'src/demo-worker.mjs'));
const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(envFile, 'utf8'))[1].trim();
const url = `http://127.0.0.1:${port}/${secret}/mcp`;
const sleep = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));
const PICKUP = Number(process.env.STANDIN_PICKUP ?? 4), WORK = Number(process.env.STANDIN_WORK ?? 20);
const show = line => process.env.STANDIN_SHOW && fs.appendFileSync(process.env.STANDIN_SHOW, `${line}\n`);

// The name it gives itself. Dalan knows Muse by its sign-in address, which the stand-in does not have, so it is told to
// the sender as a claim: "an agent that calls itself Muse".
const pairing = await beginPairing(url, { clientName: process.env.STANDIN_NAME ?? 'Muse' });
fs.writeFileSync(codeFile, pairing.code, { mode: 0o600 });
const tokens = await pairing.tokens();
const call = await openSession(url, tokens.access_token);
console.log('signed in');

let job;
while (!(job = (await call('list_pending', {})).assignments[0])) await sleep(1);
while (process.env.STANDIN_PROMPTED && !fs.existsSync(process.env.STANDIN_PROMPTED)) await sleep(1);
await sleep(PICKUP);
const request_id = job.request_id;
const { claim_id } = await call('claim', { request_id, claimant: 'stand-in' });
await call('get', { request_id });
show('Stand-in, not Muse: taking the job.');
await call('progress', { request_id, claim_id, note: 'Stand-in, not Muse: working' });
await sleep(WORK);
const fixed = `// Prices are whole cents.
export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

export function applyCoupon(total, coupon) {
  if (!coupon) return total;
  if (coupon.type === 'percent') return total - Math.round(total * coupon.value / 100);
  return Math.max(0, total - coupon.value);
}

export function checkout(items, coupon) {
  return applyCoupon(subtotal(items), coupon);
}
`;
const result = `Stand-in, not Muse. The fixed src/cart.js:\n\n\`\`\`js\n${fixed}\`\`\`\n`;
await call('finish', { request_id, claim_id, outcome: 'completed', summary: 'Stand-in, not Muse: fixed src/cart.js', result });
show('Stand-in, not Muse: Done. I sent back the fixed src/cart.js.');
console.log('finished');
