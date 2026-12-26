// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
// How much disk the bridge's own folders take, for `dalan status`. The walk runs in a thread of its own that ends with it, so
// nobody who asks for the status waits for it. The answer is information only: nothing is deleted because of it.
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { workspaceDiskFloor } from './disk-floor.mjs';

const HOUR = 3600000, WALK_LIMIT_MS = 600000;
const real = file => { try { return fs.realpathSync(file); } catch { return null; } };
const inside = (root, file) => file === root || file.startsWith(root + path.sep);

// folders: the bridge's own folders. parts: [folder, name] pairs that the owner reads. database: the file bridge.db.
// Counts the space that a file takes on disk, once if it has several names, and follows no link.
export function measureFolders({ folders, parts = [], database }) {
  const named = new Map(parts.map(([folder, name]) => [real(folder), name]).filter(([folder]) => folder));
  const db = real(database) ?? database, dbDir = path.dirname(db), dbName = path.basename(db);
  const sizes = new Map(), linked = new Set();
  let total = 0, complete = true;
  const add = (stat, part) => {
    if (stat.nlink > 1 && !stat.isDirectory()) {
      const id = `${stat.dev}:${stat.ino}`;
      if (linked.has(id)) return;
      linked.add(id);
    }
    const bytes = (stat.blocks ?? Math.ceil(stat.size / 512)) * 512;
    total += bytes;
    if (part) sizes.set(part, (sizes.get(part) ?? 0) + bytes);
  };
  const filePart = (dir, name) => dir !== dbDir ? null : name === dbName || name.startsWith(`${dbName}-`) ? 'database' : name.startsWith(`${dbName}.`) && name.endsWith('.bak') ? 'database backups' : null;
  // A file that goes away during the walk is no gap; one that cannot be read is.
  const missed = error => { if (error.code !== 'ENOENT') complete = false; };
  const waiting = [];
  for (const root of new Set(folders.map(real).filter(Boolean)))
    if (![...new Set(folders.map(real))].some(other => other && other !== root && inside(other, root))) waiting.push([root, null, null]);
  while (waiting.length) {
    const [dir, above, device] = waiting.pop();
    let stat, entries;
    try { stat = fs.lstatSync(dir); if (device !== null && stat.dev !== device) continue; entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { missed(error); continue; }
    const part = named.get(dir) ?? above;
    add(stat, part);
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { waiting.push([file, part, stat.dev]); continue; }
      try { add(fs.lstatSync(file), part ?? filePart(dir, entry.name)); } catch (error) { missed(error); }
    }
  }
  return { total_bytes: total, complete,
    parts: [...sizes].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)) };
}

// Free space on the disk with the job folders now, and the point below which the sweep removes unused copies early (workspace.mjs).
// Null when the disk gives no answer: then the status says nothing about it.
export function diskRoom(folder, { statfs = fs.statfsSync, floor = workspaceDiskFloor() } = {}) {
  // A new home has no job folder yet; it will be made on the disk of the nearest folder above.
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    try { const disk = statfs(at); return { free_bytes: disk.bavail * disk.bsize, low_below_bytes: floor }; }
    catch (error) { if (error.code !== 'ENOENT' || at === path.dirname(at)) return null; }
  }
}

const spawnThread = input => new Worker(new URL(import.meta.url), { workerData: { role: 'dalan-home-size', input }, execArgv: [] });

// Measures soon after the start and then every hour. status() answers at once from the last finished walk.
export function createHomeSize(input, { now = () => Date.now(), createWorker = spawnThread, firstMs = 60000, everyMs = HOUR, limitMs = WALK_LIMIT_MS } = {}) {
  let last = null, running = null;
  function measure() {
    if (running) return running;
    running = new Promise(resolve => {
      let worker;
      const end = () => { clearTimeout(limit); resolve(last); };
      const limit = setTimeout(() => worker?.terminate(), limitMs);
      limit.unref();
      try { worker = createWorker(input); } catch { end(); return; }
      worker.on('message', size => { last = { measured_at: new Date(now()).toISOString(), ...size }; });
      worker.on('error', () => {}); // the exit below ends the walk; the last answer stays, with its time
      worker.on('exit', end);
      worker.unref();
    }).finally(() => { running = null; }); // also when no thread could start: then the walk ends before `running` is set
    return running;
  }
  const first = setTimeout(measure, firstMs), again = setInterval(measure, everyMs);
  first.unref(); again.unref();
  return { measure, status: () => last ?? { measured_at: null }, close() { clearTimeout(first); clearInterval(again); } };
}

createHomeSize.spawn = spawnThread;

if (!isMainThread && workerData?.role === 'dalan-home-size') parentPort.postMessage(measureFolders(workerData.input));
