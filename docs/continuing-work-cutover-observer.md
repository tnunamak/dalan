# Observe the 0.9.10 to 0.9.11 systemd cutover

The operator should know whether the candidate is actually serving, or whether the package selection, running process, database and retained rollback receipt disagree. This recipe observes a separately authorized cutover; it does not activate, restart, update, fetch private state, or restore anything.

Before the authorized cutover, save the approved release/tarball integrity, exact systemd user unit, its current MainPID, the canonical selected repo, and the original work request and nonsecret receipt IDs. Preserve a consistent pre-upgrade backup using the operator's existing procedure and record its schema, checksum, and matching original receipt. Keep it separate from candidate evidence; do not read WAL or subscription keys manually. Never repair incompatibility by changing `user_version`.

After the cutover, run on that host as the operator with the correct private service home and unit already known:

```sh
dalan service status --home "$DALAN_SERVICE_HOME" --json |
  jq '{version, last_result: (.last_result | {outcome, version, previous_version, timestamp}), failed_release}'
systemctl --user show "$DALAN_SERVICE_UNIT" -p ActiveState -p SubState -p MainPID --no-pager
pid=$(systemctl --user show "$DALAN_SERVICE_UNIT" -p MainPID --value)
case "$pid" in ''|0|*[!0-9]*) printf '%s\n' 'indeterminate: no live MainPID';; *)
  cwd=$(readlink -e "/proc/$pid/cwd") || { printf '%s\n' 'indeterminate: process changed'; exit 1; }
  expected=$(readlink -e "$DALAN_SERVICE_HOME/current") || exit 1
  test "$cwd" = "$expected" && printf '%s\n' 'running cwd matches current package'
  node -e 'const v=require(process.argv[1]).version; console.log("running package",v)' "$cwd/package.json"
  test "$(systemctl --user show "$DALAN_SERVICE_UNIT" -p MainPID --value)" = "$pid" ||
    printf '%s\n' 'indeterminate: process changed during observations'
  ;;
esac
```

Read the database schema with `sqlite3 -readonly "$BRIDGE_DB" 'PRAGMA user_version;'` (or a read-only SQLite API) on the operator-confirmed state path. Read the backup's schema 75 the same way on the verified consistent backup copy. Compare the pre-recorded original terminal `receipt_id` in a read-only query scoped to its exact work ID; do not export report text, owner tokens, environment variables, or entire database rows. The published version is the package proven by the operator-approved registry integrity, not the selected symlink or version returned by a different shell binary.

Use **committed** only when the matching activation timestamp and result say `updated`, actual active PID remained stable and its cwd matches current, running package and approved publication both match 0.9.11, live schema is 76, and the schema-75 backup receipt/checksum matches the pre-upgrade record. **Rolled back** needs an observed `rolled_back` result for this attempt, old running package and schema 75, and matching original receipt. A missing/changed PID, unreadable backup, unknown state, pending journal, or `commit_uncertain`/failure is **indeterminate**; leave it alone and reconcile with the operator. A result file or no journal is not proof by itself.

Inert decision-table dry run (no systemd or filesystem calls):

```sh
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
const assess = x => x.fresh && x.stablePid && x.cwdMatches && x.published && x.backupMatches ?
  x.outcome==='updated' && x.version==='0.9.11' && x.schema===76 ? 'committed' :
  x.outcome==='rolled_back' && x.version==='0.9.10' && x.schema===75 ? 'rolled_back' :
  'indeterminate' : 'indeterminate';
const fixture={fresh:true,stablePid:true,cwdMatches:true,published:true,backupMatches:true,
  outcome:'updated',version:'0.9.11',schema:76};
assert.equal(assess(fixture),'committed');
for(const key of ['fresh','stablePid','cwdMatches','published','backupMatches'])
  assert.equal(assess({...fixture,[key]:false}),'indeterminate');
assert.equal(assess({...fixture,outcome:'commit_uncertain'}),'indeterminate');
assert.equal(assess({...fixture,outcome:'rolled_back',version:'0.9.10',schema:75}),'rolled_back');
console.log('PASS synthetic committed/rollback/indeterminate classification');
NODE
```
