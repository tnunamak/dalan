#!/usr/bin/env python3
"""Qualify ONLINE, NONATOMIC disaster images, then delete owned backup/restore copies.

No server, service control, network, source writes, or installation rollback authority.
Output contains only private metadata/receipts after cleanup. Never reads T3 state.
"""
import argparse
import contextlib
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import stat
import subprocess
import time

FLOOR = 50_000_000_000  # Decimal GB; projected remaining space must be strictly greater.
CAP = 8 * 1024**3
ROOTS = ('.config/dalan', '.local/share/dalan', '.local/state/dalan',
         '.tmp/dalan', '.dalan', 'resource-url', 'current', 'versions', 'releases')
LOCKS = {'.config/dalan/as-owner.sqlite', '.local/share/dalan/bridge.db.secrets/owner.sqlite'}


def require_space(free, projected):
    if projected < 0 or free - projected <= FLOOR:
        raise RuntimeError('projected remaining disk must be strictly greater than 50 GB')


def excluded_tree(path):
    if path.name in {'mirrors', 'worktrees'}:
        return True
    if not path.is_symlink() and path.is_dir() and os.path.lexists(path / '.git'):
        return True
    return (not path.is_symlink() and path.is_dir() and (path / 'objects').is_dir()
            and ((path / 'refs').is_dir() or (path / 'packed-refs').is_file()))


def sha256(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def write_json(path, value):
    with path.open('w') as stream:
        json.dump(value, stream, indent=2)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    path.chmod(0o600)


def allocated(path):
    if not path.exists():
        return 0
    total = path.lstat().st_blocks * 512
    for parent, dirs, files in os.walk(path, followlinks=False):
        for name in dirs + files:
            total += (Path(parent) / name).lstat().st_blocks * 512
    return total


class OwnedCopies:
    """One qualification, one backup, one restore; receipt precedes deletion."""
    def __init__(self, output):
        self.output = output.absolute()
        self.backup = self.output / 'backup'
        self.restore = self.output / 'restore'
        self.receipt = {'cross_store': 'NONATOMIC', 'root_gates_set': False}

    def __enter__(self):
        if self.output.is_symlink() or self.output.resolve() != self.output:
            raise RuntimeError('output must have canonical owned parents')
        self.output.mkdir(mode=0o700, parents=True, exist_ok=True)
        st = self.output.stat()
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise RuntimeError('output must be owner-private')
        if any(os.path.lexists(p) for p in (self.backup, self.restore, self.output / 'run.json')):
            raise RuntimeError('qualification already exists; no second backup')
        with (self.output / 'run.json').open('x') as marker:
            marker.write('{"single_qualification":true}\n')
        self.backup.mkdir(mode=0o700)
        self.restore.mkdir(mode=0o700)
        return self

    def __exit__(self, kind, error, traceback):
        self.receipt['status'] = 'failed' if error else 'qualified'
        self.receipt['error_type'] = kind.__name__ if kind else None
        self.receipt['owned_sizes'] = {p.name: allocated(p) for p in (self.backup, self.restore)}
        self.receipt['available_before_cleanup'] = shutil.disk_usage(self.output).free
        try:
            write_json(self.output / 'receipt.json', self.receipt)
        finally:
            for path in (self.backup, self.restore):
                if path.is_symlink() or path.parent != self.output or path.stat().st_uid != os.getuid():
                    raise RuntimeError('refuse cleanup of an unowned copy')
                shutil.rmtree(path)
            after = shutil.disk_usage(self.output).free
            self.receipt.update(removed_allocated_bytes=sum(self.receipt['owned_sizes'].values()),
                                available_after_cleanup=after,
                                df_available_delta_bytes=after - self.receipt['available_before_cleanup'],
                                owned_copies_absent=not self.backup.exists() and not self.restore.exists())
            write_json(self.output / 'receipt.json', self.receipt)
        return False


class Budget:
    """Reserve the entire remaining allocation ceiling before every backup/write."""
    def __init__(self, output, cap=CAP):
        self.output, self.cap, self.used = output, cap, 0

    def guard(self, extra=0):
        if self.used + extra + 128 * 1024**2 > self.cap:
            raise RuntimeError('8 GiB combined backup/restore allocation ceiling')
        require_space(shutil.disk_usage(self.output).free, self.cap - self.used)

    def directory(self, path):
        if path.exists():
            return
        self.directory(path.parent)
        self.guard(16384)
        path.mkdir(mode=0o700)
        self.used += 16384


def mirror_refs(root):
    """Read ref text only. Never open objects, packs, worktrees or linked targets."""
    records = []
    for parent, dirs, files in os.walk(root, followlinks=False):
        p = Path(parent)
        dirs[:] = [d for d in dirs if d not in {'objects', 'worktrees', '.t3', 't3db'}
                   and not (p / d).is_symlink()]
        for name in files:
            f = p / name
            if f.is_symlink() or not f.is_file():
                continue
            if name not in {'HEAD', 'packed-refs'} and 'refs' not in f.relative_to(root).parts:
                continue
            if f.stat().st_size > 4 * 1024**2:
                raise RuntimeError('oversized ref metadata')
            records.append({'path': str(f.relative_to(root)), 'text': f.read_text(), 'sha256': sha256(f)})
    return records


def inventory(home, roots=ROOTS):
    files, exclusions = [], []

    def visit(path):
        if path.name.lower() in {'.t3', 't3db'}:
            exclusions.append({'path': str(path.relative_to(home)), 'reason': 'T3: never traversed'})
            return
        if excluded_tree(path):
            exclusions.append({'path': str(path.relative_to(home)), 'reason': 'disposable Git mirror/worktree',
                               'refs_only': mirror_refs(path) if path.name != 'worktrees' and not os.path.lexists(path / '.git') and not path.is_symlink() else []})
            return
        st = path.lstat()
        if stat.S_ISDIR(st.st_mode):
            for child in sorted(path.iterdir()):
                visit(child)
        else:
            files.append((path, st))

    for root in roots:
        path = home / root
        if os.path.lexists(path):
            visit(path)
    return files, exclusions


@contextlib.contextmanager
def read_database(path):
    db = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=3)
    try:
        db.execute('PRAGMA query_only=ON')
        yield db
    finally:
        db.close()


