# Backup and restore of the bridge database

## Problem

A person who upgrades Dalan and finds the new version broken has no documented way back. The older Dalan refuses a database that a newer Dalan upgraded (`database schema version N is newer than supported version M`), and nothing lists or restores the copy that exists. A bridge was rolled back from 0.9.76 to 0.9.74 by hand. A person whose disk fails has no short way to keep a copy of the bridge database on another disk. The only recipe stops the service and uses `sqlite3 .backup` and `lsof`.

## Decision

Three commands and one changed message. All work on `bridge.db` only.

- `dalan backup [--out FILE]` writes a copy with `VACUUM INTO` through a separate connection. SQLite documents `VACUUM INTO` as making a vacuumed copy of a live database, so the bridge keeps running. The plain copy is a 0600 scratch file beside the live database; it must pass `integrity_check`, and it is then sealed to `FILE` exactly like a pre-upgrade copy (below; v3 P2-1 "owner-encrypted snapshot") and overwritten and removed. An existing file is never overwritten, and with no usable storage key nothing is written (`owner_key_required`).
- `dalan restore --list [--dir DIR]` lists pre-upgrade copies (`bridge.db.pre-v<schema>-<time>.bak`, from the pre-upgrade backup) and manual backups (`bridge.db.backup-<time>.bak`), with schema, time, size and whether this install can open the schema. In `--dir`, any readable Dalan database counts, because `--out` takes any file name.
- `dalan restore FILE [--yes]` checks the file (readable, `integrity_check` ok, a Dalan database, schema at most `SUPPORTED_SCHEMA_VERSION`), then prints a plan: the backup, the current database, and how many jobs in the current database are newer than the backup. With `--yes` and the service stopped, it copies the backup next to the database first, moves the current database and its `-wal`, `-shm` and `-journal` files aside to `bridge.db.replaced-<time>`, renames the copy into place and runs `restore-check`. A failure after the move puts the files back. Nothing is deleted.
- The `unsupportedSchemaVersion` refusal now names the newest copy this Dalan can open and the command to restore it, or `dalan restore --list` and "install the Dalan version that upgraded this database, or a newer one". The schema number does not identify a release (no table maps schema to version), so the message cannot name a version number.

"Running" means a process listens on the admin socket, the check the CLI already uses for `doctor`. The stop command is exact when the unit file for this home exists (`dalan-<hash>.service`, from `unitName`); otherwise the message says to stop it the way it was started.

Restore touches `bridge.db` only. Keys, receipts, artifacts and the acknowledgment ledger stay. This follows the existing rule in `docs/operations.md`: restoring only `bridge.db` keeps newer positive acknowledgment proof, so a notice the receiver already accepted is not sent again.

## Prior art

What was read for this note:

- SQLite `VACUUM INTO` (sqlite.org/lang_vacuum.html) and the online backup API (sqlite.org/backup.html). `VACUUM INTO` writes a minimal copy of a live database to a new file and is transactional; the backup API copies page by page while other connections work. `VACUUM INTO` was chosen because the repo already uses it for the pre-upgrade copy (same code path, same 0600 handling) and it needs no extra binary.
- Litestream (litestream.io, how-it-works and the `restore` reference). It replicates continuously and restores to a point in time with `-timestamp` or `-txid`, writing to a new path with `-o`. It is the answer to losing the last hour of jobs. It needs a replica target and a long-running process, so it is not built here.
- Gitea (docs.gitea.com, Backup and Restore). `gitea dump` makes one archive of database, files and repositories and the page warns that parts change during a dump. Restore is a documented manual unpack. Its lesson is to say what the archive does not hold; the new docs do.
- Grafana (grafana.com, Back up Grafana). It tells the person to copy the configuration file, plugin data and the database. Read only in outline; this note does not rely on its details.
- PostgreSQL `pg_dump` and restore (postgresql.org, SQL Dump). A dump is a separate file that recreates the state at dump time, and the restore is a separate command. Same split as backup and restore here.

Not found or not read: an authoritative statement of how Grafana or Gitea refuse a database from a newer release. The refusal that names the way back is this repo's own design.

## Expect it to work because

