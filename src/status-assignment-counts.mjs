// The durable projection counts every assignment by worker and stored status;
// the current clock and claimability still determine the live queued count.
export function migrateStatusAssignmentCounts(db) {
  // Idempotent: a database whose version was lowered by hand keeps its live counts.
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='status_assignment_counts'").get()) return;
  db.exec(`
    CREATE TABLE status_assignment_counts(
      worker TEXT NOT NULL, status TEXT NOT NULL, count INTEGER NOT NULL CHECK(count>=0),
      PRIMARY KEY(worker,status)) WITHOUT ROWID;
    INSERT INTO status_assignment_counts SELECT target_worker,status,count(*)
      FROM assignments GROUP BY target_worker,status;
    CREATE TRIGGER status_assignment_count_insert AFTER INSERT ON assignments BEGIN
      INSERT INTO status_assignment_counts VALUES(NEW.target_worker,NEW.status,1)
        ON CONFLICT(worker,status) DO UPDATE SET count=count+1;
    END;
    CREATE TRIGGER status_assignment_count_delete AFTER DELETE ON assignments BEGIN
      UPDATE status_assignment_counts SET count=count-1 WHERE worker=OLD.target_worker AND status=OLD.status;
      DELETE FROM status_assignment_counts WHERE worker=OLD.target_worker AND status=OLD.status AND count=0;
    END;
    CREATE TRIGGER status_assignment_count_update AFTER UPDATE OF target_worker,status ON assignments
      WHEN OLD.target_worker IS NOT NEW.target_worker OR OLD.status IS NOT NEW.status BEGIN
      UPDATE status_assignment_counts SET count=count-1 WHERE worker=OLD.target_worker AND status=OLD.status;
      DELETE FROM status_assignment_counts WHERE worker=OLD.target_worker AND status=OLD.status AND count=0;
      INSERT INTO status_assignment_counts VALUES(NEW.target_worker,NEW.status,1)
        ON CONFLICT(worker,status) DO UPDATE SET count=count+1;
    END;
  `);
}

export function statusAssignmentWorkers(db) {
  return db.prepare('SELECT DISTINCT worker FROM status_assignment_counts').all().map(row=>row.worker);
}

export function readStatusAssignmentCounts(db, liveQueuePredicate, worker) {
  const counts=worker===undefined
    ? db.prepare("SELECT status,sum(count) count FROM status_assignment_counts WHERE status<>'queued' GROUP BY status").all()
    : db.prepare("SELECT status,count FROM status_assignment_counts WHERE worker=? AND status<>'queued'").all(worker);
  const scope=worker===undefined?'':' AND target_worker=?';
  const queued=db.prepare(`SELECT count(*) count FROM assignments WHERE status='queued'${scope} AND (${liveQueuePredicate})`)
    .get(...(worker===undefined?[]:[worker])).count;
  if(queued) counts.push({status:'queued',count:queued});
  return counts.sort((a,b)=>a.status<b.status?-1:a.status>b.status?1:0);
}
