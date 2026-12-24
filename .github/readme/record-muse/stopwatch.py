"""Run a new user's trial and time it, with nobody at a keyboard.

  stopwatch.py run   FOLDER [-- COMMAND...]   start the trial and watch it until it ends (run it in tmux)
  stopwatch.py waits FOLDER WHAT              the page now waits for the person
  stopwatch.py done  FOLDER WHAT              the person has done it
  stopwatch.py use   FOLDER TAKE_FOLDER       add the recorded take: from the sentence typed to the answer
  stopwatch.py report FOLDER                  print the times and write FOLDER/times.json
  stopwatch.py stop  FOLDER                   end the trial, as Ctrl-C does

`run` starts `dalan try --public` in a terminal of its own, with the trial's home in FOLDER/trial. The moments come from
the trial's own output. What it wants answered it asks through ask.py: `ask.py next FOLDER`, then `ask.py did FOLDER y`.

Approving the connection is the person's decision: Dalan asks it on a terminal so that an agent does not decide it. Show
the person the code, and answer y only when they say that their page shows the same one.

FOLDER/trial.log holds the trial's whole output, with the private link in it. Delete the folder when you are done.
"""
import datetime
import json
import os
import pathlib
import pty
import re
import select
import signal
import subprocess
import sys
import time

import ask

NEED = '0.9.115'  # from this version on a trial answers to "Muse"
ROUTE = 'tunnl-gg-temporary'  # named, so that a computer with Tailscale still shows the picture of the README
MOMENTS = ('link printed', 'Muse signed in', 'first test job accepted')


def number(version):
    found = re.search(r'(\d+)\.(\d+)\.(\d+)', version)
    return tuple(map(int, found.groups())) if found else (0, 0, 0)


def clean_environment():
    # An agent's shell carries settings of its own Dalan. A trial that reads them would reach that Dalan.
    drop = re.compile(r'^(DALAN_|T3CODE_|T3_|CLAUDE)')
    return {k: v for k, v in os.environ.items() if k == 'DALAN_SOURCE' or not drop.match(k)}


def note(folder, **entry):
    with open(folder / 'moments.jsonl', 'a') as out:
        out.write(json.dumps({'at': time.time(), **entry}) + '\n')


def run(folder, command):
    folder.mkdir(mode=0o700, parents=True)
    folder = folder.resolve()
    home = folder / 'trial'
    dry_run = command is not None
    env = clean_environment()
    if not dry_run:
        published = subprocess.run(['npm', 'view', '@tnunamak/dalan', 'version'], capture_output=True, text=True, timeout=60, env=env).stdout
        if number(published) < number(NEED):
            ask.say(folder, f'END: stop: this recording needs Dalan {NEED} or later, and the newest published one is {published.strip() or "unknown"}')
            return
        command = ['npx', '-y', '@tnunamak/dalan', 'try', '--public', '--route', ROUTE]
    command = [*command, '--home', str(home)]
    note(folder, start=True)
    pid, terminal = pty.fork()
    if pid == 0:
        os.execvpe(command[0], command, env)

    text, handled, asked, seen = '', set(), False, set()
    log = os.open(folder / 'trial.log', os.O_WRONLY | os.O_CREAT, 0o600)

    def moment(name):
        note(folder, moment=name)
        seen.add(name)

    def question(words):
        nonlocal asked
        ask.say(folder, words, question=True)
        asked = True

    def first(pattern):
        """The first match of this pattern that was not handled yet."""
        for match in re.finditer(pattern, text, re.M):
            if (pattern, match.start()) not in handled:
                handled.add((pattern, match.start()))
                return match
        return None

    def once(pattern):
        match = None if pattern in seen else re.search(pattern, text, re.M)
        if match:
            seen.add(pattern)
        return match

    # Asked beside the watching: a slow answer must not make the moments after it late.
    checking = None

    def running_version():
        try:
            return str(json.loads(checking.communicate()[0]).get('version', ''))
        except json.JSONDecodeError:
            return ''

    while True:
        if checking and checking.poll() is not None:
            version, checking = running_version(), None
            if number(version) < number(NEED):
                ask.say(folder, f'STOP: this recording needs Dalan {NEED} or later, and the running trial is {version or "unknown"}. Run stopwatch.py stop.')
        if select.select([terminal], [], [], .3)[0]:
            try:
                data = os.read(terminal, 65536)
            except OSError:  # the trial has ended
                data = b''
            if not data:
                break
            os.write(log, data)
            text += data.decode(errors='replace').replace('\r', '')
        answer = ask.answer(folder)
        if (folder / 'stop').exists():
            (folder / 'stop').unlink()
            answer = 'ctrl-c'
        if answer == 'ctrl-c':
            os.write(terminal, b'\x03')
        elif answer is not None and asked:
            os.write(terminal, f'{answer}\n'.encode())
            asked = False
        if first(r'Use this route\? \[y/N\]'):
            question('The trial asks to open its temporary public address. Answer: y')
        if once(r'^https://\S+/[0-9a-f]{64}/mcp$'):
            moment(MOMENTS[0])
            ask.say(folder, f'link printed. It is in {home}/resource-url (a secret). In Muse add a custom connector named Dalan Trial with it, OAuth.')
            if not dry_run:
                checking = subprocess.Popen(['timeout', '60', 'npx', '-y', '@tnunamak/dalan', 'status', '--json'], stdin=subprocess.DEVNULL,
                                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env={**env, 'DALAN_HOME': str(home)})
        if first(r'Approve this connection\? \[y/N\]'):
            codes = re.findall(r'^code\s+(\S+)$', text, re.M)
            question(f'PERSON DECIDES. The trial shows the code {codes[-1] if codes else "(see trial.log)"}. Ask the person whether their page '
                     'shows the same code and whether they allow it. Answer y only if they say yes, otherwise n.')
        if once(r'^Connection approved\.'):
            moment(MOMENTS[1])
        if prompt := once(r'Paste this into the chat:\n(.+)\n'):
            ask.say(folder, f'Type this into a new Muse chat with Dalan Trial on, then press Enter: {prompt[1]}')
        if once(r'Hosted worker claimed'):
            ask.say(folder, 'Muse has taken the test job.')
        if first(r'Accept this result\? \[y/N\]'):
            question(f'The test job is done. Read its report at the end of {folder}/trial.log, then answer: y')
        if once(r'Recorded as accepted\.'):
            moment(MOMENTS[2])
            ask.say(folder, 'The first test job is accepted. Leave the trial running for the take.')
    os.waitpid(pid, 0)
    ask.say(folder, f'END: the trial has ended. Its output is in {folder}/trial.log')


