#!/usr/bin/env python3
import importlib.util
from contextlib import closing
import hashlib
from unittest.mock import patch
import json
import os
from pathlib import Path
import sqlite3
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
        self.assertEqual(refs[0]['text'], 'a' * 40 + '\n')
        self.assertFalse(any('objects/pack' in x['path'] for x in refs))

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

    def test_disk_reservation_runs_before_each_database_or_file_backup(self):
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
        paths = [home / '.tmp/dalan/blobs' / name for name in ['missing', 'wrong-size', 'wrong-digest']]
        paths[0].parent.mkdir(parents=True)
        paths[1].write_bytes(b'x')
        paths[2].write_bytes(b'not-sealed')
        with closing(sqlite3.connect(database)) as db, db:
            for artifact in paths:
                db.execute('INSERT INTO artifacts VALUES(?,?,?)',
                           (str(artifact), 10, hashlib.sha256(b'0123456789').hexdigest()))
        output = self.root / 'invalid-qualification'
        with self.assertRaisesRegex(RuntimeError, '3 artifact reference offender'):
            backup.qualify(home, old, output, '/usr/bin/true')
        evidence = json.loads((output / 'artifact-offenders.json').read_text())
        self.assertEqual(evidence['stage'], 'backup')
        self.assertEqual(evidence['count'], 3)
        self.assertEqual({e['reason'] for e in evidence['offenders']}, {'missing_source', 'size_mismatch', 'digest_mismatch'})
        self.assertEqual({e['reference_sha256'] for e in evidence['offenders']},
                         {hashlib.sha256(str(p).encode()).hexdigest() for p in paths})
        self.assertFalse(any(str(p) in json.dumps(evidence) for p in paths))
        self.assertTrue(json.loads((output / 'receipt.json').read_text())['owned_copies_absent'])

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


if __name__ == '__main__':
    unittest.main(verbosity=2)
