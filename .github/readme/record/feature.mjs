// Draw a take of feature.sh as numbered pictures: node feature.mjs WORK_DIR COLS ROWS light|dark wide|phone OUT_DIR
// WORK_DIR/take holds the terminal and the times; WORK_DIR/tool holds playwright, @xterm/xterm and feature.html.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const [, , work, cols, rows, theme, mode, out] = process.argv;
const FPS = 12, tool = path.resolve(work, 'tool'), take = name => fs.readFileSync(path.join(work, 'take', name), 'utf8');
const { chromium } = createRequire(tool + '/')('playwright');
const [start, sent, left, back, end] = ['start', 'sent', 'out', 'back', 'end'].map(name => Number(take(name)));
// When Claude Code has done its own part and only waits, the picture goes faster.
const idle = fs.existsSync(path.join(work, 'take/idle')) ? Number(take('idle')) : (left + back) / 2;
const events = take('left.jsonl').trim().split('\n').map(line => JSON.parse(line)).map(([at, text]) => ({ at, bytes: Buffer.from(text, 'latin1') }));

// The request is there in the first second, and the list of agents before most readers go on.
// [seconds in the picture, step, real time from, to, the last picture]
const scenes = [[1.1, 1, start, sent + .3], [.5, 1, sent + .3, sent + 1], [.5, 2, sent + 1, left + 1], [2, 2, left + 1, idle], [1, 2, idle, back], [1, 3, back, end], [4, 3, end, end, 'after']];
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width: 1000, height: 1200 }, deviceScaleFactor: 2 });
await page.goto('file://' + path.join(tool, 'feature.html'));
const box = await page.evaluate(args => init(args), { cols: Number(cols), rows: Number(rows), theme, phone: mode === 'phone' });
fs.mkdirSync(out, { recursive: true });
const clip = { x: 0, y: 0, width: box.width, height: box.height };
let next = 0, frame = 0, owed = 0;
for (const [seconds, step, from, to, last] of scenes) {
  owed += seconds * FPS;
  const count = Math.round(owed); owed -= count;
  if (last) { // the plain terminal, over everything else
    const lines = take('after.ansi').trimEnd().split('\n').slice(0, Number(rows) - 1).join('\r\n');
    await page.evaluate(data => put(data), Buffer.from('\x1bc' + lines).toString('base64')); await page.evaluate(() => named('Terminal'));
  }
  for (let i = 1; i <= count; i++) {
    const now = from + (to - from) * i / count, bytes = [];
    while (next < events.length && events[next].at <= now) bytes.push(events[next++].bytes);
    if (bytes.length) await page.evaluate(data => put(data), Buffer.concat(bytes).toString('base64'));
    // Cut out the moments in which Claude Code shows that one of its own tool calls failed: go on to the next screen without it.
    while (!last && next < events.length && await page.evaluate(() => failed())) await page.evaluate(data => put(data), events[next++].bytes.toString('base64'));
    await page.evaluate(args => state(...args), [step, Boolean(last)]);
    await page.screenshot({ path: path.join(out, `${String(frame++).padStart(4, '0')}.png`), clip });
  }
}
await browser.close();
console.log(theme, mode, frame, 'pictures', box);