def use(folder, take):
    typing, answered = (float((take / 'take' / name).read_text()) for name in ('typing', 'answered'))
    note(folder, use=round(answered - typing))


def report(folder):
    rows = [json.loads(line) for line in (folder / 'moments.jsonl').read_text().splitlines()]
    start = rows[0]['at']
    seconds = {r['moment']: round(r['at'] - start) for r in rows if 'moment' in r}
    waits, waiting = [], {}
    for r in rows:
        if 'waits' in r:
            waiting[r['waits']] = r['at']
        elif 'done' in r and r['done'] in waiting:
            began = waiting.pop(r['done'])
            waits.append({'what': r['done'], 'from': round(began - start), 'seconds': round(r['at'] - began)})
    used = next((r['use'] for r in reversed(rows) if 'use' in r), None)
    typed = ('the first command, the answers to the trial, every click and line in Muse that did not need the person, '
             'the sentence in Claude Code')
    (folder / 'times.json').write_text(json.dumps({
        'started': datetime.datetime.fromtimestamp(start, datetime.timezone.utc).isoformat(timespec='seconds'),
        'seconds from the first command': seconds, 'waits for the person': waits, 'still waiting': sorted(waiting),
        'first use, sentence typed to Claude Code\'s answer': used, 'typed by an agent': typed,
    }, indent=1) + '\n')

    def clock(s):
        return f'{s // 60}:{s % 60:02d}'

    for name in MOMENTS:
        print(f'{clock(seconds[name]) if name in seconds else "  --"}  {name}')
    for wait in waits:
        print(f'      the person: {wait["what"]}, {wait["seconds"]} s, from {clock(wait["from"])}')
    print(f'      the person in all: {sum(w["seconds"] for w in waits)} s' + (f'; still waiting: {", ".join(sorted(waiting))}' if waiting else ''))
    if used is not None:
        print(f'{clock(used)}  first use, from the sentence to the fix with three passing tests (the take)')
    print(f'Typed by an agent: {typed}.')


def main():
    words = sys.argv[1:]
    command = words[words.index('--') + 1:] if '--' in words else None
    words = words[:words.index('--')] if '--' in words else words
    if len(words) < 2:
        sys.exit(__doc__)
    verb, folder, rest = words[0], pathlib.Path(words[1]).expanduser(), words[2:]
    if verb == 'run':
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        run(folder, command)
    elif verb in ('waits', 'done') and rest:
        note(folder, **{verb: ' '.join(rest)})
    elif verb == 'use' and rest:
        use(folder, pathlib.Path(rest[0]).expanduser())
    elif verb == 'stop':
        (folder / 'stop').touch()
    elif verb == 'report':
        report(folder)
    else:
        sys.exit(__doc__)


if __name__ == '__main__':
    main()
