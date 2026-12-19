// SQLite extended result codes keep the primary code in the low byte.
// Never classify a domain/refusal error by its text (or a wrapped cause).
export function sqliteContention(error) {
  const code=error?.code;
  if (code==='ERR_SQLITE_ERROR') {
    const number=error.errcode;
    if (!Number.isInteger(number)||number<0||number>0x7fffffff) return null;
    const primary=number&255;
    return primary===5?'busy':primary===6?'locked':null;
  }
  if (['SQLITE_BUSY','SQLITE_BUSY_RECOVERY','SQLITE_BUSY_SNAPSHOT','SQLITE_BUSY_TIMEOUT'].includes(code)) return 'busy';
  if (['SQLITE_LOCKED','SQLITE_LOCKED_SHAREDCACHE','SQLITE_LOCKED_VTAB'].includes(code)) return 'locked';
  return null;
}

// A SQLite refusal at a route boundary does not prove that earlier steps did
// not commit. Some nominal read routes also record delivery/fetch observations.
export function sqliteContentionProblem(error) {
  if (!sqliteContention(error)) return null;
  return {code:'store_busy',error:'Storage is busy. The operation returned no confirmed result.',
    observation:'unknown',request_certainty:'unconfirmed'};
}

export function beginSqliteWrite(db,onContention) {
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) {
    // This opt-in conversion proves only that the transaction never began.
    if (onContention&&sqliteContention(error)) throw onContention(error);
    throw error;
  }
}
