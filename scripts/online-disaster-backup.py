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
import re
import resource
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


def write_json(path, value, budget=None):
    data = (json.dumps(value, indent=2) + '\n').encode()
    if budget is not None:
        budget.write_bytes(path, data)
        return
    with path.open('wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    path.chmod(0o600)


def run_bounded(command, stdout_path, stderr_path, budget, timeout):
    limit = 1024 * 1024
    budget.guard(limit * 2)

    def set_limits():
        resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))

    try:
        with stdout_path.open('xb') as out, stderr_path.open('xb') as err:
            process = subprocess.Popen(command, stdout=out, stderr=err, start_new_session=True,
                                       preexec_fn=set_limits)
            try:
                status = process.wait(timeout=timeout)
            except BaseException:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait()
                raise
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
        stdout_bytes, stderr_bytes = stdout_path.stat().st_size, stderr_path.stat().st_size
        if stdout_bytes >= limit or stderr_bytes >= limit:
            raise RuntimeError('subprocess output reached its 1 MiB per-stream limit; completeness is unknown')
        budget.used += ((stdout_bytes + 4095) // 4096) * 4096
        budget.used += ((stderr_bytes + 4095) // 4096) * 4096
        result = {'stdout_bytes': stdout_bytes, 'stdout_sha256': sha256(stdout_path),
                  'stderr_bytes': stderr_bytes, 'stderr_sha256': sha256(stderr_path)}
        return status, result
    finally:
        for path in (stdout_path, stderr_path):
            with contextlib.suppress(FileNotFoundError):
                path.unlink()


def reference_identity(table, rowid, reference, size, digest):
    valid_digest = isinstance(digest, str) and re.fullmatch(r'[0-9a-fA-F]{64}', digest)
    valid_size = isinstance(size, int) and not isinstance(size, bool) and size >= 0
    return {'table': table, 'rowid': rowid,
            'reference_sha256': hashlib.sha256(str(reference).encode()).hexdigest(),
            'expected': {'bytes': size if valid_size else None,
                         'sha256': digest.lower() if valid_digest else None,
                         'size_valid': bool(valid_size), 'sha256_valid': bool(valid_digest)}}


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
        self.receipt = {'cross_store': 'NONATOMIC', 'root_gates_set': False,
                        'floor': 'projected own writes only; not a host-wide reservation against concurrent writers'}
        self.budget = None
        self.preserve = False

    def __enter__(self):
        if self.output.is_symlink() or self.output.resolve() != self.output:
            raise RuntimeError('output must have canonical owned parents')
        self.output.mkdir(mode=0o700, parents=True, exist_ok=True)
        st = self.output.stat()
        if st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise RuntimeError('output must be owner-private')
        if any(os.path.lexists(p) for p in (self.backup, self.restore, self.output / 'run.json')):
            raise RuntimeError('qualification already exists; no second backup')
        self.budget = Budget(self.output)
        self.budget.owner = self
        self.budget.write_bytes(self.output / 'run.json', b'{"single_qualification":true}\n')
        self.budget.directory(self.backup)
        self.budget.directory(self.restore)
        return self

    def __exit__(self, kind, error, traceback):
        self.receipt['status'] = 'failed' if error else 'cleanup_pending'
        self.receipt['error_type'] = kind.__name__ if kind else None
        self.receipt['owned_sizes'] = {p.name: allocated(p) for p in (self.backup, self.restore)}
        self.receipt['available_before_cleanup'] = shutil.disk_usage(self.output).free
        try:
            write_json(self.output / 'receipt.json', self.receipt, self.budget)
        except BaseException as receipt_error:
            self.preserve = True
            if error is None:
                raise RuntimeError('cannot persist pre-cleanup receipt; owned backup preserved') from receipt_error
        if self.preserve:
            return False
        for path in (self.backup, self.restore):
            if path.is_symlink() or path.parent != self.output or path.stat().st_uid != os.getuid():
                raise RuntimeError('refuse cleanup of an unowned copy')
            shutil.rmtree(path)
        after = shutil.disk_usage(self.output).free
        self.receipt.update(removed_allocated_bytes=sum(self.receipt['owned_sizes'].values()),
                            available_after_cleanup=after,
                            df_available_delta_bytes=after - self.receipt['available_before_cleanup'],
                            owned_copies_absent=not self.backup.exists() and not self.restore.exists())
        self.receipt['status'] = 'qualified' if error is None else 'failed'
        try:
            write_json(self.output / 'receipt.json', self.receipt, self.budget)
        except BaseException as receipt_error:
            self.preserve = True
            raise RuntimeError('cannot persist final receipt; qualification is not successful') from receipt_error
        return False


class Budget:
    """Count owned writes and check their projected disk use before each allocation."""
    def __init__(self, output, cap=CAP):
        self.output, self.cap, self.used = output, cap, 0
        self.owner = None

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

    def write_bytes(self, path, data):
        try:
            self.guard(len(data))
            with path.open('wb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            path.chmod(0o600)
            self.used += ((len(data) + 4095) // 4096) * 4096
        except BaseException:
            if self.owner is not None:
                self.owner.preserve = True
            raise


class EvidenceJournal:
    """Append bounded durable failures; phase checkpoints are constant-size writes."""
    def __init__(self, output, budget, filename):
        self.output, self.budget = output, budget
        self.path = output / filename
        self.hasher = hashlib.sha256()
        self.digest = self.hasher.hexdigest()
        self.bytes_written = 0
        self.records = 0
        self.fd = None
        self.owner = None

    def append(self, record):
        try:
            data = (json.dumps(record, separators=(',', ':')) + '\n').encode()
            self.budget.guard(len(data))
            if self.fd is None:
                existed = self.path.exists()
                self.fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
                if not existed:
                    dirfd = os.open(self.path.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
                    try:
                        os.fsync(dirfd)
                    finally:
                        os.close(dirfd)
            written = os.write(self.fd, data)
            if written != len(data):
                raise OSError('short evidence journal write')
        except BaseException:
            if self.owner is not None:
                self.owner.preserve = True
            raise
        self.budget.used += ((len(data) + 4095) // 4096) * 4096
        self.bytes_written += len(data)
        self.records += 1
        self.hasher.update(data)
        self.digest = self.hasher.hexdigest()

    def checkpoint(self, phase, **counts):
        try:
            if self.fd is not None:
                os.fsync(self.fd)
            write_json(self.output / 'evidence-checkpoint.json', {
                'phase': phase, 'counts': counts, 'journal_bytes': self.bytes_written,
                'journal_records': self.records, 'journal_sha256': self.digest}, self.budget)
        except BaseException:
            if self.owner is not None:
                self.owner.preserve = True
            raise


def mirror_refs(root):
    """Read ref text only. Never open objects, packs, worktrees or linked targets."""
    records = []
    total = 0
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
            total += f.stat().st_size
            if total > 2 * 1024**2:
                raise RuntimeError('aggregate mirror ref metadata exceeds 2 MiB')
            text = f.read_text()
            parsed = []
            for line in text.splitlines():
                fields = line.split()
                if len(fields) == 1 and re.fullmatch(r'[0-9a-fA-F]{40,64}', fields[0]):
                    parsed.append({'oid': fields[0].lower()})
                elif len(fields) == 2 and re.fullmatch(r'[0-9a-fA-F]{40,64}', fields[0]) and fields[1] not in {'^{}'}:
                    parsed.append({'name': fields[1], 'oid': fields[0].lower()})
                elif len(fields) == 2 and fields[0] == 'ref:' and re.fullmatch(r'[A-Za-z0-9_./-]{1,512}', fields[1]):
                    parsed.append({'symbolic_ref': fields[1]})
            records.extend(parsed)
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
            if len(json.dumps(exclusions, separators=(',', ':')).encode()) > 8 * 1024**2:
                raise RuntimeError('aggregate exclusion metadata exceeds 8 MiB')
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
        self.owner = None
        self.directory = output / 'artifact-pins'
        self.reader = None
        self.pins, self.failures = {}, {}
        self.pin_count = 0
        self.journal = EvidenceJournal(output, budget, 'artifact-evidence.jsonl')
        self.image_matches = False
        self.references = []
        self.verification_total = 0
        self.verified_references = 0
        self.verification_offenders = 0

    def __enter__(self):
        self.budget.directory(self.directory)
        self.context = read_database(self.home / '.local/share/dalan/bridge.db')
        self.reader = self.context.__enter__()
        try:
            self.reader.execute('BEGIN')
            self.references = reference_rows(self.reader)
            self.journal.checkpoint('prepare_pins', references=len(self.references))
            for table, rowid, reference, size, digest in self.references:
                key = os.path.normpath(str(reference))
                if key in self.pins:
                    self.pin_count += 1
                    continue
                if key in self.failures:
                    self.pin_count += 1
                    self.journal.append({**reference_identity(table, rowid, reference, size, digest),
                                         'reason': self.failures[key]['reason'],
                                         'observed': self.failures[key].get('errno')})
                    continue
                try:
                    source, _ = reference_source(self.home, reference)
                    key = str(source)
                    target = self.directory / hashlib.sha256(str(reference).encode()).hexdigest()
                    self.budget.guard(4096)
                    os.link(source, target, follow_symlinks=False)
                    self.budget.used += 4096
                    if not stat.S_ISREG(target.lstat().st_mode):
                        target.unlink()
                        raise ValueError('symlink_reference')
                    self.pins[key] = target
                    pin_status = 'linked'
                except FileNotFoundError:
                    self.failures[key] = {'reason': 'missing_source'}
                    pin_status = 'failed'
                except ValueError as error:
                    self.failures[key] = {'reason': str(error)}
                    pin_status = 'failed'
                except OSError as error:
                    self.failures[key] = {'reason': 'source_io_error', 'errno': error.errno}
                    pin_status = 'failed'
                self.pin_count += 1
                if pin_status == 'failed':
                    self.journal.append({**reference_identity(table, rowid, reference, size, digest),
                                         'reason': self.failures[key]['reason'],
                                         'observed': self.failures[key].get('errno')})
            if self.failures:
                self.journal.checkpoint('pins_failed', pinned=len(self.pins), failures=len(self.failures), unverified=0)
                raise RuntimeError(f'{len(self.failures)} artifact reference offender(s) during pin preparation')
            self.journal.checkpoint('pins_ready', pinned=len(self.pins), failures=0, unverified=0)
            return self
        except BaseException:
            self.journal.checkpoint('pin_prepare_aborted', pinned=len(self.pins), failures=len(self.failures),
                                    unverified=max(0, len(self.references) - self.pin_count))
            self.__exit__(None, None, None)
            raise

    def source_for(self, reference):
        return self.pins.get(os.path.normpath(str(reference)))

    def image_captured(self, image):
        distinct = {os.path.normpath(str(row[2])) for row in self.references}
        if self.failures or len(self.pins) < len(distinct):
            raise RuntimeError('database image forbidden until every reference is pinned')
        with read_database(image) as db:
            actual = reference_rows(db)
        if actual != self.references:
            write_json(self.output / 'artifact-cohort-mismatch.json', {
                'stage': 'database_image', 'expected_count': len(self.references), 'actual_count': len(actual),
                'expected_sha256': hashlib.sha256(json.dumps(self.references).encode()).hexdigest(),
                'actual_sha256': hashlib.sha256(json.dumps(actual).encode()).hexdigest()}, self.budget)
            raise RuntimeError('database image differs from pinned reader snapshot')
        self.image_matches = True
        self.journal.checkpoint('image_matches_snapshot', image_references=len(actual))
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
                   'reader_released': True, 'pins_removed': False,
                   'evidence_sha256': self.journal.digest, 'evidence_bytes': self.journal.bytes_written,
                   'evidence_records': self.journal.records}
        try:
            self.journal.checkpoint('pins_cleanup_ready', pinned=len(self.pins), failures=len(self.failures),
                                    pin_references=len(self.references), pin_processed=self.pin_count,
                                    pin_unverified=max(0, len(self.references) - self.pin_count),
                                    image_matches=self.image_matches,
                                    verification_total=self.verification_total,
                                    verified=self.verified_references,
                                    offenders=self.verification_offenders,
                                    unverified=max(0, self.verification_total - self.verified_references))
        except BaseException:
            if self.owner is not None:
                self.owner.preserve = True
            if self.journal.fd is not None:
                os.close(self.journal.fd)
                self.journal.fd = None
            raise
        write_json(self.output / 'artifact-pins.json', receipt, self.budget)
        if self.directory.is_symlink() or self.directory.parent != self.output or self.directory.stat().st_uid != os.getuid():
            raise RuntimeError('refuse cleanup of unowned artifact pins')
        shutil.rmtree(self.directory)
        if self.journal.fd is not None:
            os.close(self.journal.fd)
            self.journal.fd = None
        receipt['pins_removed'] = not self.directory.exists()
        write_json(self.output / 'artifact-pins.json', receipt, self.budget)
        return False


def capture_image_references(home, image, entries, budget, output, snapshot=None):
    """The captured index owns the blob set; live inventory is not authoritative."""
    if snapshot is not None:
        snapshot.verification_total = len(snapshot.references)
    database = image / '.local/share/dalan/bridge.db'
    with read_database(database) as db:
        references = reference_rows(db)
    if snapshot is not None and not snapshot.image_matches:
        raise RuntimeError('artifact snapshot has no matching database image')
    indexed = {entry['path']: entry for entry in entries if 'sha256' in entry}
    journal = snapshot.journal if snapshot is not None else EvidenceJournal(output, budget, 'artifact-evidence.jsonl')
    if snapshot is not None:
        snapshot.verification_total = len(references)
    journal.checkpoint('verify_references', references=len(references))
    offender_count = 0
    verified_count = 0
    try:
        for index, (table, rowid, reference, size, digest) in enumerate(references):
            identity = reference_identity(table, rowid, reference, size, digest)
            reason = None
            observed = None
            try:
                source, relative = reference_source(home, reference)
                if snapshot is not None:
                    source = snapshot.source_for(reference)
                    if source is None:
                        failure = snapshot.failures.get(os.path.normpath(str(reference)), {'reason': 'missing_pin'})
                        reason = failure['reason']
                        observed = failure.get('errno')
                if reason is None:
                    rel = str(relative)
                    existing = indexed.get(rel)
                    # A valid captured immutable blob needs no second read. Otherwise select
                    # directly from this image's reference, including post-inventory files.
                    if not isinstance(size, int) or isinstance(size, bool) or size < 0 or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-fA-F]{64}', digest):
                        reason = 'invalid_reference_claim'
                    elif not existing or existing['bytes'] != size or existing['sha256'] != digest.lower():
                        target = image / relative
                        if target.exists():
                            if not target.is_file() or target.is_symlink():
                                raise ValueError('unsafe_backup_target')
                            target.unlink()
                        copy_file(source, target, budget)
                        existing = {'path': rel, 'bytes': target.stat().st_size, 'sha256': sha256(target),
                                    'selected_by': 'captured_database_reference'}
                        indexed[rel] = existing
                    if reason is None:
                        observed = {'bytes': existing['bytes'], 'sha256': existing['sha256']}
                        if observed['bytes'] != size:
                            reason = 'size_mismatch'
                        elif observed['sha256'] != digest.lower():
                            reason = 'digest_mismatch'
            except FileNotFoundError:
                reason = 'missing_source'
            except ValueError as error:
                reason = str(error) if str(error) in {'outside_home', 'symlink_reference', 'excluded_reference', 'unsafe_backup_target'} else 'outside_home'
            except OSError as error:
                reason = 'source_io_error'
                observed = {'errno': error.errno}
            except RuntimeError as error:
                if str(error) != 'SQLite requires online backup, never raw copy':
                    raise
                reason = 'sqlite_artifact'
            if reason:
                journal.append({**identity, 'reason': reason, 'observed': observed})
                offender_count += 1
            verified_count = index + 1
            if snapshot is not None:
                snapshot.verified_references = verified_count
                snapshot.verification_offenders = offender_count
    except BaseException:
        journal.checkpoint('reference_verification_aborted', references=len(references),
                           verified=verified_count, offenders=offender_count,
                           unverified=len(references) - verified_count)
        raise
    journal.checkpoint('references_verified', references=len(references), verified=len(references),
                       offenders=offender_count, unverified=0)
    if offender_count:
        raise RuntimeError(f'{offender_count} artifact reference offender(s); see artifact-evidence.jsonl')
    # Replace pre-inventory entries if recopied and include newly published blobs.
    entries[:] = [e for e in entries if 'sha256' not in e] + list(indexed.values())
    return {'verified': len(references), 'offenders': 0,
            'evidence_sha256': journal.digest, 'evidence_bytes': journal.bytes_written,
            'evidence_records': journal.records}


def qualify(home, old, output, node):
    files, exclusions = inventory(home)
    # Recheck projected writes at each creation/copy boundary; concurrent writers are outside this check.
    require_space(shutil.disk_usage(output.parent).free, CAP)
    with OwnedCopies(output) as owned:
        budget = owned.budget
        snapshot_context = ArtifactSnapshot(home, output, budget)
        snapshot_context.owner = owned
        snapshot_context.journal.owner = owned
        with snapshot_context as snapshot:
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
                    entries.append({'path': relative, 'link_bytes': len(os.fsencode(text)),
                                    'link_sha256': hashlib.sha256(os.fsencode(text)).hexdigest(), 'followed': False})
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
            status, restore_output = run_bounded(command, output / 'restore.stdout', output / 'restore.stderr', budget, 120)
            if status:
                raise RuntimeError('OLD read-only restore/key check failed; see private receipt')
            reader = Path(__file__).with_name('online-disaster-old-reader.mjs')
            status, queue_output = run_bounded([node, str(reader), str(old), str(owned.restore), str(int(time.time() * 1000))],
                                               output / 'queue.stdout', output / 'queue.stderr', budget, 60)
            if status:
                raise RuntimeError('inert OLD queue reader failed')
            manifest = output / 'manifest.json.gz'
            manifest_data = json.dumps({'cross_store': 'NONATOMIC', 'entries': entries,
                                        'exclusions': exclusions}, separators=(',', ':')).encode()
            if len(manifest_data) > 512 * 1024**2:
                raise RuntimeError('aggregate manifest metadata exceeds 512 MiB')
            budget.guard(len(manifest_data))
            compressed_manifest = gzip.compress(manifest_data)
            budget.write_bytes(manifest, compressed_manifest)
            owned.receipt.update(manifest_sha256=sha256(manifest), manifest_bytes=manifest.stat().st_size,
                                 manifest_uncompressed_bytes=len(manifest_data),
                                 restore_check='passed', queue_reader='inert OLD exported reader; no server boot',
                                 databases=databases, source_home=str(home), old_code=str(old),
                                 artifact_references=artifact_references,
                                 restore_output=restore_output, queue_output=queue_output,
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
