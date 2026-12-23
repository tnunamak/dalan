// Draw a take as numbered pictures: node render.mjs TAKE_DIR COLS ROWS wide|tall OUT_DIR TOOL_DIR
// TOOL_DIR holds node_modules with playwright and @xterm/xterm, and a copy of render.html.
// cuts.json holds [real second, picture second, step] rows; between two rows the run plays at one speed.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const [, , take, cols, rows, mode, out, tool] = process.argv;
const { chromium } = createRequire(path.resolve(tool) + '/')('playwright');
const FPS = 10;
const read = name => fs.readFileSync(path.join(take, name), 'utf8');
const pane = (file, key) => read(file).trim().split('\n').map(line => JSON.parse(line)).map(([at, text]) => ({ at, key, bytes: Buffer.from(text, 'latin1') }));
const events = [...pane('left.jsonl', 'l'), ...pane('right.jsonl', 'r')].sort((a, b) => a.at - b.at);
const start = Number(read('start'));
const cuts = JSON.parse(read('cuts.json'));

function realTime(shown) {
  for (let i = 1; i < cuts.length; i++) {
    const [from, to] = [cuts[i - 1], cuts[i]];
    if (shown > to[1]) continue;
    const speed = (to[0] - from[0]) / (to[1] - from[1]);
    return { second: from[0] + (shown - from[1]) * speed, step: to[2], speed };
  }
  return { second: cuts.at(-1)[0], step: cuts.at(-1)[2], speed: 1 };
}

const executablePath = process.env.CHROME || undefined;
const browser = await chromium.launch({ executablePath, args: ['--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width: 1500, height: 1500 }, deviceScaleFactor: 2 });
await page.goto('file://' + path.resolve(tool, 'render.html'));
if (!process.env.AGENT) throw new Error('set AGENT to the name of the agent in the right window');
await page.evaluate(args => init(...args), [Number(cols), Number(rows), mode === 'tall', process.env.AGENT]);
// Every picture must have one size: a GIF ends at the first picture that differs.
await page.evaluate(() => { const c = document.getElementById('c'); c.style.width = `${Math.ceil(c.getBoundingClientRect().width)}px`; });
fs.mkdirSync(out, { recursive: true });
let next = 0, frame = 0;
for (let shown = 0; shown <= cuts.at(-1)[1]; shown += 1 / FPS) {
  const { second, step, speed } = realTime(shown);
  const chunks = { l: [], r: [] };
  while (next < events.length && events[next].at <= start + second) { chunks[events[next].key].push(events[next].bytes); next++; }
  for (const key of ['l', 'r']) if (chunks[key].length) await page.evaluate(([k, b]) => put(k, b), [key, Buffer.concat(chunks[key]).toString('base64')]);
  const whole = Math.floor(second);
  await page.evaluate(([s, clock, fast]) => state(s, clock, fast), [step, `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`, speed > 1.4 ? `${Math.round(speed)}x` : '']);
  await page.locator('#c').screenshot({ path: path.join(out, `${String(frame++).padStart(4, '0')}.png`) });
}
await browser.close();
console.log(mode, frame, 'pictures');
