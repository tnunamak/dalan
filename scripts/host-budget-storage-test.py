import base64
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

SUPERVISOR = Path(__file__).resolve().parent.parent / 'src/host-budget-storage.py'
CONFIG = {
    'node': '/fixture/runtime/bin/node', 'npmMount': None, 'dir': '/fixture/tree',
    'dependencies': None, 'maskPaths': ['ignored'], 'sourceExemptions': [],
    'budgets': {'disk_write_bytes': 1024, 'cpu_ms': 1000, 'output_bytes': 1024},
    'phases': [{'name': 'check', 'argv': ['fixture-check']}],
}


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    # The supervisor believes that it is process 1 of its own process space and
    # kills all others there. Here that would be the user's real processes.
    with patch('os.kill', side_effect=AssertionError('the test must not signal a real process')) as kill, \
         patch.object(sys, 'argv', [str(SUPERVISOR), *argv]), redirect_stdout(out), redirect_stderr(err):
        try:
            runpy.run_path(str(SUPERVISOR), run_name='__main__')
        except SystemExit as exit:
            code = exit.code
    kill.assert_not_called()  # the supervisor turns the error above into a result
    return code, [json.loads(line) for line in out.getvalue().splitlines()], err.getvalue()


def guest(*, archive_error=None, fail_final_read=False, exit_code=0, workspace_yaml=None):
    config = dict(CONFIG)
    contents = {'/cgroup/cpu.stat': 'usage_usec 1000', '/cgroup/memory.peak': '1',
                '/cgroup/memory.events': '', '/cgroup/pids.peak': '1', '/cgroup/pids.events': ''}
    if workspace_yaml is not None:
        contents.update({'/workspace/pnpm-lock.yaml': b'lock', '/workspace/package.json': b'{}',
                         '/workspace/pnpm-workspace.yaml': workspace_yaml})
        config['dependencies'] = {
            'kind': 'pnpm', 'lock_sha256': hashlib.sha256(b'lock').hexdigest(),
            'manifest_sha256': hashlib.sha256(b'{}').hexdigest(),
            'workspace_yaml_sha256': hashlib.sha256(workspace_yaml.getvalue()).hexdigest(),
        }
    contents['/config.json'] = json.dumps(config)

    def fake_open(name, mode='r', **_):
        if 'w' in mode:
            return io.StringIO()
        value = contents[name]
        if isinstance(value, io.BufferedReader):
            return value
        return io.BytesIO(value) if 'b' in mode else io.StringIO(value)

    reads = 0

    def statvfs(_):
        nonlocal reads
        reads += 1
        if fail_final_read and reads == 4:
            raise OSError('synthetic accounting failure')
        return SimpleNamespace(f_blocks=1, f_bfree=1, f_frsize=1024)

    archive = MagicMock()
    archive.__enter__.return_value.extractall.side_effect = archive_error
    child = SimpleNamespace(stdout=io.BytesIO(b'fixture assertion'), stderr=io.BytesIO(), poll=lambda: exit_code)
    seccomp_spec = MagicMock()
    seccomp = MagicMock()
    with ExitStack() as stack:
        replacements = {
            'builtins.open': fake_open, 'os.getpid': lambda: 1, 'os.statvfs': statvfs,
            'os.path.lexists': lambda name: name in contents, 'os.listdir': lambda _: [],
            'os.fdopen': lambda *_: io.BytesIO(), 'os.chmod': lambda *_: None,
            'os.waitpid': MagicMock(side_effect=ChildProcessError), 'ctypes.CDLL': lambda *_a, **_kw: SimpleNamespace(prctl=lambda *_: 0),
            'tarfile.open': lambda **_: archive, 'subprocess.Popen': lambda *_a, **_kw: child,
            'selectors.DefaultSelector': MagicMock(), 'importlib.util.spec_from_file_location': lambda *_: seccomp_spec,
            'importlib.util.module_from_spec': lambda *_: seccomp,
        }
        for target, replacement in replacements.items():
            stack.enter_context(patch(target, replacement))
        code, events, _ = run(['--inside', '42'])
    return code, next(event['result'] for event in events if event['event'] == 'result')


