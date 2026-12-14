"""Canonical contents of a private host-check source tree. Never follow links."""
import base64
import hashlib
import os
import stat

PREFIX = b'dalan-execution-source-v1\n'
MAX_ENTRIES = 50000
MAX_BYTES = 1024 * 1024 * 1024


def execution_input_sha256(root):
    digest = hashlib.sha256(PREFIX)
    entries, total = 0, 0

    def snapshot(st):
        return (st.st_dev, st.st_ino, st.st_mode, st.st_size,
                st.st_mtime_ns, st.st_ctime_ns)

    def add(kind, name, detail=b''):
        digest.update(kind + b':' + base64.b64encode(name) + b':' + detail + b'\n')

    def walk(parent, relative=b''):
        nonlocal entries, total
        parent_before = os.lstat(parent)
        if not stat.S_ISDIR(parent_before.st_mode):
            raise ValueError('source directory changed')
        with os.scandir(parent) as listing:
            names = sorted(entry.name for entry in listing)
        for name in names:
            entries += 1
            if entries > MAX_ENTRIES:
                raise ValueError('source has too many entries')
            child = relative + b'/' + name if relative else name
            path = os.path.join(parent, name)
            original = os.lstat(path)
            if name == b'.git':
                raise ValueError('unexpected source metadata in execution copy')
            if name == b'node_modules':
                if not stat.S_ISDIR(original.st_mode):
                    raise ValueError('unexpected dependency directory entry')
                continue  # The runner excludes source node_modules from its archive.
            child.decode('utf-8', errors='strict')  # Match the seal's path vocabulary.
            if stat.S_ISDIR(original.st_mode):
                add(b'd', child)
                walk(path, child)
            elif stat.S_ISLNK(original.st_mode):
                target = os.readlink(path)
                if snapshot(os.lstat(path)) != snapshot(original):
                    raise ValueError('source symbolic link changed')
                add(b'l', child, base64.b64encode(target))
            elif stat.S_ISREG(original.st_mode):
                total += original.st_size
                if total > MAX_BYTES:
                    raise ValueError('source bytes exceed the digest limit')
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(path, flags), 'rb') as stream:
                    start = os.fstat(stream.fileno())
                    if snapshot(start) != snapshot(original):
                        raise ValueError('source file changed')
                    raw = hashlib.sha256()
                    remaining = start.st_size
                    while remaining:
                        chunk = stream.read(min(remaining, 65536))
                        if not chunk:
                            raise ValueError('source file ended before its recorded size')
                        raw.update(chunk)
                        remaining -= len(chunk)
                    content = raw.hexdigest().encode('ascii')
                    if snapshot(start) != snapshot(os.fstat(stream.fileno())) or snapshot(start) != snapshot(os.lstat(path)):
                        raise ValueError('source file changed')
                add(b'f', child, (b'1:' if original.st_mode & stat.S_IXUSR else b'0:') + content)
            else:
                raise ValueError('unsupported source type')
        if snapshot(os.lstat(parent)) != snapshot(parent_before):
            raise ValueError('source directory changed')

    walk(os.fsencode(os.path.realpath(root)))
    return digest.hexdigest()
