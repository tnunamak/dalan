#!/usr/bin/env python3
"""Trusted source producer and namespace-init supervisor for one resource envelope."""
import atexit
import ctypes
import hashlib
import base64
import json
import os
import selectors
import shutil
import socket
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time

# Setup fetches packages, so it needs the internet, but the code it runs (build hooks of the base commit's dependencies)
# must not reach the owner's own services. pasta (the passt package, Podman's rootless network) gives the sandbox its
# own network namespace whose traffic leaves through ordinary host sockets: the host's loopback is not mapped (--no-map-gw),
# the namespace address and gateway are outside every private range, and the private, link-local, carrier-grade NAT
# (tailnet) and unique-local ranges are blackhole routes. So setup reaches public registries and nothing on the host,
# the LAN, the tailnet or a cloud metadata address.
SETUP_DNS = '169.254.1.53'
SETUP_BLOCKED_V4 = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16', '0.0.0.0/8', '198.18.0.0/15')
SETUP_BLOCKED_V6 = ('fc00::/7', 'fe80::/10')
# Runs inside pasta's namespace, where it holds the network capability: it adds the routes, takes the sandbox's
# descriptors from the bridge (pasta closes inherited ones) and becomes bwrap.
SETUP_LAUNCHER = r"""
import fcntl, json, os, socket, subprocess, sys
path, ip, dns, blocked = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4].split()
def run(*args):
    subprocess.run([ip, *args], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
try:
    dev = subprocess.run([ip, '-4', 'route', 'show', 'default'], check=True, capture_output=True, text=True).stdout.split()[4]
    run('route', 'add', '198.18.0.1/32', 'dev', dev)
    run('route', 'add', dns + '/32', 'via', '198.18.0.1', 'dev', dev)
    for net in blocked:
        run('-6' if ':' in net else '-4', 'route', 'add', 'blackhole', net)
    subprocess.run([ip, 'route', 'del', '198.18.0.0/30', 'dev', dev], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
except (subprocess.CalledProcessError, IndexError) as error:
    print('setup_network_unavailable: could not configure the setup network: ' + str(getattr(error, 'stderr', '') or error).strip(), file=sys.stderr, flush=True)
    sys.exit(125)
connection = socket.socket(socket.AF_UNIX)
connection.connect(path)
message, fds, _, _ = socket.recv_fds(connection, 65536, 64)
connection.close()
# Lift the received descriptors above every target number first, so that no dup2 overwrites one not yet moved.
held = [fcntl.fcntl(fd, fcntl.F_DUPFD, 1000) for fd in fds]
for fd in fds:
    os.close(fd)
for target, fd in zip(json.loads(message), held):
    os.dup2(fd, target)
for fd in held:
    os.close(fd)
os.execv(sys.argv[6], sys.argv[6:])
"""

def find_tool(name):
    for directory in ('/usr/bin', '/usr/sbin', '/bin', '/sbin'):
        if os.access(os.path.join(directory, name), os.X_OK):
            return os.path.join(directory, name)
    return None

def start_setup_sandbox(command, fds):
    pasta, ip = find_tool('pasta'), find_tool('ip')
    if not pasta or not ip:
        print('setup_network_unavailable: a setup run needs pasta (the passt package) and ip (iproute2), so that it can fetch packages '
              'without reaching this machine\'s own services; install them, for example `sudo apt install passt iproute2`', file=sys.stderr, flush=True)
        sys.exit(126)
    directory = tempfile.mkdtemp(prefix='dalan-setup-')
    path = os.path.join(directory, 'fds')
    listener = socket.socket(socket.AF_UNIX)
    try:
        listener.bind(path)
        listener.listen(1)
        listener.settimeout(30)
        # pasta's AppArmor profile (Ubuntu) allows starting programs under /usr/bin, so the launcher is the system python3.
        child = subprocess.Popen([pasta, '--config-net', '--no-map-gw', '--quiet', '-T', 'none', '-U', 'none', '--dns-forward', SETUP_DNS,
                                  '-a', '198.18.0.2', '-n', '30', '-g', '198.18.0.1', '--',
                                  '/usr/bin/python3', '-I', '-c', SETUP_LAUNCHER, path, ip, SETUP_DNS,
                                  ' '.join(SETUP_BLOCKED_V4 + SETUP_BLOCKED_V6), '--', *command], stdin=subprocess.DEVNULL)
        try:
            connection, _ = listener.accept()
        except OSError:
            child.kill()
            child.wait()
            print('setup_network_unavailable: the setup network did not start', file=sys.stderr, flush=True)
            sys.exit(125)
        with connection:
            socket.send_fds(connection, [json.dumps([0, *fds]).encode()], [sys.stdin.fileno(), *fds])
        return child
    finally:
        listener.close()
        shutil.rmtree(directory, ignore_errors=True)



