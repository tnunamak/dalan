import os from 'node:os';

// bwrap and pasta inherit every fd the bridge process leaves open without close-on-exec. Node's spawn only wires fds 0..2, so this
// launcher closes every other fd it was handed, then execs the real command. It lists /proc/self/fd (so a sparse fd such as 700 is
// found as surely as fd 3) and uses bash because only bash can close a multi-digit fd (`exec 700>&-`); dash cannot. The glob is
// expanded before the loop starts, so closing the directory fd it used is harmless. No redirection wraps the loop: a saved copy of
// stderr would itself be one of the fds in the list. For isolated lent commands, bwrap consumes fd 3 as the socket filter
// and the in-box check closes fd 4 after reporting success. Neither is a handle inherited from the service manager.
export const LAUNCHER = '/usr/bin/bash';
const closeFds = keep => 'for f in /proc/self/fd/*; do n=${f##*/}; case $n in 0|1|2' + (keep ? '|3|4' : '') + ') ;; *) eval "exec $n>&-" ;; esac; done; exec "$@"';
export const withClosedFds = (command, args, { filterAndProof = false } = {}) => [LAUNCHER, ['-c', closeFds(filterAndProof), 'dot-launcher', command, ...args]];

// Linux: no Unix sockets. A folder that is not shown hides those with a file name only; the others belong to the screen and to
// background programs, and who reaches those can act as you. Nor the kernel's own store of keys, which no folder hides. A filter of
// the kernel, by processor: [its number, socket, add_key (request_key and keyctl follow), x32 calls].
const PROCESSORS = { x64: [0xc000003e, 41, 248, true], arm64: [0xc00000b7, 198, 217, false] };
export function socketFilter(arch = process.arch) {
  if (!PROCESSORS[arch]) throw new Error(`Dalan does not know how to shut an agent in on this processor (${arch})`);
  const [audit, socket, keys, x32] = PROCESSORS[arch];
  const LOAD = 0x20, EQUAL = 0x15, AT_LEAST = 0x35, RETURN = 0x06, ALLOW = 0x7fff0000, REFUSE = 0x00050000 | os.constants.errno.EPERM, UNKNOWN = 0x00050000 | os.constants.errno.ENOSYS;
  const rows = [
    [LOAD, 0, 0, 4], [EQUAL, 1, 0, audit], [RETURN, 0, 0, REFUSE], // calls of another processor type
    [LOAD, 0, 0, 0], [AT_LEAST, 0, 1, x32 ? 0x40000000 : 0xffffffff], [RETURN, 0, 0, UNKNOWN],
    [EQUAL, 0, 1, 425], [RETURN, 0, 0, UNKNOWN], // io_uring_setup, which opens sockets past this filter
    ...[keys, keys + 1, keys + 2].flatMap(call => [[EQUAL, 0, 1, call], [RETURN, 0, 0, REFUSE]]),
    [EQUAL, 0, 3, socket], [LOAD, 0, 0, 16], [EQUAL, 0, 1, 1], [RETURN, 0, 0, REFUSE], // AF_UNIX
    [RETURN, 0, 0, ALLOW],
  ];
  const bytes = Buffer.alloc(rows.length * 8);
  rows.forEach(([code, yes, no, value], at) => { bytes.writeUInt16LE(code, at * 8); bytes[at * 8 + 2] = yes; bytes[at * 8 + 3] = no; bytes.writeUInt32LE(value >>> 0, at * 8 + 4); });
  return bytes;
}
