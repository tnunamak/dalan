// The browser on the right: a Chrome window with a profile of its own, read through its DevTools port on this computer.
//   node browser.mjs open    PROFILE URL [--headless]   start it (the person signs in there, once)
//   node browser.mjs preview PROFILE FILE.png           one picture of what a take would show, and the words in it
//   node browser.mjs record  PROFILE TAKE_DIR           pictures with their times, until TAKE_DIR/stop appears
//   node browser.mjs close   PROFILE
// Only the page is captured: no address bar, tabs or profile picture of the browser can be in a take.
// RIGHT_SIZE is the page size (WxH) and RIGHT_CROP the part of it that is shown (x,y,w,h).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [, , command, profile, ...rest] = process.argv;
const [width, height] = (process.env.RIGHT_SIZE || '696x620').split('x').map(Number);
const [x, y, w, h] = (process.env.RIGHT_CROP || `0,0,${width},${height}`).split(',').map(Number);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const portFile = path.join(profile, 'DevToolsActivePort');
const port = () => fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').split('\n')[0] : null;
const targets = async () => { try { return await (await fetch(`http://127.0.0.1:${port()}/json/list`)).json(); } catch { return null; } };

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('cannot reach the browser')); });
  let id = 0;
  const waiting = new Map(), handlers = {};
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) { const [resolve, reject] = waiting.get(message.id); waiting.delete(message.id); message.error ? reject(new Error(message.error.message)) : resolve(message.result); }
    else handlers[message.method]?.(message.params);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { waiting.set(++id, [resolve, reject]); socket.send(JSON.stringify({ id, method, params })); });
  return { send, on: (method, handler) => { handlers[method] = handler; }, close: () => socket.close() };
}

// The page a person is looking at, with its size fixed so that every picture is the same.
async function page() {
  const all = (await targets())?.filter(t => t.type === 'page' && !/^(chrome|devtools)/.test(t.url));
  if (!all?.length) throw new Error('the browser is not open; run take.sh browser first');
  const cdp = await connect(all[0].webSocketDebuggerUrl);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  await sleep(500);
  return cdp;
}
const evaluate = async (cdp, expression) => (await cdp.send('Runtime.evaluate', { expression, returnByValue: true })).result.value;

// Every word a viewer can read in the shown part of the page. Pictures, such as an avatar, are not words: look at them.
const VISIBLE = `(() => {
  const out = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const inside = b => b.width && b.bottom > ${y} && b.top < ${y + h} && b.right > ${x} && b.left < ${x + w};
  for (let node; (node = walk.nextNode());) {
    if (!node.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    if ([...range.getClientRects()].some(inside)) out.push(node.textContent.trim());
  }
  for (const el of document.querySelectorAll('input, textarea')) if (el.value && inside(el.getBoundingClientRect())) out.push(el.value);
  return out.filter(Boolean).join('\\n');
})()`;

async function typeLine(cdp, text) {
  const editable = await evaluate(cdp, `(() => { const e = document.activeElement; return !!e && (e.isContentEditable || /^(TEXTAREA|INPUT)$/.test(e.tagName)); })()`);
  if (!editable) return false;
  for (const char of text) { await cdp.send('Input.insertText', { text: char }); await sleep(45); }
  await sleep(500);
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  return true;
}

if (command === 'open') {
  const [url, flag] = rest;
  if (await targets()) { console.log('the browser is already open'); process.exit(0); }
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  fs.rmSync(portFile, { force: true });
  const chrome = spawn(process.env.BROWSER || 'google-chrome', [
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // Chrome would otherwise fill the profile with well over 100 MB of components it does not need here.
    '--disable-component-update', '--disable-background-networking', '--disable-features=OptimizationGuideModelDownloading,OptimizationHintsFetching',
    `--window-size=${width},${height + 40}`, ...(flag === '--headless' ? ['--headless=new'] : []), `--app=${url}`,
  ], { detached: true, stdio: 'ignore' });
  chrome.unref();
  for (let i = 0; i < 100 && !(await targets())?.length; i++) await sleep(200);
  if (!(await targets())) throw new Error('the browser did not start');
  console.log('the browser is open');
} else if (command === 'close') {
  if (await targets()) {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port()}/json/version`)).json();
    await (await connect(webSocketDebuggerUrl)).send('Browser.close').catch(() => {});
  }
} else if (command === 'preview') {
  const cdp = await page();
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x, y, width: w, height: h, scale: 1 } });
  fs.writeFileSync(rest[0], Buffer.from(data, 'base64'));
  console.log(await evaluate(cdp, VISIBLE));
  cdp.close();
} else if (command === 'record') {
  const take = rest[0], frames = path.join(take, 'frames');
  fs.mkdirSync(frames, { recursive: true });
  const cdp = await page();
  let count = 0;
  const save = (data, at) => {
    const name = `frames/${String(count++).padStart(5, '0')}.png`;
    fs.writeFileSync(path.join(take, name), Buffer.from(data, 'base64'));
    fs.appendFileSync(path.join(take, 'right.jsonl'), JSON.stringify([at, name]) + '\n');
  };
  save((await cdp.send('Page.captureScreenshot', { format: 'png' })).data, Date.now() / 1000);
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => { save(data, metadata.timestamp); cdp.send('Page.screencastFrameAck', { sessionId }); });
  await cdp.send('Page.startScreencast', { format: 'png', maxWidth: width * 2, maxHeight: height * 2 });
  const origins = new Set(), at = name => path.join(take, name);
  let shown = 0;
  while (!fs.existsSync(at('stop'))) {
    const origin = await evaluate(cdp, 'location.origin');
    origins.add(origin);
    fs.writeFileSync(at('pages.json'), JSON.stringify([...origins]));
    fs.appendFileSync(at('words-right.txt'), (await evaluate(cdp, VISIBLE)) + '\n');
    if (fs.existsSync(at('type'))) {
      const text = fs.readFileSync(at('type'), 'utf8');
      fs.rmSync(at('type'));
      fs.writeFileSync(at((await typeLine(cdp, text)) ? 'typed' : 'not-typed'), '');
    }
    // Lines of the stand-in worker, for its own page only. Nothing is ever written into a real page.
    if (origin === 'file://' && fs.existsSync(at('show'))) {
      const lines = fs.readFileSync(at('show'), 'utf8').split('\n').filter(Boolean);
      while (shown < lines.length) await evaluate(cdp, `show(${JSON.stringify(lines[shown++])})`);
    }
    await sleep(500);
  }
  await cdp.send('Page.stopScreencast');
  cdp.close();
  console.log(count, 'pictures of the browser');
} else {
  console.error('usage: node browser.mjs open|preview|record|close PROFILE ...');
  process.exit(2);
}