def send(value):
    print(json.dumps(value, separators=(',', ':')), flush=True)


if sys.argv[1] != '--inside':
    if sys.version_info < (3, 12):
        raise RuntimeError('Python 3.12+ with safe tar extraction required')
    config = json.loads(sys.argv[1])
    manifest = config.get('maskManifest')
    if manifest is not None:
        with os.fdopen(3, 'rb') as stream:
            mask_paths = json.loads(stream.read())
        if (not isinstance(mask_paths, list) or not all(isinstance(name, str) for name in mask_paths)
                or len(mask_paths) != manifest['count']
                or hashlib.sha256('\n'.join(mask_paths).encode()).hexdigest() != manifest['sha256']):
            raise RuntimeError('mask manifest digest mismatch')
        config['maskPaths'] = mask_paths
    node = config['node']
    npm = config['npmMount']
    read_fd, write_fd = os.pipe()
    config_fd=os.memfd_create('dot-host-config')
    guest_config = dict(config)
    # The guest never needs the withheld names; keep them out of /config.json.
    guest_config['maskPaths'] = []
    guest_config.pop('maskManifest', None)
    if config['dependencies']:
        guest_config['dependencies'] = {key: value for key, value in config['dependencies'].items() if key not in ('treePath', 'workspaceTrees')}
    if config.get('goModules'):
        guest_config['goModules'] = {key: value for key, value in config['goModules'].items() if key != 'treePath'}
    # The guest learns only that this is a setup run, never the owner's host paths.
    for key in ('dir', 'node', 'receipts', 'sourceExemptions', 'preparedEnv', 'toolchain', 'companion', 'npmMount', 'changedFilesFile'):
        guest_config.pop(key, None)
    if config.get('setupCache'):
        guest_config['setupCache'] = True
    os.write(config_fd,json.dumps(guest_config).encode())
    os.lseek(config_fd,0,0)
    extra_fds=[config_fd]
    # No source tree is bound into the guest: masked originals cannot be reached
    # via an alternate /input path. Archive data is streamed, never buffered whole.
    binds = [part for name in ['/usr', '/lib', '/lib64', '/etc/alternatives'] if os.path.exists(name) for part in ['--ro-bind', name, name]]
    # A setup run (prepared-env.mjs) is the one envelope with the network: it fetches dependencies for the base commit,
    # in pasta's namespace (start_setup_sandbox), which reaches public addresses only.
    setup_cache = config.get('setupCache')
    network = [] if setup_cache else ['--unshare-net']
    command = ['/usr/bin/bwrap', '--unshare-user', '--unshare-pid', *network, '--unshare-ipc', '--unshare-uts', '--unshare-cgroup',
               '--disable-userns', '--as-pid-1', '--die-with-parent', '--new-session', *binds,
               '--symlink', 'usr/bin', '/bin', '--ro-bind', node, '/runtime/node',
               '--ro-bind', os.path.abspath(__file__), '/supervisor.py', '--ro-bind-data', str(config_fd), '/config.json',
               '--ro-bind', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'host-budget-seccomp.py'), '/host-budget-seccomp.py',
               '--ro-bind', sys.argv[2], '/cgroup', '--size', str(config['budgets']['disk_write_bytes']), '--tmpfs', '/budget',
               '--dir', '/budget/workspace', '--dir', '/budget/tmp', '--dir', '/budget/home/.tmp', '--dir', '/budget/cache', '--dir', '/budget/bin',
               '--symlink', '/budget/workspace', '/workspace', '--symlink', '/budget/tmp', '/tmp', '--symlink', '/budget/cache', '/cache',
               '--dir', '/home', '--symlink', '/budget/home', '/home/worker']
    if config.get('executionInputSha256'):
        digest_helper = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'host-budget-content-digest.py')
        command += ['--ro-bind', digest_helper, '/host-budget-content-digest.py']
    if npm is not None:
        command += ['--ro-bind', npm, '/runtime/npm']
    # Tools cache and bundle under node_modules (vite's config bundle goes to .vite-temp and aborts the run without it). Where a prepared tree
    # carries one of these empty mount points, a small tmpfs goes over it: the tree stays read-only, the writes vanish with the sandbox, and
    # each tmpfs is capped (its pages count against the cgroup memory budget). Names match SCRATCH_DIRS in prepared-node-modules.mjs.
    def scratch(tree_path, dest):
        mounts = []
        for name in ('.cache', '.vite', '.vite-temp', '.vitest', '.vitest-cache'):
            source = os.path.join(tree_path, name)
            if os.path.isdir(source) and not os.path.islink(source):
                mounts += ['--size', str(16 * 1024 * 1024), '--tmpfs', dest + '/' + name]
        return mounts
    if config['dependencies']:
        command += ['--ro-bind', config['dependencies']['treePath'], '/budget/workspace/node_modules', *scratch(config['dependencies']['treePath'], '/budget/workspace/node_modules')]
        # A workspace's own node_modules (versions that conflict with the root's) sits beside its source, read-only like the root tree.
        for tree in config['dependencies'].get('workspaceTrees', []):
            dest = '/budget/workspace/' + tree['path'] + '/node_modules'
            command += ['--ro-bind', tree['treePath'], dest, *scratch(tree['treePath'], dest)]
    # Setup writes /cache to the owner's staging directory, which becomes the prepared environment.
    # A check sees that frozen environment at /cache through an overlay: writes land in a private tmpfs and vanish with the sandbox.
    if setup_cache:
        command += ['--bind', setup_cache, '/budget/cache']
    elif config.get('preparedEnv'):
        command += ['--overlay-src', config['preparedEnv']['treePath'], '--tmp-overlay', '/budget/cache']
    # The owner-approved companion declaration: exactly the verified bytes, one read-only file, at a fixed path the check finds in DALAN_COMPANION_PATH.
    if config.get('companion'):
        command += ['--ro-bind', config['companion']['hostPath'], config['companion']['sandboxPath']]
    # The paths the change touches, as one read-only JSON list outside the checkout, so a check can pick its tests.
    if config.get('changedFilesFile'):
        command += ['--ro-bind', config['changedFilesFile'], '/changed-files.json']
    # Toolchains outside /usr (a uv binary, a rustup toolchain, a mise install), read-only.
    toolchain = config.get('toolchain') or {'binds': [], 'pathDirs': []}
    for bind in toolchain['binds']:
        command += ['--ro-bind', bind['host'], bind['dest']]
    # The prepared Go module cache (modules plus the toolchain go.mod asks for) is the sandbox's GOMODCACHE, read-only.
    if config.get('goModules'):
        command += ['--ro-bind', config['goModules']['treePath'], '/budget/cache/go/pkg/mod']
    # Empty sensitive files and host-approved source overlays stay read-only.
    # One shared empty host file backs every mask bind: no per-file descriptor, and one source path however many names are withheld.
    # (A single shared memfd for --ro-bind-data is not usable: bwrap releases the descriptor after a use, so a second mask can fail
    # with "Bad file descriptor".) The bind list itself goes through bwrap's --args descriptor (NUL-separated), never argv: a large
    # withheld manifest would otherwise exceed the exec argv capacity of bwrap -- and, on setup runs, of the pasta launcher carrying
    # it -- while every mask must still be applied. The descriptor is in extra_fds, so both launch paths (pass_fds, and send_fds
    # through the setup launcher, which restores the same numbers) deliver it at the number named in argv.
    if config['maskPaths']:
        mask_dir = tempfile.mkdtemp(prefix='dalan-mask-')
        atexit.register(shutil.rmtree, mask_dir, True)
        empty = os.path.join(mask_dir, 'empty')
        open(empty, 'wb').close()
        os.chmod(empty, 0o444)
        mask_args=os.memfd_create('dot-host-mask-args')
        extra_fds.append(mask_args)
        payload=b'\0'.join(part.encode() for name in config['maskPaths']
                              for part in ('--ro-bind', empty, '/budget/workspace/' + name)) + b'\0'
        view=memoryview(payload)
        while view:
            view=view[os.write(mask_args, view):]
        os.lseek(mask_args,0,0)
        command += ['--args', str(mask_args)]
    # The namespace has only `lo`, but the NAME localhost needs files too. Bridge-generated, host-data-free and read-only:
    # public names still fail at once because there is no resolver and no route.
    # Setup also needs DNS and the system CA certificates; nothing else of /etc.
    if setup_cache:
        # Only the CA bundles and TLS settings, never private keys (/etc/ssl/private, /etc/pki/tls/private).
        for name in ('/etc/ssl/certs', '/etc/ssl/openssl.cnf', '/usr/share/ca-certificates', '/etc/ca-certificates',
                     '/etc/pki/tls/certs', '/etc/pki/tls/openssl.cnf', '/etc/pki/ca-trust/extracted', '/etc/crypto-policies'):
            if os.path.exists(name):
                command += ['--ro-bind', name, name]
    hosts_lookup = b'hosts: files dns\n' if setup_cache else b'hosts: files\n'
    # Programs also ask who they are (Node's os.userInfo, Python's getpass, git) and fail without an answer.
    # The one entry is made up here: it names neither the owner's account nor any other user of this computer.
    account = 'worker:x:%d:%d::/home/worker:/bin/sh\n' % (os.getuid(), os.getgid())
    name_files = [('/etc/hosts', b'127.0.0.1 localhost\n::1 localhost\n'),
                  ('/etc/nsswitch.conf', hosts_lookup),
                  ('/etc/passwd', account.encode()), ('/etc/group', ('worker:x:%d:\n' % os.getgid()).encode())]
    if setup_cache:
        # The only resolver is pasta's DNS forwarder (start_setup_sandbox), never the host's own resolver address.
        name_files.append(('/etc/resolv.conf', ('nameserver ' + SETUP_DNS + '\n').encode()))
    for target, body in name_files:
        name_fd=os.memfd_create('dot-host-name')
        os.write(name_fd,body)
        os.lseek(name_fd,0,0)
        extra_fds.append(name_fd)
        command += ['--ro-bind-data', str(name_fd), target]
    for entry in config['sourceExemptions']:
        command += ['--ro-bind', entry['hostPath'], '/budget/workspace/' + entry['path']]
    # No devpts allocator: checks are non-interactive and must not consume the
    # host's global PTY pool. Shared-memory files use the same bounded tmpfs.
    command += ['--dir', '/dev']
    for device in ['null', 'zero', 'full', 'random', 'urandom']:
        command += ['--dev-bind', '/dev/' + device, '/dev/' + device]
    command += ['--symlink', '/proc/self/fd', '/dev/fd', '--symlink', '/proc/self/fd/0', '/dev/stdin',
                '--symlink', '/proc/self/fd/1', '/dev/stdout', '--symlink', '/proc/self/fd/2', '/dev/stderr',
                '--symlink', '/budget/tmp', '/dev/shm',
                '--proc', '/proc', '--remount-ro', '/proc', '--remount-ro', '/', '--clearenv',
                '--setenv', 'PATH', ':'.join(['/budget/bin', '/runtime', *toolchain['pathDirs'], '/usr/bin', '/bin']), '--setenv', 'HOME', '/home/worker', '--setenv', 'TMPDIR', '/tmp',
                *(['--setenv', 'DALAN_COMPANION_PATH', config['companion']['sandboxPath']] if config.get('companion') else []),
                *(['--setenv', 'DALAN_CHANGED_FILES', '/changed-files.json'] if config.get('changedFilesFile') else []),
                '--setenv', 'XDG_CACHE_HOME', '/cache/xdg', '--setenv', 'npm_config_cache', '/cache/npm', '--setenv', 'UV_CACHE_DIR', '/cache/uv',
                '--setenv', 'CARGO_HOME', '/cache/cargo', '--setenv', 'GOPATH', '/cache/go', '--setenv', 'GOMODCACHE', '/cache/go/pkg/mod',
                '--setenv', 'GOPROXY', 'off', '--setenv', 'GOFLAGS', '-mod=readonly',
                # Where each ecosystem keeps what setup installs, so the check finds it in the prepared environment.
                '--setenv', 'UV_PROJECT_ENVIRONMENT', '/cache/venv', '--setenv', 'UV_PYTHON_INSTALL_DIR', '/cache/uv-python',
                '--setenv', 'PIP_CACHE_DIR', '/cache/pip', '--setenv', 'MAVEN_OPTS', '-Dmaven.repo.local=/cache/m2',
                '--setenv', 'GRADLE_USER_HOME', '/cache/gradle', '--setenv', 'BUNDLE_PATH', '/cache/bundle',
                '--setenv', 'NUGET_PACKAGES', '/cache/nuget', '--setenv', 'DOTNET_CLI_HOME', '/cache/dotnet',
                '--setenv', 'DOTNET_CLI_TELEMETRY_OPTOUT', '1',
                '--', '/usr/bin/python3', '/supervisor.py', '--inside', str(read_fd)]
    try:
        if setup_cache:
            child = start_setup_sandbox(command, [read_fd, *extra_fds])
        else:
            child = subprocess.Popen(command, pass_fds=[read_fd,*extra_fds], stdin=sys.stdin)
    except BaseException:
        os.close(write_fd)
        raise
    finally:
        for descriptor in [read_fd, *extra_fds]:
            os.close(descriptor)
    excluded = set(config['maskPaths']) | {e['path'] for e in config['sourceExemptions']}
    first_party_outputs = set(config.get('firstPartyOutputPaths', []))
    excluded.update(first_party_outputs)

    def include(info):
        name = info.name.removeprefix('./').rstrip('/')
        if '.git' in name.split('/') or 'node_modules' in name.split('/') or name in excluded:
            return None
        if info.issym() and any(output.startswith(name + '/') for output in first_party_outputs):
            raise ValueError('first-party output parent is not a directory')
        if not (info.isfile() or info.isdir() or info.issym()):
            raise ValueError('unsupported source file type: ' + name)
        return info

    archive_complete = threading.Event()

    def produce():
        try:
            with os.fdopen(write_fd, 'wb') as output:
                with tarfile.open(fileobj=output, mode='w|', dereference=False) as archive:
                    archive.add(config['dir'], arcname='.', filter=include)
            archive_complete.set()
        except BrokenPipeError:
            pass  # The guest may already have exited with an admission failure.
        except (OSError, ValueError, tarfile.TarError):
            print('host preparation failed: source archive creation', file=sys.stderr, flush=True)

    producer = threading.Thread(target=produce, daemon=True)
    producer.start()
    if setup_cache:
        # Setup writes to the host disk, not a tmpfs: stop it once it writes more than the prepared-environment limit.
        limit = config['setupMaxBytes']

        def tree_bytes(root):
            total, pending = 0, [root]
            while pending:
                try:
                    entries = list(os.scandir(pending.pop()))
                except OSError:
                    continue
                for entry in entries:
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    total += info.st_blocks * 512
                    if entry.is_dir(follow_symlinks=False):
                        pending.append(entry.path)
            return total

        def watch_disk():
            while child.poll() is None:
                if tree_bytes(setup_cache) > limit:
                    send({'event': 'result', 'result': {'error': 'budget exceeded: setup disk'}})
                    # Leaving the unit's main process stops the unit; systemd kills the whole control group.
                    os._exit(125)
                time.sleep(1)

        threading.Thread(target=watch_disk, daemon=True).start()
    code = child.wait()
    if code == 0:
        producer.join()
        if not archive_complete.is_set():
            send({'event': 'result', 'result': {'error': 'host preparation failed: source archive creation'}})
            code = 125
    sys.exit(code)