class StorageSupervisorTest(unittest.TestCase):
    def test_failed_child_start_releases_all_parent_descriptors(self):
        descriptors = []
        pipe, memfd = os.pipe, os.memfd_create

        def record_pipe():
            result = pipe()
            descriptors.extend(result)
            return result

        def record_memfd(*args):
            result = memfd(*args)
            descriptors.append(result)
            return result

        with patch('os.pipe', record_pipe), patch('os.memfd_create', record_memfd), \
             patch('subprocess.Popen', side_effect=FileNotFoundError('fixture executable')):
            with self.assertRaises(FileNotFoundError):
                run([json.dumps(CONFIG), '/fixture/cgroup'])
        leaked = []
        for descriptor in descriptors:
            try:
                os.fstat(descriptor)
            except OSError as error:
                self.assertEqual(error.errno, errno.EBADF)
            else:
                leaked.append(descriptor)
                os.close(descriptor)
        self.assertEqual(leaked, [])

    def test_supervisor_uses_only_the_explicit_npm_mount(self):
        mount = '/fixture/resolved-packages/npm'
        for source in (mount, None):
            config = dict(CONFIG, npmMount=source)
            calls = []
            write = os.write

            def record_write(fd, data):
                try:
                    calls.append(json.loads(data))
                except (TypeError, ValueError):
                    pass
                return write(fd, data)

            with patch('os.write', record_write), patch('subprocess.Popen', side_effect=FileNotFoundError('fixture only')) as popen:
                with self.assertRaises(FileNotFoundError):
                    run([json.dumps(config), '/fixture/cgroup'])
            command = popen.call_args.args[0]
            if source is None:
                self.assertNotIn('/runtime/npm', command)
            else:
                i = command.index('/runtime/npm')
                self.assertEqual(command[i - 2:i], ['--ro-bind', source])
            self.assertEqual(len(calls), 1)
            self.assertNotIn('npmMount', calls[0])

    def test_archive_error_does_not_copy_guest_paths_into_receipt(self):
        _, result = guest(archive_error=ValueError('invalid file fixture-private-path'))
        self.assertEqual(result['error'], 'host preparation failed: source extraction')

    def test_final_accounting_failure_preserves_the_completed_phase(self):
        _, result = guest(fail_final_read=True, exit_code=7)
        self.assertEqual(result['exit'], {'code': 7})
        self.assertEqual(result['phases'][0]['name'], 'check')
        self.assertIsNone(result['usage'])
        self.assertEqual(result['error'], 'host preparation failed: final accounting')

    def test_source_read_failure_cannot_report_success(self):
        archive = MagicMock()
        archive.__enter__.return_value.add.side_effect = OSError(errno.EIO, 'fixture source read failure')
        child = SimpleNamespace(wait=lambda: 0)

        def sync_producer(*, target, daemon):
            return SimpleNamespace(start=target, join=lambda: None)

        with patch('subprocess.Popen', return_value=child), patch('threading.Thread', sync_producer), \
             patch('tarfile.open', return_value=archive):
            code, events, _ = run([json.dumps(CONFIG), '/fixture/cgroup'])
        self.assertEqual(code, 125)
        self.assertEqual(events[-1]['result']['error'], 'host preparation failed: source archive creation')

    def test_workspace_manifest_hash_uses_bounded_reads(self):
        class Stream(io.BufferedReader):
            def getvalue(self):
                return self.raw.getvalue()

            def read(self, size=-1):
                if size < 0:
                    raise AssertionError('unbounded read')
                return super().read(size)

        _, result = guest(workspace_yaml=Stream(io.BytesIO(b'packages: []')))
        self.assertIsNone(result['error'])

    def test_failed_assertion_does_not_get_a_watcher_hint(self):
        _, result = guest(exit_code=1)
        self.assertEqual(base64.b64decode(result['phases'][0]['output']), b'fixture assertion')

    def test_large_mask_manifest_travels_by_args_descriptor_not_argv(self):
        # A large withheld manifest must not inflate the bwrap argv (nor the
        # setup launcher argv carrying it): every mask bind is complete in the
        # --args descriptor instead, and no mask name appears in argv.
        names = [f'withheld/dir-{index}/secret-{index}.txt' for index in range(5000)]
        config = {**CONFIG, 'maskPaths': names}
        captured = {}

        def capture(command, pass_fds=(), **_):
            captured['command'] = list(command)
            captured['pass_fds'] = list(pass_fds)
            if '--args' in command:
                fd = int(command[command.index('--args') + 1])
                captured['args_fd'] = fd
                captured['payload'] = os.pread(fd, 1 << 24, 0)
            raise FileNotFoundError('fixture executable')

        with patch('subprocess.Popen', capture):
            with self.assertRaises(FileNotFoundError):
                run([json.dumps(config), '/fixture/cgroup'])
        command = captured['command']
        self.assertFalse(any(name in part for name in names[:50] for part in command))
        self.assertLess(len(command), 200)
        self.assertIn(captured['args_fd'], captured['pass_fds'])
        parts = captured['payload'].decode().split('\0')
        self.assertEqual(parts[-1], '')
        triples = [parts[i:i + 3] for i in range(0, len(parts) - 1, 3)]
        self.assertEqual([triple[2] for triple in triples],
                         ['/budget/workspace/' + name for name in names])
        # One shared empty host file backs every mask (bwrap releases a shared --ro-bind-data descriptor after one use).
        self.assertTrue(all(triple[0] == '--ro-bind' for triple in triples))
        self.assertEqual(len({triple[1] for triple in triples}), 1)
        empty = triples[0][1]
        self.assertTrue(os.path.isfile(empty) and os.path.getsize(empty) == 0)


if __name__ == '__main__':
    unittest.main()
