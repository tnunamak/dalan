#!/usr/bin/env python3
import importlib.util
from contextlib import closing
import hashlib
from unittest.mock import patch
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('backup', Path(__file__).with_name('online-disaster-backup.py'))
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)


class BackupPolicyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('TEST_TMPDIR', str(Path.home() / '.tmp')))
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def evidence(self, output):
        path = output / 'artifact-evidence.jsonl'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_nested_mirrors_and_worktrees_are_excluded_without_reading_packs(self):
        mirror = self.root / 'custom/nested/mirrors/workers/a/repo.git'
        (mirror / 'objects/pack').mkdir(parents=True)
        (mirror / 'refs/heads').mkdir(parents=True)
        (mirror / 'objects/pack/secret.pack').write_bytes(b'not a backup input')
        (mirror / 'refs/heads/main').write_text('a' * 40 + '\n')
        workspace = self.root / 'custom/deep/worktrees/job'
        workspace.mkdir(parents=True)
        (workspace / 'large.bin').write_bytes(b'disposable')
        # Detect a bare mirror directly below an arbitrary configured root, too.
        direct = self.root / 'custom/bare.git'
        (direct / 'objects').mkdir(parents=True)
        (direct / 'refs').mkdir()
        (direct / 'HEAD').write_text('ref: refs/heads/main\n')
        checkout = self.root / 'custom/unusual-checkout'
        checkout.mkdir()
        (checkout / '.git').write_text('gitdir: /outside/the/capture\n')
        (checkout / 'private-build-output').write_bytes(b'disposable')
        (self.root / 'custom/keep').write_bytes(b'durable')
        files, excluded = backup.inventory(self.root, ['custom'])
        self.assertEqual([str(p.relative_to(self.root)) for p, _ in files], ['custom/keep'])
        self.assertEqual(len(excluded), 4)
        refs = next(x['refs_only'] for x in excluded if x['path'].endswith('/mirrors'))
        self.assertEqual(refs[0], {'oid': 'a' * 40})
        self.assertEqual(set(refs[0]), {'oid'})

    def test_disk_floor_refuses_equal_or_less_than_fifty_decimal_gb_after_projection(self):
        for remaining in [backup.FLOOR - 1, backup.FLOOR]:
            with self.subTest(remaining=remaining), self.assertRaises(RuntimeError):
                backup.require_space(remaining + 1024, 1024)
        backup.require_space(backup.FLOOR + 1025, 1024)

    def test_one_backup_cleanup_on_success_and_failure_retains_receipt_only(self):
        for fail in [False, True]:
            output = self.root / str(fail)
            try:
                with backup.OwnedCopies(output) as owned:
                    (owned.backup / 'data').write_bytes(b'private backup')
                    (owned.restore / 'data').write_bytes(b'private restore')
                    with self.assertRaises(RuntimeError):
                        with backup.OwnedCopies(output):
                            self.fail('a second backup was admitted')
                    if fail:
                        raise ValueError('seeded verification failure')
            except ValueError:
                self.assertTrue(fail)
            self.assertFalse((output / 'backup').exists())
            self.assertFalse((output / 'restore').exists())
            receipt = json.loads((output / 'receipt.json').read_text())
            self.assertGreater(receipt['removed_allocated_bytes'], 0)
            self.assertEqual(receipt['status'], 'failed' if fail else 'qualified')
            self.assertTrue(receipt['owned_copies_absent'])

    def test_receipt_failures_never_return_qualified(self):
        real_write = backup.write_json
        for fail_on_call, preserves_copy in [(1, True), (2, False)]:
            output = self.root / f'receipt-failure-{fail_on_call}'
            receipt_calls = 0

            def fail_receipt(path, value, budget=None):
                nonlocal receipt_calls
                if path.name == 'receipt.json':
                    receipt_calls += 1
                    if receipt_calls == fail_on_call:
                        raise OSError('seeded receipt write failure')
                return real_write(path, value, budget)

            with patch.object(backup, 'write_json', fail_receipt):
                with self.assertRaisesRegex(RuntimeError, 'receipt'):
                    with backup.OwnedCopies(output) as owned:
                        (owned.backup / 'payload').write_bytes(b'owned')
            if preserves_copy:
                self.assertTrue((output / 'backup').is_dir())
                self.assertFalse((output / 'receipt.json').exists())
                continue
            receipt = json.loads((output / 'receipt.json').read_text())
            self.assertNotEqual(receipt['status'], 'qualified')

    def test_online_backup_includes_committed_wal_and_keeps_source_inode(self):
        source = self.root / 'live.db'
        with closing(sqlite3.connect(source)) as writer, writer:
            writer.execute('PRAGMA journal_mode=WAL')
            writer.execute('CREATE TABLE queue(id INTEGER)')
            writer.execute('INSERT INTO queue VALUES(42)')
            writer.commit()
            inode = source.stat().st_ino
            output = self.root / 'image.db'
            info = backup.database_backup(source, output, backup.Budget(self.root))
            with backup.read_database(output) as restored:
                self.assertEqual(restored.execute('SELECT id FROM queue').fetchall(), [(42,)])
            self.assertEqual(source.stat().st_ino, inode)
            self.assertEqual(info['integrity_check'], 'ok')

    def test_disk_projection_check_runs_before_each_database_or_file_backup(self):
        class DeniedBudget:
            calls = 0

            def directory(self, path):
                pass

            def guard(self, extra=0):
                self.calls += 1
                raise RuntimeError('disk floor')

        budget = DeniedBudget()
        source = self.root / 'source'
        source.write_bytes(b'unchanged')
        for operation in [backup.database_backup, backup.copy_file]:
            target = self.root / operation.__name__
            with self.assertRaisesRegex(RuntimeError, 'disk floor'):
                operation(source, target, budget)
            self.assertFalse(target.exists())
        self.assertEqual(budget.calls, 2)
        self.assertEqual(source.read_bytes(), b'unchanged')

    def test_metadata_writes_are_guarded_and_counted(self):
        target = self.root / 'metadata.json'
        budget = backup.Budget(self.root, cap=1024**3)
        budget.write_bytes(target, b'{}\n')
        self.assertGreaterEqual(budget.used, 4096)
        denied = backup.Budget(self.root, cap=128 * 1024**2)
        with self.assertRaisesRegex(RuntimeError, 'ceiling'):
            denied.write_bytes(self.root / 'denied.json', b'{}')
        self.assertFalse((self.root / 'denied.json').exists())

    def test_subprocess_output_is_capped_hashed_and_removed(self):
        budget = backup.Budget(self.root, cap=1024**3)
        stdout, stderr = self.root / 'child.stdout', self.root / 'child.stderr'
        code = 'import os; os.write(1, b"x" * (2 * 1024 * 1024))'
        with self.assertRaisesRegex(RuntimeError, 'completeness is unknown'):
            backup.run_bounded([sys.executable, '-c', code], stdout, stderr, budget, 10)
        self.assertFalse(stdout.exists())
        self.assertFalse(stderr.exists())

    def test_sqlite_headed_artifact_is_recorded_as_offender(self):
        home, database, _ = self.reference_fixture()
        artifact = home / '.tmp/dalan/blobs/sqlite-artifact'
        artifact.parent.mkdir(parents=True)
        with closing(sqlite3.connect(artifact)) as db, db:
            db.execute('CREATE TABLE payload(value TEXT)')
        size = artifact.stat().st_size
        digest = hashlib.sha256(artifact.read_bytes()).hexdigest()
        image = self.root / 'image/.local/share/dalan'
        image.mkdir(parents=True)
        with closing(sqlite3.connect(image / 'bridge.db')) as db, db:
            db.execute('CREATE TABLE artifacts(path TEXT,size INTEGER,sha256 TEXT)')
            db.execute('CREATE TABLE artifact_journal_heads(reference TEXT,size INTEGER,sha256 TEXT)')
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(artifact), size, digest))
        output = self.root / 'evidence'
        output.mkdir()
        with self.assertRaisesRegex(RuntimeError, '1 artifact reference offender'):
            backup.capture_image_references(home, image.parents[2], [], backup.Budget(self.root), output)
        evidence = self.evidence(output)
        self.assertEqual(evidence[0]['reason'], 'sqlite_artifact')

    def reference_fixture(self):
        home = self.root / 'home'
        data = home / '.local/share/dalan'
        data.mkdir(parents=True)
        database = data / 'bridge.db'
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('CREATE TABLE artifacts(path TEXT,size INTEGER,sha256 TEXT)')
            db.execute('CREATE TABLE artifact_journal_heads(reference TEXT,size INTEGER,sha256 TEXT)')
        old = self.root / 'old'
        old.mkdir()
        return home, database, old

    def test_publish_between_inventory_and_database_image_is_captured_from_image_refs(self):
        home, database, old = self.reference_fixture()
        real_inventory = backup.inventory
        published = home / '.tmp/dalan/blobs/published-after-inventory'
        contents = b'sealed artifact published before database snapshot'

        def inventory_then_publish(*args, **kwargs):
            result = real_inventory(*args, **kwargs)
            published.parent.mkdir(parents=True)
            published.write_bytes(contents)
            with closing(sqlite3.connect(database)) as db, db:
                db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                           (str(published), len(contents), hashlib.sha256(contents).hexdigest()))
            return result

        output = self.root / 'race-qualification'
        with patch.object(backup, 'inventory', inventory_then_publish):
            backup.qualify(home, old, output, '/usr/bin/true')
        receipt = json.loads((output / 'receipt.json').read_text())
        self.assertEqual(receipt['status'], 'qualified')
        self.assertEqual(receipt['artifact_references']['verified'], 1)
        self.assertTrue(receipt['owned_copies_absent'])

    def test_all_missing_size_and_digest_offenders_are_persisted_before_cleanup(self):
        home, database, old = self.reference_fixture()
        paths = [home / '.tmp/dalan/blobs' / name for name in ['missing']]
        paths[0].parent.mkdir(parents=True)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                       (str(paths[0]), 10, hashlib.sha256(b'0123456789').hexdigest()))
        output = self.root / 'invalid-qualification'
        with self.assertRaisesRegex(RuntimeError, '1 artifact reference offender'):
            backup.qualify(home, old, output, '/usr/bin/true')
        evidence = self.evidence(output)
        self.assertEqual({e['reason'] for e in evidence}, {'missing_source'})
        self.assertEqual({e['reference_sha256'] for e in evidence},
                         {hashlib.sha256(str(p).encode()).hexdigest() for p in paths})
        self.assertFalse((output / 'backup/.local/share/dalan/bridge.db').exists())
        self.assertFalse(any(str(p) in json.dumps(evidence) for p in paths))
        self.assertTrue(json.loads((output / 'receipt.json').read_text())['owned_copies_absent'])

    def test_same_length_wrong_bytes_and_size_mismatch_never_qualify(self):
        home, database, old = self.reference_fixture()
        wrong = home / '.tmp/dalan/blobs/wrong'
        wrong.parent.mkdir(parents=True)
        wrong.write_bytes(b'wrong')
        size_wrong = home / '.tmp/dalan/blobs/size-wrong'
        size_wrong.write_bytes(b'x')
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(wrong), 5, hashlib.sha256(b'right').hexdigest()))
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(size_wrong), 2, hashlib.sha256(b'x').hexdigest()))
        output = self.root / 'wrong-bytes'
        with self.assertRaisesRegex(RuntimeError, '2 artifact reference offender'):
            backup.qualify(home, old, output, '/usr/bin/true')
        evidence = self.evidence(output)
        self.assertEqual({e['reason'] for e in evidence}, {'digest_mismatch', 'size_mismatch'})

    def test_same_snapshot_pins_survive_publish_and_gc_before_bytes_are_copied(self):
        home, database, old = self.reference_fixture()
        original = home / '.tmp/dalan/blobs/original'
        original.parent.mkdir(parents=True)
        original.write_bytes(b'original sealed bytes')
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                       (str(original), original.stat().st_size, hashlib.sha256(original.read_bytes()).hexdigest()))
        real_backup = backup.database_backup
        changed = False

        def image_then_publish_and_gc(source, target, budget, **kwargs):
            nonlocal changed
            info = real_backup(source, target, budget, **kwargs)
            if source == database and not changed:
                changed = True
                original.unlink()
                replacement = original.with_name('published-later')
                replacement.write_bytes(b'later sealed bytes')
                with closing(sqlite3.connect(database)) as db, db:
                    db.execute('DELETE FROM artifacts')
                    db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                               (str(replacement), replacement.stat().st_size,
                                hashlib.sha256(replacement.read_bytes()).hexdigest()))
            return info

        output = self.root / 'pin-qualification'
        with patch.object(backup, 'database_backup', image_then_publish_and_gc):
            backup.qualify(home, old, output, '/usr/bin/true')
        receipt = json.loads((output / 'receipt.json').read_text())
        self.assertEqual(receipt['status'], 'qualified')
        self.assertEqual(receipt['artifact_references']['verified'], 1)
        pin_receipt = json.loads((output / 'artifact-pins.json').read_text())
        self.assertTrue(pin_receipt['image_matches_reader_snapshot'])
        self.assertTrue(pin_receipt['pins_removed'])
        self.assertFalse(original.exists())

    def test_gc_after_reference_read_refuses_before_database_image_and_records_identity(self):
        home, database, old = self.reference_fixture()
        artifact = home / '.tmp/dalan/blobs/gced'
        artifact.parent.mkdir(parents=True)
        artifact.write_bytes(b'sealed')
        digest = hashlib.sha256(b'sealed').hexdigest()
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(artifact), 6, digest))
        real_link = os.link

        def gc_then_link(source, target, **kwargs):
            artifact.unlink()
            return real_link(source, target, **kwargs)

        output = self.root / 'gc-window'
        with patch.object(backup.os, 'link', gc_then_link), patch.object(
                backup, 'database_backup', side_effect=AssertionError('image must not start')):
            with self.assertRaises(RuntimeError):
                backup.qualify(home, old, output, '/usr/bin/true')
        evidence = self.evidence(output)
        self.assertEqual(len(evidence), 1)
        self.assertEqual(evidence[0]['expected']['bytes'], 6)
        self.assertEqual(evidence[0]['expected']['sha256'], digest)
        self.assertEqual(evidence[0]['reason'], 'missing_source')
        self.assertFalse((output / 'backup/.local/share/dalan/bridge.db').exists())

    def test_null_digest_and_invalid_size_are_offenders(self):
        home, database, old = self.reference_fixture()
        artifact = home / '.tmp/dalan/blobs/same-size-wrong'
        artifact.parent.mkdir(parents=True)
        artifact.write_bytes(b'wrong')
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(artifact), 5, None))
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(artifact), -1, 'x'))
        output = self.root / 'bad-digest'
        with self.assertRaises(RuntimeError):
            backup.qualify(home, old, output, '/usr/bin/true')
        self.assertEqual(len(self.evidence(output)), 2)

    def test_late_budget_failure_preserves_prior_offender_evidence(self):
        home, database, old = self.reference_fixture()
        missing = home / '.tmp/dalan/blobs/missing'
        later = home / '.tmp/dalan/blobs/later'
        later.parent.mkdir(parents=True, exist_ok=True)
        later.write_bytes(b'later')
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(missing), 1, 'a' * 64))
            db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                       (str(later), 5, hashlib.sha256(b'later').hexdigest()))

        def fail_late(budget, extra=0):
            evidence = budget.output / 'artifact-evidence.jsonl'
            if evidence.exists() and evidence.stat().st_size:
                raise RuntimeError('late budget fault')
            return original_guard(budget, extra)

        original_guard = backup.Budget.guard

        output = self.root / 'late-budget'
        with patch.object(backup.Budget, 'guard', fail_late):
            with self.assertRaisesRegex(RuntimeError, 'late budget fault'):
                backup.qualify(home, old, output, '/usr/bin/true')
        self.assertTrue((output / 'artifact-evidence.jsonl').exists())
        # The injected budget failure also blocks the receipt write, so the owned
        # backup stays in place and the single-run marker forbids a second copy.
        self.assertTrue((output / 'backup').is_dir())
        self.assertFalse(any((output / 'backup').rglob('*')))
        self.assertFalse(any((output / 'restore').rglob('*')))
        with self.assertRaisesRegex(RuntimeError, 'already exists'):
            with backup.OwnedCopies(output):
                pass
        self.assertEqual(len(self.evidence(output)), 1)

    def test_old_reader_stdout_contains_no_fixture_payload_sentinel(self):
        sentinel = 'SYNTHETIC-SECRET-SENTINEL'
        database = self.root / 'reader.db'
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('CREATE TABLE assignments(status TEXT,request_id TEXT,created_at INTEGER,payload TEXT,payload_hash TEXT)')
            db.execute('INSERT INTO assignments VALUES(?,?,?,?,?)', ('queued', 'fixture-secret', 1, sentinel, 'hash'))
        # Exercise the actual reader with a tiny synthetic OLD module fixture.
        old = self.root / 'old'
        (old / 'src').mkdir(parents=True)
        (old / 'src/store.mjs').write_text("export class Store { listPending(){return this.db.prepare(\"SELECT payload FROM assignments WHERE status='queued'\").all()} }\nexport function loadRedeliveryLimits(){return {}}\n")
        (old / 'src/pull-queue.mjs').write_text('export class PullQueue {}\n')
        (old / 'src/workers.mjs').write_text("export function loadWorkers(){return {workers:new Map([['worker-a',{}]])}}\n")
        home = self.root / 'home'
        (home / '.local/share/dalan').mkdir(parents=True)
        (home / '.config/dalan').mkdir(parents=True)
        (home / '.local/share/dalan/bridge.db').write_bytes(database.read_bytes())
        (home / '.config/dalan/workers.json').write_text('{}')
        (home / '.config/dalan/limits.json').write_text('{}')
        reader = Path(__file__).with_name('online-disaster-old-reader.mjs')
        result = __import__('subprocess').run(['node', '--jitless', '--max-old-space-size=128',
                                              str(reader), str(old), str(home), '10'],
                                              capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(sentinel, result.stdout + result.stderr)

    def test_evidence_write_volume_is_linear_at_5000_offenders(self):
        journal = backup.EvidenceJournal(self.root, backup.Budget(self.root, cap=1024**3), 'scale.jsonl')
        for index in range(5000):
            journal.append({'reference_sha256': f'{index:064x}', 'expected': {'bytes': 12, 'sha256': 'a' * 64},
                            'reason': 'missing_source'})
        journal.checkpoint('done', references=5000, offenders=5000, unverified=0)
        self.assertEqual(journal.records, 5000)
        self.assertLess(journal.bytes_written, 1_500_000)
        self.assertEqual((self.root / 'scale.jsonl').stat().st_size, journal.bytes_written)
        self.assertEqual(journal.digest, hashlib.sha256((self.root / 'scale.jsonl').read_bytes()).hexdigest())

    def test_mid_verification_failure_records_unverified_count(self):
        home = self.root / 'home'
        blob_dir = home / '.tmp/dalan/blobs'
        blob_dir.mkdir(parents=True)
        sources = [blob_dir / name for name in ['first', 'second']]
        for source in sources:
            source.write_bytes(b'sealed')
        image = self.root / 'image'
        database = image / '.local/share/dalan/bridge.db'
        database.parent.mkdir(parents=True)
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('CREATE TABLE artifacts(path TEXT,size INTEGER,sha256 TEXT)')
            db.execute('CREATE TABLE artifact_journal_heads(reference TEXT,size INTEGER,sha256 TEXT)')
            for source in sources:
                db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                           (str(source), 6, hashlib.sha256(b'sealed').hexdigest()))
        output = self.root / 'verification-abort'
        output.mkdir()
        budget = backup.Budget(self.root, cap=1024**3)
        snapshot = type('Snapshot', (), {})()
        snapshot.image_matches = True
        snapshot.failures = {}
        with backup.read_database(database) as db:
            snapshot.references = backup.reference_rows(db)
        snapshot.source_for = lambda reference: Path(reference)
        snapshot.journal = backup.EvidenceJournal(output, budget, 'artifact-evidence.jsonl')
        original_copy = backup.copy_file
        calls = 0

        def fail_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError('synthetic verification interruption')
            return original_copy(*args, **kwargs)

        with patch.object(backup, 'copy_file', fail_second):
            with self.assertRaisesRegex(RuntimeError, 'synthetic verification interruption'):
                backup.capture_image_references(home, image, [], budget, output, snapshot)
        checkpoint = json.loads((output / 'evidence-checkpoint.json').read_text())
        self.assertEqual(checkpoint['phase'], 'reference_verification_aborted')
        self.assertEqual(checkpoint['counts']['verified'], 1)
        self.assertEqual(checkpoint['counts']['unverified'], 1)

    def test_interrupted_pin_preparation_retains_unverified_count(self):
        home, database, old = self.reference_fixture()
        blobs = home / '.tmp/dalan/blobs'
        blobs.mkdir(parents=True)
        with closing(sqlite3.connect(database)) as db, db:
            for name in ['first', 'second']:
                artifact = blobs / name
                artifact.write_bytes(b'sealed')
                db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                           (str(artifact), 6, hashlib.sha256(b'sealed').hexdigest()))
        real_link = os.link
        calls = 0

        def interrupt_second(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise RuntimeError('synthetic pin interruption')
            return real_link(*args, **kwargs)

        output = self.root / 'pin-interruption'
        with patch.object(backup.os, 'link', interrupt_second):
            with self.assertRaisesRegex(RuntimeError, 'synthetic pin interruption'):
                backup.qualify(home, old, output, '/usr/bin/true')
        checkpoint = json.loads((output / 'evidence-checkpoint.json').read_text())
        self.assertEqual(checkpoint['counts']['pin_unverified'], 1)
        self.assertFalse((output / 'backup').exists())

    def test_uppercase_reference_digest_is_normalized(self):
        home, database, old = self.reference_fixture()
        artifact = home / '.tmp/dalan/blobs/uppercase'
        artifact.parent.mkdir(parents=True)
        artifact.write_bytes(b'upper')
        with closing(sqlite3.connect(database)) as db, db:
            db.execute('INSERT INTO artifacts VALUES(?,?,?)', (str(artifact), 5, hashlib.sha256(b'upper').hexdigest().upper()))
        output = self.root / 'uppercase'
        backup.qualify(home, old, output, '/usr/bin/true')
        receipt = json.loads((output / 'receipt.json').read_text())
        self.assertEqual(receipt['status'], 'qualified')


if __name__ == '__main__':
    unittest.main(verbosity=2)
