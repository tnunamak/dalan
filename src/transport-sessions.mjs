import {AsyncLocalStorage} from 'node:async_hooks';
import {randomBytes} from 'node:crypto';

// v3 T10: the "known executor session" is the MCP Streamable HTTP session a claim was granted on. The bridge observes
// it; it never infers one. On a worker `initialize` the bridge returns an Mcp-Session-Id (MCP 2025-11-25, Transports,
// Session Management); a client that echoes it lets every later call be attributed to that session. The header is never
// required: a request without it, or with an id this bridge did not issue to this principal, is served as before and
// its session is recorded as unknown (NULL). Turn issuing off here; recorded sessions keep their rows.
export const ISSUE_TRANSPORT_SESSIONS=true;
// Issued sessions that no claim names are pruned after this long, so a client that initializes often cannot grow the
// table without bound. A pruned id is then unknown, which is served exactly like a request without the header.
export const TRANSPORT_SESSION_RETENTION_MS=30*86400000;

// The session of the request that is being dispatched. Claim writes read it, so a grant records the session it was
// made on and nothing else; code outside a request (sweeps, the owner socket, tests) sees null.
export const grantTransportSession=new AsyncLocalStorage();
export const currentTransportSession=()=>grantTransportSession.getStore()??null;

// Recheck known issuing sessions inside the grant's writer transaction. An
// ended session cannot start new work, but it never settles a previous epoch.
export function assertCurrentTransportSession(db) {
  const id=currentTransportSession();
  if(id!==null&&!db.prepare('SELECT 1 FROM transport_sessions WHERE session_id=? AND ended_at IS NULL').get(id))
    throw Object.assign(new Error('transport_session_ended: the issuing MCP session ended before this grant'),
      {code:'transport_session_ended'});
}

export function migrateTransportSessions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS transport_sessions(
    session_id TEXT PRIMARY KEY, worker TEXT NOT NULL, subject TEXT NOT NULL, connection_id TEXT,
    issued_at TEXT NOT NULL, ended_at TEXT, issuer TEXT)`);
  if(!db.prepare("SELECT 1 FROM pragma_table_info('transport_sessions') WHERE name='issuer'").get())
    db.exec('ALTER TABLE transport_sessions ADD COLUMN issuer TEXT');
  if(!db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='transport_session_id'").get())
    db.exec('ALTER TABLE claims ADD COLUMN transport_session_id TEXT');
}

const nonblank=value=>typeof value==='string'&&value.length>0?value:null;
const binding=principal=>[principal.worker??'dot',principal.subject??'local-principal',
  nonblank(principal.connection_id)??(principal.builtin?'':null),nonblank(principal.issuer)];

export function issueTransportSession(db,principal,now=new Date()) {
  const id=randomBytes(24).toString('base64url'),at=now.toISOString();
  const cutoff=new Date(now.getTime()-TRANSPORT_SESSION_RETENTION_MS).toISOString();
  db.prepare('DELETE FROM transport_sessions WHERE issued_at<? AND session_id NOT IN (SELECT transport_session_id FROM claims WHERE transport_session_id IS NOT NULL)').run(cutoff);
  db.prepare('INSERT INTO transport_sessions(session_id,worker,subject,connection_id,issuer,issued_at) VALUES(?,?,?,?,?,?)').run(id,...binding(principal),at);
  return id;
}

// {session_id,ended_at} for an id this bridge issued to this principal; null for no header, an unknown id, or an id
// issued to someone else. Callers serve null exactly like a request without the header.
// Legacy rows are not retroactively attributed: when a principal supplies a field absent
// from the old row, a fresh initialization is needed to restore transport attribution.
export function observeTransportSession(db,header,principal) {
  if(typeof header!=='string'||!header) return null;
  const [worker,subject,connectionId,issuer]=binding(principal);
  return db.prepare('SELECT session_id,ended_at FROM transport_sessions WHERE session_id=? AND worker=? AND subject=? AND connection_id IS ? AND issuer IS ?')
    .get(header,worker,subject,connectionId,issuer)??null;
}

// A client DELETE ends its session. Claims granted on it are not touched: their work stays as it is.
export function endTransportSession(db,header,principal,now=new Date()) {
  const session=observeTransportSession(db,header,principal);
  if(!session) return null;
  if(!session.ended_at) db.prepare('UPDATE transport_sessions SET ended_at=? WHERE session_id=? AND ended_at IS NULL').run(now.toISOString(),session.session_id);
  return observeTransportSession(db,header,principal);
}
