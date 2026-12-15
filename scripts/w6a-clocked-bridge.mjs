// A W6a bridge fixture on a frozen test clock that only the test moves (scripts/conformance/clock-preload.mjs: it adds no product
// seam). Date.now() in the server and the CLI is the base plus the minutes the test has advanced. The server's 500 ms sweeps are
// captured, not scheduled; `tick()` runs them once and waits for the server to say it finished.
import fs from 'node:fs';
import path from 'node:path';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';

export const MINUTE = 60000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export class ClockedBridge extends Bridge {
  constructor(root, workers) {
    super(root, workers);
    this.clockFile = path.join(root, 'clock'); this.ackFile = path.join(root, 'ack');
    fs.writeFileSync(this.clockFile, '0'); fs.writeFileSync(this.ackFile, '0');
    this.baseMs = Math.floor(Date.now() / MINUTE) * MINUTE + 1000; // 1 s into a minute, so a minute step never straddles two
    this.minutes = 0;
  }
  get env() {
    return { ...super.env, NODE_OPTIONS: `--import=${path.join(repo, 'scripts/conformance/clock-preload.mjs')}`,
      CONFORMANCE_CLOCK_FILE: this.clockFile, CONFORMANCE_TICK_ACK_FILE: this.ackFile, CONFORMANCE_BASE_MS: String(this.baseMs) };
  }
  get nowMs() { return this.baseMs + this.minutes * MINUTE; }
  advance(minutes) { this.minutes += minutes; fs.writeFileSync(this.clockFile, String(this.minutes * MINUTE)); }
  // Run the server's maintenance sweep (expiry, lease) once, now, on the frozen clock.
  async tick() {
    const before = Number(fs.readFileSync(this.ackFile, 'utf8'));
    this.child.kill('SIGUSR2');
    for (let i = 0; i < 200 && Number(fs.readFileSync(this.ackFile, 'utf8')) === before; i++) await sleep(25);
    if (Number(fs.readFileSync(this.ackFile, 'utf8')) === before) throw new Error('the server did not finish its sweep');
  }
}