The copy comes from the same `VACUUM INTO` that already protects every schema upgrade, so a consistent live copy is not a new mechanism. Restore is two renames in one directory, so it is atomic per file and reversible: the copy is made before the current database moves, and the old files go back if the final rename fails. The likeliest wrong assumption is that an older Dalan opens a copy a newer Dalan made at the older schema. The test makes a database at an old schema, lets this code upgrade it (which writes the real pre-upgrade copy), raises `user_version` to simulate the newer release, shows the refusal, restores with the CLI in an isolated home and reopens it with a real `Store`, finding the original jobs and not the later one. Other tests cover the refusals (corrupt, too new, not a bridge database, service running), a repeat restore that keeps both replaced databases, and a live-database backup. What this does not prove: a rollback across a release that changed more than the schema (config, keys), and a real 0.9.76 to 0.9.74 rollback.

## Not built

- Continuous replication or point-in-time restore (Litestream-like). An hourly `dalan backup` bounds loss to an hour; continuous replication needs a target and a running process.
- Backup and restore of keys, receipts, artifacts and the acknowledgment ledger in one command. The existing recipe covers them; combining them with stopped-service rules is a larger change.
- Automatic rollback when the new version fails to start. The person decides, because jobs made after the upgrade are lost.
- Naming the release that matches a schema number. Nothing records it.
- Encryption of backups. Copies are mode 0600; encrypt them on the other disk if it needs it.
- Pruning of manual backups. Only the three newest pre-upgrade copies are pruned.

## Sealed copy and witness (0.9.79)

Two rules of `docs/design/target-architecture-v3.md` (W6.4, lines 669 and 671) were disclosed as gaps in 0.9.78 and are enforced here.

- **Owner-encrypted pre-upgrade copy** (`src/upgrade-snapshot.mjs`). The copy is sealed with AES-256-GCM in 1 MiB chunks under a key derived (HKDF-SHA256, a fixed purpose string) from the existing `bridge.db.secrets/storage.key`. The header (schema, issuer generation, history digest, key id) is bound into every chunk, together with the chunk number and a last-chunk flag, so edits, reordering and truncation fail authentication. The storage lock is now taken before the copy so the key exists for a database old enough to have none. A missing, wrongly-moded or foreign key is the typed `owner_key_required` refusal: the upgrade does not run and no plain copy is written. The key needs no prompt, because it is a file the service already reads at every start; the open question was whether the owner is present at upgrade time, and nothing in the path needs them.
- **Witness checkpoint** (`src/restore-witness.mjs`). Each `dalan backup` and each pre-upgrade copy records a signed record in `DALAN_WITNESS_DIR`: home id, witness generation, link to the previous record, issuer generation (the `signing_kid` of `as-jwks.json`), schema, a high-water summary and a SHA-256 over the covered history. The signing key lives only in the witness folder. The digest also covers every settled or fault-isolated W4 settlement record and every admitted one, so a copy taken while an obligation was open cannot replace a Store that has since settled it (`RestoreResurrectsSettledRow`). A restore needs the candidate's digest to equal the newest checkpoint's, the issuer generation to match this home, and the live database's digest to equal it too. A checkpoint is taken only when a copy is made, so only a readable live database can show that nothing was committed after it; a live database that is gone or unreadable is refused too (v3 Amendment 2: v1 has no external witness of every commit). Every such refusal is `restore_unverified: <reason>` (`restore_witness_missing`, `restore_witness_invalid`, `restore_issuer_mismatch`, `restore_witness_mismatch`, `rollback_past_new_commit`, `live_state_unreadable`) and leaves the copy archive-only.
- **After a permitted restore** (`src/w4-restore.mjs`). Before the swap the copy takes the live database's `sqlite_sequence` high-water, so no sequence below it is handed out again, and a new settlement incarnation. When the bridge next opens, the deadlines that came due while it was stopped are settled, oldest first, before it admits a new job or batch slot (`settlement_service_unverified`, reason `recovery-backlog`); `dalan status` shows the backlog, the expected bound and the measured catch-up time.
- **Fence.** `restore --yes` takes the storage lock every Store takes to open, plus a write transaction on the live database, and holds both from the comparison through the rename. A bridge that is starting waits; a writer that already has the Store open makes the restore stop with `restore_fence_busy`. A bridge that is running without having bound its admin socket yet and is idle in WAL mode is not seen by this fence; the stop-the-service rule still applies.
- **Verify before swap.** The copy is staged in a private folder beside the database, `restore-check` runs on it (with a copy of the live key), and only then does the current database move aside.

Prior art: pgBackRest and restic both encrypt to an owner key and check a manifest before restoring. Not built: a continuously updated witness written by the running service (checkpoints exist as of the last backup or upgrade), a witness outside the OS account, coverage of grants, revocations, receipts and artifacts, and the same rule for the automatic rollback in `dalan service update`.
