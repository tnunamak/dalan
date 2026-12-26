// Draw a Muse take as numbered pictures: node muse.mjs WORK_DIR COLS ROWS light|dark wide|phone OUT_DIR
// WORK_DIR/take holds the terminal (muse.sh), WORK_DIR/muse/{light,dark}/NAME.png the photographs of Muse's window, and
// WORK_DIR/muse/order.json their order: [[NAME, seconds in the picture], ...]. WORK_DIR/tool holds playwright and @xterm/xterm.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const [, , work, cols, rows, theme, mode, out] = process.argv;
const FPS = 12, SLIDE = 0.33;
const tool = path.resolve(work, 'tool'), take = name => fs.readFileSync(path.join(work, 'take', name), 'utf8');
const { chromium } = createRequire(tool + '/')('playwright');
const [start, sent] = ['start', 'sent'].map(name => Number(take(name)));
// The plain terminal, before and after: its first lines, as many as fit.
const tests = name => '\x1bc' + take(name + '.ansi').trimEnd().split('\n').slice(0, Number(rows) - 1).join('\r\n');
const events = take('left.jsonl').trim().split('\n').map(line => JSON.parse(line)).map(([at, text]) => ({ at, bytes: Buffer.from(text, 'latin1') }));
const photos = JSON.parse(fs.readFileSync(path.join(work, 'muse/order.json'), 'utf8'));

// The whole story fits into the first five seconds, because most readers give it no more. It starts with the failing tests.
// [seconds in the picture, step, what is on the terminal: 'before', 'after' or [real time from, to], photograph, Muse's window from, to, all done]
const scenes = [
  [.75, 1, 'before'], [.85, 1, [start, sent + .6]],
  [SLIDE, 2, null, photos[0][0], 0, 1], ...photos.map(([name, seconds]) => [seconds, 2, null, name, 1, 1]), [SLIDE, 3, 'after', photos.at(-1)[0], 1, 0],
  [4.2, 3, null, null, 0, 0, true],
];
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width: 1000, height: 1000 }, deviceScaleFactor: 2 });
await page.goto('file://' + path.join(tool, 'muse.html'));
const box = await page.evaluate(args => init(args), { cols: Number(cols), rows: Number(rows), theme, phone: mode === 'phone' });
if (process.env.MEASURE) { console.log(box); process.exit(0); }
fs.mkdirSync(out, { recursive: true });
const clip = { x: 0, y: 0, width: box.width, height: box.height };
let next = 0, frame = 0, owed = 0;
const write = text => page.evaluate(data => put(data), Buffer.from(text).toString('base64'));
for (const [seconds, step, shown, photo, a = 0, b = 0, all = false] of scenes) {
  owed += seconds * FPS;
  const count = Math.round(owed); owed -= count;
  if (typeof shown === 'string') { await write(tests(shown)); await page.evaluate(() => named('Terminal')); }
  if (Array.isArray(shown)) { await write('\x1bc'); await page.evaluate(() => named('Claude Code')); }
  for (let i = 1; i <= count; i++) {
    const bytes = [];
    if (Array.isArray(shown)) { const now = shown[0] + (shown[1] - shown[0]) * i / count; while (next < events.length && events[next].at <= now) bytes.push(events[next++].bytes); }
    if (bytes.length) await page.evaluate(data => put(data), Buffer.concat(bytes).toString('base64'));
    if (photo) await page.evaluate(url => shot(url), `../muse/${theme}/${photo}.png`);
    await page.evaluate(args => state(...args), [step, a + (b - a) * i / count, all]);
    await page.screenshot({ path: path.join(out, `${String(frame++).padStart(4, '0')}.png`), clip });
  }
}
await browser.close();
console.log(theme, mode, frame, 'pictures', box);
