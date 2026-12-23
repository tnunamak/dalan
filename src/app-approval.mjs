// Approvals from an app that ships Dalan (docs/app-approval.md). The app starts its own Dalan with a socket pair; a click in the
// app sends an approval over it. An approval is one click ID, with a client ID of its own, one connection and one grant, so the
// checks of every other worker apply to it. Nothing here runs in a Dalan that was started without the line.
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { APP_APPROVAL_REDIRECT, APP_LINE_ENV, APP_LINE_ERRORS, APP_LINE_FD, APP_LINE_VERSION, MAX_APPROVALS, lineReader, parseAppMessage } from './app-line-messages.mjs';

export const PASS_SECONDS = 600;
export const STATEMENT_SECONDS = 300; // what a lender sends, by its own clock
export const STATEMENT_MAX_SECONDS = 900; // and the furthest ahead that Dalan accepts
export const PASS_SCOPES = 'dalan.read dalan.work';
const GRANT_SECONDS = 100 * 365 * 86400; // an approval lasts until it is ended

// Only the line writes an approval. The records that can write never leave this file: the sign-in server gets `view`, which only
// reads, and the server gets `serve`, which runs this file's handlers on the line that was taken at the start. `store` is the
// AsStore; `line` is what takeAppLine returned.
export function appApprovals(store, line) {
  const records = appRecords(store);
  let served = false;
  return Object.freeze({
    view: Object.freeze({
      audience: records.audience, byClient: records.byClient, stands: records.stands, client: records.client,
      madeWorkers: records.madeWorkers, get open() { return records.open; },
    }),
    // `signIn` is the sign-in server's part: { provider, account, resource, issuerPath, assertClock }. `workers` is what
    // lenderWorkers needs.
    serve({ signIn, workers, log, stop }) {
      if (served) throw new Error('the app line is served already');
      served = true;
      serveAppLine(line, { records, log, stop, handle: createApprovals({ signIn: { ...signIn, records }, log, workers: lenderWorkers({ ...workers, records }) }) });
    },
  });
}

