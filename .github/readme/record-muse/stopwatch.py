"""The four moments of a new user's trial: stopwatch.py OUT.json [TRIAL_HOME [EXAMPLE_DIR]] [-- DALAN...]

Start it in a spare terminal, in the folder where step 3 of "Try it" will be run. Press Enter in the same moment as
the first command. It then watches, and writes each moment to OUT.json as it happens:
  link printed, Muse signed in, first test job accepted, three tests pass.
It only reads. It asks the trial nothing until the trial has made its link, so it can neither touch the trial's new home
folder early nor download the package before the person does.

It stops at once when the published Dalan is too old for the recording, and again if the trial that starts is too old.
With your own command after -- (a dry run), an older number is only noted.
"""
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import time

MOMENTS = ('link printed', 'Muse signed in', 'first test job accepted', 'three tests pass')
NEED = '0.9.115'  # from this version on a trial answers to "Muse"
ROUTE = 'tunnl-gg-temporary'  # named, so that a computer with Tailscale still shows the picture of the README


def number(version):
    found = re.search(r'(\d+)\.(\d+)\.(\d+)', version)
    return tuple(map(int, found.groups())) if found else (0, 0, 0)


def need(what, version, dry_run):
    if number(version) >= number(NEED):
        return
    line = f'this recording needs Dalan {NEED} or later, and {what} is {version.strip() or "unknown"}'
    if not dry_run:
        sys.exit(f'stop: {line}')
    print(f'note (dry run): {line}', flush=True)


def main():
    words = sys.argv[1:]
    dry_run = '--' in words
    dalan = words[words.index('--') + 1:] if '--' in words else ['npx', '-y', '@tnunamak/dalan']
    words = words[:words.index('--')] if '--' in words else words
    if not words:
        sys.exit(__doc__)
    out = pathlib.Path(words[0]).resolve()
    home = pathlib.Path(words[1] if len(words) > 1 else '~/dalan-trial').expanduser().resolve()
    example = pathlib.Path(words[2] if len(words) > 2 else 'example').expanduser().resolve()

    def ask(*command):
        try:
            done = subprocess.run([*dalan, *command], capture_output=True, text=True, timeout=60, cwd=home,
                                  env={**os.environ, 'DALAN_HOME': str(home)})
            return json.loads(done.stdout) if done.returncode == 0 else {}
        except (subprocess.TimeoutExpired, json.JSONDecodeError):
            return {}

    def signed_in():
        return any(c.get('worker') == 'hosted' and c.get('signed_in') for c in ask('connect', 'list', '--json').get('connections', []))

    def accepted():
        jobs = ask('jobs', '--json', '--worker', 'hosted').get('jobs', [])
        return any((ask('get', job['request_id'], '--peek', '--json').get('decision') or {}).get('decision') == 'accepted'
                   for job in jobs if job['status'] == 'finished')

    def tests_pass():
        fixed = example / 'src' / 'cart.js'
        if not fixed.exists() or fixed.stat().st_mtime < start:
            return False
        return subprocess.run(['npm', 'test'], cwd=example, capture_output=True, timeout=60).returncode == 0

    def linked():
        link = home / 'resource-url'
        return link.exists() and link.stat().st_mtime >= start

    if (home / 'resource-url').exists():
        sys.exit(f'a trial is already running from {home}; stop it first, and use a new folder')
    if not dry_run:
        published = subprocess.run(['npm', 'view', '@tnunamak/dalan', 'version'], capture_output=True, text=True, timeout=60)
        need('the newest published one', published.stdout, dry_run)
    shown = words[1] if len(words) > 1 else '~/dalan-trial'
    print(f'The first command:\n  npx @tnunamak/dalan try --public --route {ROUTE} --home {shown}')
    input('Press Enter here in the same moment as you press Enter on it... ')
    start = time.time()
    seen = {}
    record = {'started': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'), 'seconds': seen}
    checks = dict(zip(MOMENTS, (linked, signed_in, accepted, tests_pass)))
    # In this order: each moment can only come after the one before it.
    for moment in MOMENTS:
        while not checks[moment]():
            time.sleep(1)
        seen[moment] = round(time.time() - start)
        if moment == MOMENTS[0]:
            need('the running trial', str(ask('status', '--json').get('version', '')), dry_run)
        out.write_text(json.dumps(record, indent=1) + '\n')
        print(f'{seen[moment] // 60}:{seen[moment] % 60:02d}  {moment}', flush=True)
    print(f'written to {out}')


if __name__ == '__main__':
    main()