def database_backup(source, target, budget, connection=None):
    budget.directory(target.parent)
    budget.guard()
    deadline = time.monotonic() + 120
    reader = read_database(source) if connection is None else contextlib.nullcontext(connection)
    with reader as src, contextlib.closing(sqlite3.connect(target)) as dst:
        page_size = src.execute('PRAGMA page_size').fetchone()[0]

        def progress(status, remaining, total):
            budget.guard(total * page_size * 2)
            if time.monotonic() > deadline:
                raise TimeoutError('online backup contention deadline')

        src.backup(dst, pages=128, progress=progress, sleep=.025)
    budget.used += target.stat().st_blocks * 512
    target.chmod(0o600)
    with read_database(target) as image:
        if image.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise RuntimeError('SQLite integrity check failed')
        return {'user_version': image.execute('PRAGMA user_version').fetchone()[0],
                'page_count': image.execute('PRAGMA page_count').fetchone()[0], 'integrity_check': 'ok'}


def copy_file(source, target, budget, allow_closed_database=False):
    budget.directory(target.parent)
    budget.guard()
    with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as src, target.open('xb') as dst:
        if src.read(16) == b'SQLite format 3\0' and not allow_closed_database:
            raise RuntimeError('SQLite requires online backup, never raw copy')
        src.seek(0)
        claimed = 0
        while block := src.read(256 * 1024):
            extent = ((dst.tell() + len(block) + 4095) // 4096) * 4096
            budget.guard(extent - claimed)
            budget.used += extent - claimed
            claimed = extent
            dst.write(block)
    target.chmod(0o600)


def reference_source(home, reference):
    source = Path(reference)
    try:
        relative = source.relative_to(home)
    except ValueError:
        raise ValueError('outside_home') from None
    if not source.is_absolute() or not relative.parts or any(p in {'.', '..'} for p in relative.parts):
        raise ValueError('outside_home')
    current = home
    for component in relative.parts:
        current = current / component
        if current.is_symlink():
            raise ValueError('symlink_reference')
        if component in {'.t3', 't3db'} or excluded_tree(current):
            raise ValueError('excluded_reference')
    return source, relative


def reference_rows(db):
    rows = [('artifacts', row[0], *row[1:]) for row in
            db.execute('SELECT rowid,path,size,sha256 FROM artifacts').fetchall()]
    rows += [('artifact_journal_heads', row[0], *row[1:]) for row in
             db.execute('SELECT rowid,reference,size,sha256 FROM artifact_journal_heads').fetchall()]
    return sorted(rows, key=lambda row: (row[0], row[1]))


class ArtifactSnapshot:
    """Pin sealed inodes and back up the same held SQLite reader snapshot."""
    def __init__(self, home, output, budget):
        self.home, self.output, self.budget = home, output, budget
        self.directory = output / 'artifact-pins'
        self.reader = None
        self.pins, self.failures = {}, {}
        self.image_matches = False
        self.references = []

    def __enter__(self):
        self.budget.directory(self.directory)
        self.context = read_database(self.home / '.local/share/dalan/bridge.db')
        self.reader = self.context.__enter__()
        try:
            self.reader.execute('BEGIN')
            self.references = reference_rows(self.reader)
            for _, _, reference, _, _ in self.references:
                if reference in self.pins or reference in self.failures:
                    continue
                try:
                    source, _ = reference_source(self.home, reference)
                    target = self.directory / hashlib.sha256(str(reference).encode()).hexdigest()
                    self.budget.guard(4096)
                    os.link(source, target, follow_symlinks=False)
                    self.budget.used += 4096
                    if not stat.S_ISREG(target.lstat().st_mode):
                        target.unlink()
                        raise ValueError('symlink_reference')
                    self.pins[reference] = target
                except FileNotFoundError:
                    self.failures[reference] = {'reason': 'missing_source'}
                except ValueError as error:
                    self.failures[reference] = {'reason': str(error)}
                except OSError as error:
                    self.failures[reference] = {'reason': 'source_io_error', 'errno': error.errno}
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def source_for(self, reference):
        return self.pins.get(str(reference))

    def image_captured(self, image):
        with read_database(image) as db:
            actual = reference_rows(db)
        if actual != self.references:
            write_json(self.output / 'artifact-cohort-mismatch.json', {
                'stage': 'database_image', 'expected_count': len(self.references), 'actual_count': len(actual),
                'expected_sha256': hashlib.sha256(json.dumps(self.references).encode()).hexdigest(),
                'actual_sha256': hashlib.sha256(json.dumps(actual).encode()).hexdigest()})
            raise RuntimeError('database image differs from pinned reader snapshot')
        self.image_matches = True
        self.release_reader()

    def release_reader(self):
        if self.reader is not None:
            self.reader.rollback()
            self.context.__exit__(None, None, None)
            self.reader = None

    def __exit__(self, kind, error, traceback):
        self.release_reader()
        receipt = {'snapshot_references': len(self.references), 'pinned': len(self.pins),
                   'pin_failures': len(self.failures), 'image_matches_reader_snapshot': self.image_matches,
                   'reader_released': True, 'pins_removed': False}
        write_json(self.output / 'artifact-pins.json', receipt)
        if self.directory.is_symlink() or self.directory.parent != self.output or self.directory.stat().st_uid != os.getuid():
            raise RuntimeError('refuse cleanup of unowned artifact pins')
        shutil.rmtree(self.directory)
        receipt['pins_removed'] = not self.directory.exists()
        write_json(self.output / 'artifact-pins.json', receipt)
        return False


def capture_image_references(home, image, entries, budget, output, snapshot=None):
    """The captured index owns the blob set; live inventory is not authoritative."""
    database = image / '.local/share/dalan/bridge.db'
    with read_database(database) as db:
        references = reference_rows(db)
    if snapshot is not None and not snapshot.image_matches:
        raise RuntimeError('artifact snapshot has no matching database image')
    indexed = {entry['path']: entry for entry in entries if 'sha256' in entry}
    offenders = []
    for table, rowid, reference, size, digest in references:
        identity = {'table': table, 'rowid': rowid,
                    'reference_sha256': hashlib.sha256(str(reference).encode()).hexdigest(),
                    'expected': {'bytes': size, 'sha256': digest}}
        reason = None
        observed = None
        try:
            source, relative = reference_source(home, reference)
            if snapshot is not None:
                source = snapshot.source_for(reference)
                if source is None:
                    failure = snapshot.failures.get(reference, {'reason': 'missing_pin'})
                    offenders.append({**identity, 'reason': failure['reason'], 'observed': failure.get('errno')})
                    continue
            rel = str(relative)
            existing = indexed.get(rel)
            # A valid captured immutable blob needs no second read. Otherwise select
            # directly from this image's reference, including post-inventory files.
            if not existing or existing['bytes'] != size or digest and existing['sha256'] != digest:
                target = image / relative
                if target.exists():
                    if not target.is_file() or target.is_symlink():
                        raise ValueError('unsafe_backup_target')
                    target.unlink()
                copy_file(source, target, budget)
                existing = {'path': rel, 'bytes': target.stat().st_size, 'sha256': sha256(target),
                            'selected_by': 'captured_database_reference'}
                indexed[rel] = existing
            observed = {'bytes': existing['bytes'], 'sha256': existing['sha256']}
            if observed['bytes'] != size:
                reason = 'size_mismatch'
            elif digest and observed['sha256'] != digest:
                reason = 'digest_mismatch'
        except FileNotFoundError:
            reason = 'missing_source'
        except ValueError as error:
            reason = str(error) if str(error) in {'outside_home', 'symlink_reference', 'excluded_reference', 'unsafe_backup_target'} else 'outside_home'
        except OSError as error:
            reason = 'source_io_error'
            observed = {'errno': error.errno}
        if reason:
            offenders.append({**identity, 'reason': reason, 'observed': observed})
    evidence = {'stage': 'backup', 'count': len(offenders), 'references': len(references),
                'offenders': offenders}
    # Always retain every failure before OwnedCopies removes its private images.
    write_json(output / 'artifact-offenders.json', evidence)
    if offenders:
        raise RuntimeError(f'{len(offenders)} artifact reference offender(s); see artifact-offenders.json')
    # Replace pre-inventory entries if recopied and include newly published blobs.
    entries[:] = [e for e in entries if 'sha256' not in e] + list(indexed.values())
    return {'verified': len(references), 'offenders': 0,
            'evidence_sha256': sha256(output / 'artifact-offenders.json')}


def qualify(home, old, output, node):
    files, exclusions = inventory(home)
    # A hard reservation, not an estimated rate or assumed free budget.
    require_space(shutil.disk_usage(output.parent).free, CAP)
    with OwnedCopies(output) as owned:
        budget = Budget(output)
        with ArtifactSnapshot(home, output, budget) as snapshot:
            entries, databases = [], []
            for source, st in files:
                relative = str(source.relative_to(home))
                if relative in LOCKS or source.name.endswith(('-wal', '-shm', '-journal')) or stat.S_ISSOCK(st.st_mode):
                    continue
                target = owned.backup / relative
                copy_source = snapshot.source_for(source) or source
                if str(source) in snapshot.failures:
                    continue
                budget.directory(target.parent)
                if stat.S_ISLNK(st.st_mode):
                    budget.guard(4096)
                    text = os.readlink(source)
                    target.symlink_to(text)
                    budget.used += 4096
                    entries.append({'path': relative, 'link_text': text, 'followed': False})
                    continue
                if not stat.S_ISREG(st.st_mode):
                    raise RuntimeError('unsupported source type')
                began = time.time_ns()
                with os.fdopen(os.open(copy_source, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as src:
                    database = src.read(16) == b'SQLite format 3\0'
                is_bridge = relative == '.local/share/dalan/bridge.db'
                info = database_backup(source, target, budget, connection=snapshot.reader if is_bridge else None) if database else None
                if is_bridge:
                    snapshot.image_captured(target)
                if not database:
                    copy_file(copy_source, target, budget)
                item = {'path': relative, 'bytes': target.stat().st_size, 'sha256': sha256(target),
                        'started_unix_ns': began, 'completed_unix_ns': time.time_ns(), 'sqlite': info}
                entries.append(item)
                if database:
                    databases.append(relative)
            # Restore only databases/config/keys; artifacts remain validated by their image references.
            for item in entries:
                relative = item['path']
                if 'sha256' not in item:
                    continue
                if relative not in databases and not relative.startswith('.config/dalan/') and relative != '.local/share/dalan/bridge.db.secrets/storage.key':
                    continue
                copy_file(owned.backup / relative, owned.restore / relative, budget, allow_closed_database=True)
            for relative in databases:
                with read_database(owned.restore / relative) as db:
                    if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
                        raise RuntimeError('restore integrity check failed')
            artifact_references = capture_image_references(home, owned.backup, entries, budget, output, snapshot)
            checkpoint_path = owned.backup / '.config/dalan/workers-audit-checkpoint.sqlite'
            if checkpoint_path.exists():
                with read_database(checkpoint_path) as checkpoint:
                    row = checkpoint.execute('SELECT size,sha256,last_event_id FROM checkpoint WHERE id=1').fetchone()
                if row:
                    log = (owned.backup / '.config/dalan/workers-audit.jsonl').read_bytes()
                    for line in log.splitlines():
                        if line:
                            json.loads(line)
                    prefix = [json.loads(line) for line in log[:row[0]].splitlines() if line]
                    if len(log) < row[0] or hashlib.sha256(log[:row[0]]).hexdigest() != row[1] or (prefix[-1].get('event_id') if prefix else None) != row[2]:
                        raise RuntimeError('audit log/checkpoint mismatch')
            command = [node, str(old / 'src/restore-check.mjs'), str(owned.restore / '.local/share/dalan'), str(owned.restore / '.config/dalan')]
            with (output / 'restore.stdout').open('wb') as out, (output / 'restore.stderr').open('wb') as err:
                checked = subprocess.run(command, stdout=out, stderr=err, timeout=120)
            if checked.returncode:
                raise RuntimeError('OLD read-only restore/key check failed; see private receipt')
            reader = Path(__file__).with_name('online-disaster-old-reader.mjs')
            with (output / 'queue.stdout').open('wb') as out, (output / 'queue.stderr').open('wb') as err:
                checked = subprocess.run([node, str(reader), str(old), str(owned.restore), str(int(time.time() * 1000))], stdout=out, stderr=err, timeout=60)
            if checked.returncode:
                raise RuntimeError('inert OLD queue reader failed')
            manifest = output / 'manifest.json.gz'
            with gzip.open(manifest, 'wt') as stream:
                json.dump({'cross_store': 'NONATOMIC', 'entries': entries, 'exclusions': exclusions}, stream)
            owned.receipt.update(manifest_sha256=sha256(manifest), manifest_bytes=manifest.stat().st_size,
                                 restore_check='passed', queue_reader='inert OLD exported reader; no server boot',
                                 databases=databases, source_home=str(home), old_code=str(old),
                                 artifact_references=artifact_references,
                                 mirrors='refs only; object packs and worktrees excluded; no fetch')


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--home', type=Path, required=True)
    parser.add_argument('--old', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--node', default=shutil.which('node'))
    args = parser.parse_args()
    if not args.home.is_absolute() or args.home.resolve() != args.home or not args.node:
        parser.error('canonical source HOME and Node are required')
    def deadline(signum, frame):
        raise TimeoutError('20 minute qualification deadline')
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(1200)
    qualify(args.home, args.old, args.output, args.node)
