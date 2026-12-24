// Draw a take as numbered pictures: node render.mjs TAKE_DIR OUT_DIR TOOL_DIR wide|phone
// TOOL_DIR holds node_modules with playwright and @xterm/xterm, and a copy of render.html.
// The words and sizes come from the settings in the environment; cuts.json holds [real second, picture second, side].
// The stand-in mark comes from record.json only; there is no setting that removes it.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , take, out, tool, shape] = process.argv;
const env = process.env;
const { chromium } = createRequire(path.resolve(tool) + '/')('playwright');
const FPS = 10;
const read = name => fs.readFileSync(path.join(take, name), 'utf8');
const lines = name => read(name).trim().split('\n').map(line => JSON.parse(line));
const left = lines('left.jsonl').map(([at, text]) => ({ at, bytes: Buffer.from(text, 'latin1') }));
const right = lines('right.jsonl').map(([at, file]) => ({ at, url: pathToFileURL(path.resolve(take, file)).href })).sort((a, b) => a.at - b.at);
const start = Number(read('start'));
const cuts = JSON.parse(read('cuts.json'));
const record = JSON.parse(read('record.json'));
const crop = env.RIGHT_CROP ? env.RIGHT_CROP.split(',').map(Number) : null;
const [width, height] = env[shape === 'phone' ? 'PHONE_CANVAS' : 'WIDE_CANVAS'].split('x').map(Number);

function realTime(shown) {
  for (let i = 1; i < cuts.length; i++) {
    const [from, to] = [cuts[i - 1], cuts[i]];
    if (shown > to[1]) continue;
    const speed = (to[0] - from[0]) / (to[1] - from[1]);
    return { second: from[0] + (shown - from[1]) * speed, side: to[2], speed };
  }
  return { second: cuts.at(-1)[0], side: cuts.at(-1)[2], speed: 1 };
}

const browser = await chromium.launch({ executablePath: env.CHROME || undefined, args: ['--allow-file-access-from-files'] });
const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2 });
await page.goto(pathToFileURL(path.resolve(tool, 'render.html')).href);
await page.evaluate(options => init(options), {
  width, height, phone: shape === 'phone', real: record.real, left: env.LEFT_TITLE, right: env.RIGHT_TITLE,
  cols: Number(env.COLUMNS_PANE), rows: Number(env.ROWS_PANE),
  request: env.SENTENCE.slice(0, 20), // how the sentence is found on the screen, for the end frame
  cutBottom: Number(env.PHONE_CUT_BOTTOM),
});
fs.mkdirSync(out, { recursive: true });
let nextLeft = 0, nextRight = 0, frame = 0, picture = right[0].url, end;
for (let shown = 0; shown <= cuts.at(-1)[1]; shown += 1 / FPS) {
  const { second, side, speed } = realTime(shown);
  const chunks = [];
  while (nextLeft < left.length && left[nextLeft].at <= start + second) chunks.push(left[nextLeft++].bytes);
  if (chunks.length) await page.evaluate(b => put(b), Buffer.concat(chunks).toString('base64'));
  while (nextRight < right.length && right[nextRight].at <= start + second) picture = right[nextRight++].url;
  const whole = Math.floor(second);
  const fast = speed >= 1.5 ? env.LABEL_FAST.replace('{n}', String(Math.round(speed))) : '';
  // The windows first, then what is in them: on a phone their heights depend on which one is working.
  const hold = shown > cuts.at(-2)[1];
  const still = await page.evaluate(([s, clock, label, h]) => state(s, clock, label, h), [side, `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`, fast, hold]);
  if (hold) end = still;
  await page.evaluate(([src, c]) => window.frame(src, c), [picture, crop]);
  await page.screenshot({ path: path.join(out, `${String(frame++).padStart(4, '0')}.png`) });
}
await browser.close();
// The words of the end frame, for take.sh to look through.
fs.writeFileSync(path.join(take, `end-${shape}.txt`), `${end?.text ?? ''}\n`);
console.log(frame, shape, 'pictures', record.real === true ? 'unmarked' : 'marked as a stand-in');
if (end && end.scale < 0.75) console.log(`warning: the ${shape} end frame is drawn at ${Math.round(end.scale * 100)}%; look at it, and record again if it is hard to read`);