// The records, in the sign-in database. They add tables of their own and change none, so an older release opens the same data.
function appRecords(store) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS app_installation(id INTEGER PRIMARY KEY CHECK(id=1), audience TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_workers(worker TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS app_clicks(click TEXT PRIMARY KEY, client_id TEXT UNIQUE, worker TEXT, circle TEXT, key TEXT,
      connection_id TEXT, grant_id TEXT, ended_at INTEGER, ended_reason TEXT) WITHOUT ROWID;`);
  db.prepare('INSERT OR IGNORE INTO app_installation(id,audience) VALUES(1,?)').run(`urn:dalan:installation:${randomUUID()}`);
  const audience = db.prepare('SELECT audience FROM app_installation WHERE id=1').get().audience;
  // Lenders are refused until the app's list arrives, and for good once the line has closed.
  let open = false, shut = false;
  const byClick = click => db.prepare('SELECT * FROM app_clicks WHERE click=?').get(click);
  const byClient = clientId => typeof clientId === 'string' ? db.prepare('SELECT * FROM app_clicks WHERE client_id=?').get(clientId) : undefined;
  // Names that a click made. The owner takes one away by adding a worker of their own under it (forgetLenderName, workers.mjs).
  const madeWorker = worker => !!db.prepare('SELECT 1 FROM app_workers WHERE worker=?').get(worker);
  // Standing: not ended by the app, its connection not revoked by anything else (`dalan connect revoke`), and its worker name
  // still a lender's.
  const stands = row => !!row && row.ended_at === null && store.connectionIsLive(row.connection_id) && madeWorker(row.worker);
  const unended = () => db.prepare('SELECT * FROM app_clicks WHERE ended_at IS NULL').all();
  const markEnded = (click, reason) => db.prepare('UPDATE app_clicks SET ended_at=?,ended_reason=? WHERE click=? AND ended_at IS NULL').run(store.now(), reason, click);
  return {
    store, audience, byClick, byClient, stands,
    get open() { return open && !shut; },
    listed() { open = true; },
    refuseAll() { open = false; },
    shut() { shut = true; },
    standing: () => unended().filter(stands),
    unended,
    // Returns true when this call ended a standing approval. A click ID that Dalan never saw is remembered as ended too: the end
    // may arrive before the click.
    end(click, reason) {
      const row = byClick(click);
      if (!row) { db.prepare('INSERT INTO app_clicks(click,ended_at,ended_reason) VALUES(?,?,?)').run(click, store.now(), reason); return false; }
      if (row.ended_at !== null) return false;
      const stood = stands(row);
      // One transaction with the revocation, so that no crash leaves a lender in with its click marked ended, or the reverse.
      store.revokeGrant(row.grant_id, reason, () => markEnded(click, reason));
      return stood;
    },
    add({ click, clientId, worker, circle, key, grantId, resource }) {
      store.tx(() => {
        const connectionId = store.insertConnection({ worker, grantId, clientId, redirectUri: APP_APPROVAL_REDIRECT, resource, scopes: PASS_SCOPES });
        db.prepare('INSERT INTO app_clicks(click,client_id,worker,circle,key,connection_id,grant_id) VALUES(?,?,?,?,?,?,?)')
          .run(click, clientId, worker, circle, key, connectionId, grantId);
      });
    },
    // The sign-in library's client record, made from the approval each time it is asked for: an ended approval has none.
    client(clientId) {
      const row = byClient(clientId);
      if (!stands(row)) return undefined;
      return {
        client_id: row.client_id, token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: row.key }] },
        grant_types: ['client_credentials'], response_types: [], redirect_uris: [], scope: PASS_SCOPES,
      };
    },
    // The key of the last approval of the name, standing or ended.
    lastKey: worker => db.prepare('SELECT k.key FROM app_clicks k JOIN connections c USING(connection_id) WHERE k.worker=? ORDER BY c.rowid DESC LIMIT 1').get(worker)?.key,
    // Ended approvals count: what was sent to the name, and what it kept, was meant for that circle.
    usedByOtherCircle: (worker, circle) => !!db.prepare('SELECT 1 FROM app_clicks WHERE worker=? AND circle<>? LIMIT 1').get(worker, circle),
    madeWorker,
    madeWorkers: () => db.prepare('SELECT worker FROM app_workers').all().map(row => row.worker),
    rememberWorker(worker) { db.prepare('INSERT OR IGNORE INTO app_workers(worker) VALUES(?)').run(worker); },
  };
}

// What one message does. `signIn` is { records, provider, account, resource, issuerPath, assertClock }.
// `workers` makes and guards worker names: { taken(name), ensure(name), takeBackTools(name) }. Call it for one message at a time.
function createApprovals({ signIn, workers, log }) {
  const { records, provider, account, resource, issuerPath, assertClock } = signIn;
  const refusal = error => ({ ok: false, error, message: APP_LINE_ERRORS[error] });
  const approved = row => ({
    ok: true, click: row.click, worker: row.worker, circle: row.circle, client_id: row.client_id, audience: records.audience,
    token_path: `${issuerPath}/token`, work_path: new URL(resource).pathname, alg: 'EdDSA',
    statement_seconds: STATEMENT_SECONDS, statement_max_seconds: STATEMENT_MAX_SECONDS, pass_seconds: PASS_SECONDS,
  });
  async function approve({ click, key, worker, circle }) {
    if (!records.open) return refusal('list_not_sent');
    const known = records.byClick(click);
    if (known) {
      if (!records.stands(known)) return refusal('ended_click');
      if (known.key !== key) return refusal('other_key');
      if (known.worker !== worker || known.circle !== circle) return refusal('click_reused');
      return approved(known);
    }
    try { assertClock('approves no lender'); }
    catch (error) { if (error.code === 'clock_unverified') return refusal('clock_unverified'); throw error; }
    if (records.usedByOtherCircle(worker, circle)) return refusal('name_of_other_circle');
    const standing = records.standing();
    const replaced = standing.filter(row => row.worker === worker);
    if (workers.taken(worker, replaced)) return refusal('name_in_use');
    if (standing.length - replaced.length >= MAX_APPROVALS) return refusal('too_many_approvals');
    workers.ensure(worker);
    // What the owner gave the name was for the computer that had its key. Another key starts with what every worker has.
    // Done before the approval is written, so that a failure leaves the name with fewer rights, never a new key with more.
    const earlier = records.lastKey(worker);
    if (earlier !== undefined && earlier !== key) workers.takeBackTools(worker);
    // A new click for the same lender ends the old one, with its key, before the new one exists.
    for (const row of replaced) records.end(row.click, 'app_replaced');
    const clientId = `dalan-app-${randomUUID()}`;
    const grant = new provider.Grant({ accountId: account, clientId, expiresIn: GRANT_SECONDS });
    grant.addResourceScope(resource, PASS_SCOPES);
    const grantId = await grant.save();
    records.add({ click, clientId, worker, circle, key, grantId, resource });
    log({ kind: 'app_approval', event: 'approved', worker, replaced: replaced.length });
    return approved(records.byClick(click));
  }
  function endAll(rows, reason) {
    const ended = rows.filter(row => records.end(row.click, reason));
    for (const row of ended) log({ kind: 'app_approval', event: 'ended', worker: row.worker, reason });
    return ended.map(row => row.click);
  }
  const handlers = {
    approve,
    end: ({ click }) => ({ ok: true, ended: endAll([{ worker: records.byClick(click)?.worker, click }], 'app_ended') }),
    end_circle: ({ circle }) => ({ ok: true, ended: endAll(records.unended().filter(row => row.circle === circle), 'app_ended') }),
    // The list can only end approvals. A click that it does not name ends; a click that Dalan does not hold is only reported.
    standing: ({ clicks }) => {
      const listed = new Set(clicks);
      const ended = endAll(records.unended().filter(row => !listed.has(row.click)), 'app_not_standing');
      const standing = records.standing().map(row => row.click);
      const held = new Set(standing);
      records.listed();
      return { ok: true, standing: clicks.filter(click => held.has(click)), ended, unknown: clicks.filter(click => !held.has(click)) };
    },
  };
  return async message => ({ id: message.id, ...await handlers[message.type](message) });
}

// The worker a click names. It is made while Dalan runs: written to the worker file through the same path that `dalan worker add`
// uses, then put into the profile that the server, the store and the sign-in server already hold.
function lenderWorkers({ file, profile, db, records, addWorker, readEntry, loadEntry, activeConnection, startRelationship, registerTools, takeBackTools }) {
  // Exactly what ensure() writes: least rights, no repository. `dalan worker add` writes no workspaceAllowed, so a worker the
  // owner added under a name that was once a lender's does not pass for this feature's own.
  const least = entry => Object.keys(entry).sort().join() === 'repos,unmediated_effects,workspaceAllowed'
    && entry.repos.length === 0 && entry.unmediated_effects === true && entry.workspaceAllowed === false;
  return {
    takeBackTools,
    // A name is taken unless this feature made it and nobody has changed or used it for something else since.
    taken(name, standing) {
      const connection = activeConnection(name);
      if (connection && !standing.some(row => row.connection_id === connection.connection_id)) return true;
      const entry = readEntry(file, name);
      if (records.madeWorker(name)) return !!entry && !least(entry);
      return !!entry || profile.workers.has(name)
        || !!records.store.db.prepare('SELECT 1 FROM connections WHERE worker=? LIMIT 1').get(name)
        || !!db.prepare('SELECT 1 FROM relationships WHERE counterpart_ref=? LIMIT 1').get(name)
        || !!db.prepare('SELECT 1 FROM assignments WHERE target_worker=? LIMIT 1').get(name);
    },
    ensure(name) {
      records.rememberWorker(name); // before the file: a stop between the two leaves a name that a new click may use
      if (!readEntry(file, name)) addWorker(file, name, { workspaceAllowed: false });
      profile.workers.set(name, loadEntry(file, name));
      profile.lenders.add(name);
      startRelationship(db, name);
      registerTools(name);
    },
  };
}

// Takes the line that the app left on descriptor 3, or null. Call it before anything starts a child process. The setting is
// removed, so no child is told of a line it does not have.
export function takeAppLine(env = process.env) {
  const value = env[APP_LINE_ENV] ?? env.DOT_BRIDGE_APP_LINE_FD;
  delete env[APP_LINE_ENV]; delete env.DOT_BRIDGE_APP_LINE_FD;
  if (value === undefined || value === '') return null;
  if (value !== String(APP_LINE_FD)) throw new Error(`${APP_LINE_ENV} must be ${APP_LINE_FD}`);
  // Another program of this user can write into a pipe through /proc. It cannot open a socket there.
  let socket = false;
  try { socket = fs.fstatSync(APP_LINE_FD).isSocket(); } catch { /* not open */ }
  if (!socket) throw new Error(`${APP_LINE_ENV}: descriptor ${APP_LINE_FD} is not a socket`);
  const line = new net.Socket({ fd: APP_LINE_FD, readable: true, writable: true });
  // A socket with a network address can have another computer at its other end.
  if (Object.keys(line.address() ?? {}).length) throw new Error(`${APP_LINE_ENV}: descriptor ${APP_LINE_FD} is a network socket`);
  line.on('error', () => {}); // a write after the app has gone; the close that follows is what counts
  line.unref(); // the listeners keep Dalan running; a start that fails must not be held open by the line
  return line;
}

export const appLineHello = (version, error) => ({
  type: 'hello', version: APP_LINE_VERSION, dalan: version, can_approve: !error,
  ...(error ? { error: error.code, message: error.message } : {}),
});
export const writeAppLine = (line, value) => { if (!line.destroyed && line.writable) line.write(`${JSON.stringify(value)}\n`); };
export const stopSelf = () => process.kill(process.pid, 'SIGTERM');

// Reads the line and answers, one message after the other. When the line closes, lenders are refused at once and for good, what
// had already arrived is still done (it may be an end), and Dalan stops.
export function serveAppLine(line, { handle, records, log, stop = stopSelf }) {
  let tail = Promise.resolve(), closed = false;
  const answer = async parsed => {
    if (parsed.error) {
      if (parsed.closes) records.refuseAll();
      log({ kind: 'app_line_refused', error: parsed.error });
      return { id: parsed.id, ok: false, error: parsed.error, message: APP_LINE_ERRORS[parsed.error], ...(parsed.closes ? { lenders_refused: true } : {}) };
    }
    try { return await handle(parsed.message); }
    catch (error) {
      // The class only: an error text could hold what was sent.
      log({ kind: 'app_line_failed', type: parsed.message.type, error_class: error?.code ?? error?.name ?? 'Error' });
      if (parsed.message.type !== 'approve') records.refuseAll();
      return { id: parsed.message.id, ok: false, error: 'failed', message: APP_LINE_ERRORS.failed, ...(parsed.message.type !== 'approve' ? { lenders_refused: true } : {}) };
    }
  };
  // No line ends the process. Whatever one breaks, it is answered bad_message and every lender is refused, because Dalan
  // cannot know what the app meant; the lines after it are still done.
  const broken = { error: 'bad_message', id: null, closes: true };
  const next = parsed => {
    tail = tail.then(async () => {
      try { writeAppLine(line, await answer(parsed)); }
      catch (error) {
        records.refuseAll();
        try { log({ kind: 'app_line_failed', error_class: error?.name ?? 'Error' }); } catch { /* the answer still goes out */ }
        writeAppLine(line, { id: broken.id, ok: false, error: broken.error, message: APP_LINE_ERRORS[broken.error], lenders_refused: true });
      }
    });
  };
  // Read as it arrives, not when its turn comes: a long queue then holds small answers and not the lines.
  const judge = bytes => { try { return parseAppMessage(bytes); } catch { return broken; } };
  const read = lineReader(bytes => next(judge(bytes)), () => next({ error: 'too_long', id: null, closes: true }));
  const gone = () => {
    if (closed) return;
    closed = true;
    records.shut();
    log({ kind: 'app_line_closed' });
    tail = tail.then(stop);
  };
  writeAppLine(line, { type: 'ready', version: APP_LINE_VERSION });
  line.on('data', read);
  line.once('end', gone).once('close', gone).once('error', gone);
  if (line.destroyed) gone();
}