# Namespace PID 1 cannot be signalled by descendants without installed handlers.
# Non-dumpable state also denies /proc/1/fd access and ptrace of the receipt pipe.
if os.getpid() != 1 or ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:
    raise RuntimeError('protected namespace-init supervisor required')
with open('/config.json', encoding='utf-8') as stream:
    config = json.load(stream)
budgets = config['budgets']
started = time.monotonic()
error = None
output_total = 0
results = []
expected_execution_input = config.get('executionInputSha256')
execution_input = None
measure_execution_input = None
cancelled = False


def fields(name):
    with open('/cgroup/' + name, encoding='utf-8') as stream:
        return {parts[0]: int(parts[1]) for line in stream if len(parts := line.split()) == 2}


def usage():
    capacity = os.statvfs('/budget')
    return {'cpu_ms': fields('cpu.stat')['usage_usec'] / 1000,
            'memory_bytes': int(open('/cgroup/memory.peak').read()),
            'processes': int(open('/cgroup/pids.peak').read()),
            'disk_write_bytes': (capacity.f_blocks - capacity.f_bfree) * capacity.f_frsize,
            'output_bytes': output_total}


def inspect():
    global error
    used = usage()
    which = ('disk_write' if used['disk_write_bytes'] >= budgets['disk_write_bytes'] else
             # memory.events 'max' only counts reclaim at the limit (page cache, for example); the run goes on.
             # Only a kernel OOM kill means the memory budget was exceeded.
             'memory' if fields('memory.events').get('oom_kill', 0) else
             'processes' if fields('pids.events').get('max', 0) else
             'cpu' if used['cpu_ms'] >= budgets['cpu_ms'] else None)
    if which and error is None:
        error = 'budget exceeded: ' + which
    return used


