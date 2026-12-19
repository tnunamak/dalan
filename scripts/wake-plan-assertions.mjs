import assert from 'node:assert/strict';

const plans = (prepare, sql) => prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail);

export function assertWakePlan(prepare, statements, recentNamedSql) {
  const one = (name, predicate) => {
    const sql = [...new Set(statements)].find(predicate);
    assert(sql, name+': expected the actual route statement');
    return sql;
  };
  const ranged = (name, sql, expected, count=1) => {
    const plan = plans(prepare, sql);
    assert(!plan.some(line=>/USE TEMP B-TREE.*ORDER BY/.test(line)), name+': unexpected sort: '+plan.join('; '));
    assert.equal(plan.filter(line=>expected.test(line)).length, count, name+': '+plan.join('; '));
  };
  ranged('outstanding wakes', one('outstanding wake', q=>q.includes("state IN ('pending','sending','failed')")&&q.includes('count(*)')),
    /^SEARCH notifications USING INDEX notifications_wake_gate \(subscription_id=\? AND state=\?\)/);
  ranged('recent named wakes', recentNamedSql,
    /^SEARCH n USING INDEX notifications_wake_time \(subscription_id=\? AND state=\? AND <expr>>\?\)/);
  // DISTINCT uses a temporary set only over the bounded cadence window; an ORDER BY sort is never okay.
  const legacy = one('legacy clock', q=>q.includes('SELECT max(at) at FROM'));
  ranged('legacy delivered/sending extrema', legacy,
    /^SEARCH notifications USING INDEX notifications_wake_time \(subscription_id=\? AND state=\?\)/, 2);
  // EQP alone reports the same range whether SQLite takes one index endpoint or loops through history.
  assert.equal(prepare('EXPLAIN '+legacy).all().filter(row=>row.opcode==='SeekLE').length,2,'legacy cadence must seek both extrema');
  for (const [name, prefix] of [['latest item wake','SELECT state,last_error'],['latest candidate notification','SELECT id,state']]) {
    const sql = one(name, q=>q.startsWith(prefix+' FROM notifications'));
    assert.match(sql, /\bLIMIT 1\s*$/i, name+': missing LIMIT 1');
    ranged(name, sql, /^SEARCH notifications USING INDEX notifications_wake_latest \(request_id=\? AND subscription_id=\?\)/);
  }
  ranged('send by id', one('send by id', q=>q==='SELECT * FROM notifications WHERE id=?'),
    /^SEARCH notifications USING INDEX sqlite_autoindex_notifications_1 \(id=\?\)/);
  for (const sql of new Set(statements)) {
    if (!/^\s*SELECT/i.test(sql) || !/\bnotifications\b/i.test(sql)) continue;
    assert(!plans(prepare, sql).some(line=>/^SCAN (notifications\b|n\b)|USE TEMP B-TREE.*ORDER BY/.test(line)),
      'notification scan/sort: '+sql);
  }
}
