"""Follow steps 1 and 2 of the example in docs/getting-started.md on a machine that has never had Dalan: step1.py [PACKAGE.tgz]

It runs the example's first command and the worker command of step 2, each in a terminal of its own, and answers y as the guide
says. Only the agent is replaced, by one that prints the answer to the trial's first job, so no account is needed.
Exit 0: the first job came back and was accepted, and with PACKAGE.tgz also: the worker was kept in its job's folder.
"""
import os
import pathlib
import pty
import re
import select
import signal
import subprocess
import sys
import tempfile
import time

page = (pathlib.Path(__file__).resolve().parents[2] / 'docs/getting-started.md').read_text().split('<a id="try-the-example"></a>')[1]
lines = [line for block in re.findall(r'^```sh\n(.*?)^```', page, re.S | re.M) for line in block.splitlines()]
first = lines[0]
second = next(line for line in lines if ' worker run ' in line)
second = second[:second.index(' -- ')] + " -- sh -c 'echo bridge first report'"
if len(sys.argv) > 1:
    npx = f'npx --package={pathlib.Path(sys.argv[1]).resolve()} dalan'
    first, second = (command.replace('npx @tnunamak/dalan', npx) for command in (first, second))
os.environ['npm_config_yes'] = 'true'
os.chdir(tempfile.mkdtemp())  # in a checkout of Dalan, npx would take the program from there
print('Dalan', subprocess.run(['bash', '-c', first.replace('try --local', '--version')], capture_output=True, text=True).stdout.strip(), flush=True)


class Terminal:
    def __init__(self, command):
        print('$', command, flush=True)
        self.text, self.answered = '', 0
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.execvp('bash', ['bash', '-c', 'exec env ' + command if command.startswith('DALAN_HOME') else 'exec ' + command])

    def read(self):
        while select.select([self.fd], [], [], 0.2)[0]:
            try:
                piece = os.read(self.fd, 65536)
            except OSError:
                piece = b''
            if not piece:
                return False
            self.text += piece.decode('utf-8', 'replace')
        return True

    def close(self):
        os.write(self.fd, b'\x03')  # Ctrl-C, as a person presses it
        for _ in range(60):
            self.read()
            if os.waitpid(self.pid, os.WNOHANG)[0]:
                return
            time.sleep(0.25)
        os.kill(self.pid, signal.SIGKILL)
        raise SystemExit('it did not stop within 15 s after Ctrl-C:\n' + self.text[-1500:])


def wait_for(words, seconds, why):
    end = time.time() + seconds
    while time.time() < end:
        alive = all([terminal.read() for terminal in terminals])
        if words in trial.text:
            return
        for terminal in terminals:
            asked = len(re.findall(r'\[y/N\]', terminal.text))
            if asked > terminal.answered:
                terminal.answered = asked
                os.write(terminal.fd, b'y\r')
        if not alive:
            break
    for terminal in terminals:
        print('-----\n' + terminal.text[-3000:])
    raise SystemExit(f'gave up: {why}')


trial = Terminal(first)
terminals = [trial]
wait_for('is queued for your worker', 180, 'the trial did not start')
terminals.append(Terminal(second))
wait_for('Recorded as accepted', 120, "the agent's first job did not come back")
for terminal in reversed(terminals):
    terminal.close()
print(re.sub(r'https?://\S+', 'URL', terminals[1].text).strip()[-600:])
if len(sys.argv) > 1 and "is kept in its job's folder" not in terminals[1].text:
    raise SystemExit("the worker was not kept in its job's folder")
print('steps 1 and 2 of the example work')