def stop_descendants():
    # /proc is this new PID namespace, whose only trusted member is PID 1.
    # Signal only these job PIDs, never a host process group or shared service.
    for entry in os.listdir('/proc'):
        if entry.isdecimal() and int(entry) != 1:
            try:
                os.kill(int(entry), signal.SIGKILL)
            except ProcessLookupError:
                pass
    while True:
        try:
            os.waitpid(-1, 0)
        except ChildProcessError:
            return


stage = 'source extraction'
try:
    with os.fdopen(int(sys.argv[2]), 'rb') as source:
        with tarfile.open(fileobj=source, mode='r|') as archive:
            archive.extractall('/workspace', filter='data')
        # Tar extraction may stop at an end marker before the producer finishes writing.
        while source.read(65536):
            pass
    if expected_execution_input is not None:
        stage = 'execution input attestation'
        if [phase.get('name') for phase in config['phases']] != ['check']:
            error = 'verification_install_unsupported'
            raise ValueError('attested source may only run one check phase')
        if not isinstance(expected_execution_input, str) or len(expected_execution_input) != 64 or any(c not in '0123456789abcdef' for c in expected_execution_input):
            raise ValueError('invalid expected execution input')
        import importlib.util
        digest_spec = importlib.util.spec_from_file_location('host_budget_content_digest', '/host-budget-content-digest.py')
        digest_module = importlib.util.module_from_spec(digest_spec)
        digest_spec.loader.exec_module(digest_module)
        measure_execution_input = digest_module.execution_input_sha256
        execution_input = measure_execution_input('/workspace')
        if execution_input != expected_execution_input:
            error = 'host_execution_input_mismatch'
            raise ValueError('private copy does not match the execution input seal')
    stage = 'dependency input verification'
    dependencies = config['dependencies']
    if config.get('setupCache'):
        pass  # setup runs on the base commit itself and is what prepares dependencies
    elif dependencies:
        if dependencies.get('kind') == 'pnpm':
            checks = [('pnpm-lock.yaml', dependencies['lock_sha256']), ('package.json', dependencies['manifest_sha256'])]
            if os.path.lexists('/workspace/package-lock.json'):
                raise ValueError('dependencies_invalid: copied lock appeared after admission')
            # pnpm-workspace.yaml is optional: an absent file must hash as empty, like the empty bytes the host recorded.
            digest = hashlib.sha256(b'').hexdigest()
            if os.path.lexists('/workspace/pnpm-workspace.yaml'):
                with open('/workspace/pnpm-workspace.yaml', 'rb') as stream:
                    digest = hashlib.file_digest(stream, 'sha256').hexdigest()
            if digest != dependencies['workspace_yaml_sha256']:
                raise ValueError('dependencies_invalid: copied dependency inputs changed')
        else:
            checks = [('package-lock.json', dependencies['lock_sha256']), ('package.json', dependencies['manifest_sha256'])]
            if os.path.lexists('/workspace/pnpm-lock.yaml'):
                raise ValueError('dependencies_invalid: copied lock appeared after admission')
        checks += [(name + '/package.json', digest) for name, digest in dependencies.get('workspaces', {}).items()]
        checks += list(dependencies.get('local_files', {}).items())
        for name, digest in checks:
            with open('/workspace/' + name, 'rb') as stream:
                if hashlib.sha256(stream.read()).hexdigest() != digest:
                    raise ValueError('dependencies_invalid: copied dependency inputs changed')
    elif os.path.lexists('/workspace/package-lock.json') or os.path.lexists('/workspace/pnpm-lock.yaml'):
        raise ValueError('dependencies_invalid: copied lock appeared after admission')
    go_modules = config.get('goModules')
    if config.get('setupCache'):
        pass
    elif go_modules:
        for name, key in [('go.mod', 'go_mod_sha256'), ('go.sum', 'go_sum_sha256')]:
            data = b''
            if os.path.lexists('/workspace/' + name):
                with open('/workspace/' + name, 'rb') as stream:
                    data = stream.read()
            if hashlib.sha256(data).hexdigest() != go_modules[key]:
                raise ValueError('dependencies_invalid: copied Go module inputs changed')
    elif os.path.lexists('/workspace/go.mod'):
        raise ValueError('dependencies_invalid: copied go.mod appeared after admission')
    stage = 'guest setup'
    for name in ['npm', 'npx']:
        file = '/budget/bin/' + name
        with open(file, 'w') as stream:
            stream.write('#!/bin/sh\nexec /runtime/node /runtime/npm/bin/' + name + '-cli.js "$@"\n')
        os.chmod(file, 0o755)
    with open('/budget/bin/systemctl', 'w') as stream:
        stream.write('#!/bin/sh\n[ "$1" = "--user" ] && [ "$2" = "list-units" ]\n')
    os.chmod('/budget/bin/systemctl', 0o755)
    import importlib.util
    seccomp_spec = importlib.util.spec_from_file_location('host_budget_seccomp', '/host-budget-seccomp.py')
    seccomp = importlib.util.module_from_spec(seccomp_spec)
    seccomp_spec.loader.exec_module(seccomp)
    stage = 'seccomp unavailable'
    seccomp.install()
    stage = 'phase execution'
    for phase in config['phases']:
        inspect()
        if error:
            break
        # Attested attempts have exactly one phase and no preceding process.
        begin = time.monotonic()
        chunks = bytearray()
        pending = bytearray()
        last_report = time.monotonic()
        child = subprocess.Popen(phase['argv'], cwd='/workspace', stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, close_fds=True)
        send({'event': 'started', 'phase': phase['name']})
        announced = False
        selector = selectors.DefaultSelector()
        selector.register(child.stdout, selectors.EVENT_READ, 'output')
        selector.register(child.stderr, selectors.EVENT_READ, 'output')
        selector.register(sys.stdin, selectors.EVENT_READ, 'control')
        while child.poll() is None:
            inspect()
            for key, _ in selector.select(0.01):
                chunk = os.read(key.fileobj.fileno(), 65536)
                if key.data == 'control':
                    cancelled = bool(chunk)
                    error = error or ('cancelled' if chunk else 'supervisor interrupted')
                    selector.unregister(key.fileobj)
                elif not chunk:
                    selector.unregister(key.fileobj)
                else:
                    if not announced:
                        send({'event': 'output_started', 'phase': phase['name']})
                        announced = True
                    room = max(0, budgets['output_bytes'] - output_total)
                    chunks.extend(chunk[:room])
                    pending.extend(chunk[:room])
                    output_total += len(chunk)
                    if output_total > budgets['output_bytes']:
                        error = error or 'budget exceeded: output'
            now = time.monotonic()
            if now - last_report >= 0.1:
                send({'event': 'partial', 'phase': phase['name'], 'output': base64.b64encode(pending).decode(), 'usage': usage()})
                pending.clear()
                last_report = now
            if error:
                break
        # Kill/reap daemonized children before the next phase or final receipt.
        code = child.poll()
        stop_descendants()
        for stream in [child.stdout, child.stderr]:
            tail = stream.read(65536)
            room = max(0, budgets['output_bytes'] - output_total)
            chunks.extend(tail[:room])
            pending.extend(tail[:room])
            output_total += len(tail)
            stream.close()
        if output_total > budgets['output_bytes']:
            error = error or 'budget exceeded: output'
        if code not in (None, 0) and any(
            b'inotify_init' in line and (b'Operation not permitted' in line or b'EPERM' in line)
            for line in chunks.splitlines()
        ):
            note = b'\nHost check restriction: file watching is unavailable; seccomp denies inotify_init and inotify_init1 (EPERM).\n'
            room = max(0, budgets['output_bytes'] - output_total)
            chunks.extend(note[:room])
            pending.extend(note[:room])
        selector.close()
        inspect()
        send({'event': 'partial', 'phase': phase['name'], 'output': base64.b64encode(pending).decode(), 'usage': usage()})
        results.append({'name': phase['name'], 'exit': {'code': code if code is not None and code >= 0 else 125},
                        'output': base64.b64encode(chunks).decode(), 'duration_ms': round((time.monotonic() - begin) * 1000)})
        if error or code != 0:
            break
except OSError as problem:
    if problem.errno == 28:
        error = 'budget exceeded: disk_write'
    else:
        error = error or ('host preparation failed: ' + stage)
except Exception:
    error = error or ('host preparation failed: ' + stage)
try:
    stop_descendants()
except Exception:
    error = error or 'host preparation failed: final cleanup'
try:
    used = inspect()
except Exception:
    used = None
    error = error or 'host preparation failed: final accounting'
send({'event': 'result', 'result': {'error': error, 'cancelled': cancelled, 'exit': results[-1]['exit'] if results else {'code': 125},
                                  'phases': results, 'usage': used, 'duration_ms': round((time.monotonic() - started) * 1000),
                                  **({'executionInputSha256': execution_input} if expected_execution_input is not None else {})}})
sys.exit(125 if error else 0)
