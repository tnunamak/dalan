// Reading a page of jobs runs the same few dozen queries for each job. SQLite spends about as long on preparing a short query as on
// answering it, so inside `read` a query that was prepared for one job is used again for the next. Only for reads that run to
// their end without a pause: `db.prepare` is the usual one again afterwards.
const MOST = 256; // some queries carry a time in their text and never come back

/** Run the synchronous `read`; `kept` (a Map of the caller) holds the statements between two calls. Returns what `read` returns. */
export function withReusedStatements(db, kept, read) {
  const own = Object.getOwnPropertyDescriptor(db, 'prepare'), prepare = db.prepare;
  db.prepare = sql => {
    let statement = kept.get(sql);
    if (statement) return statement;
    if (kept.size >= MOST) kept.clear();
    statement = prepare.call(db, sql);
    // A loop over rows may run the same query again before it ends, so each loop has a statement of its own.
    statement.iterate = (...values) => prepare.call(db, sql).iterate(...values);
    kept.set(sql, statement);
    return statement;
  };
  try { return read(); }
  finally { if (own) Object.defineProperty(db, 'prepare', own); else delete db.prepare; }
}
