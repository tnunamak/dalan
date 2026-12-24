"""What Dalan records about the take's job: records.py find|collect TAKE_DIR DALAN...

DALAN... is the command that reads the bridge, for example: env DALAN_HOME=... dalan. Only reading commands run.
find     prints the job's state (nothing while there is no job yet), for take.sh to wait on.
collect  writes record.json: the job's times, and whether the take is Muse's own work.

The job is the newest one for WORKER that was queued after the take started.
"""
import datetime
import json
import os
import pathlib
import subprocess
import sys
from urllib.parse import urlsplit

# The only sign-in and the only pages that make a take real: Meta's own addresses. Not settings on purpose.
MUSE_SIGN_IN = 'https://agent.meta.ai'
MUSE_SITES = ('muse.ai', 'meta.ai')


def stamp(text):
    return datetime.datetime.fromisoformat(text.replace('Z', '+00:00')).timestamp() if text else None


def muse_page(origin):
    parts = urlsplit(origin)
    host = parts.hostname or ''
    return parts.scheme == 'https' and any(host == site or host.endswith('.' + site) for site in MUSE_SITES)


def verdict(mode, claims, claim, connections, notes, pages):
    """Why this take is not real Muse work. An empty list means it is."""
    why = []
    if mode != 'real':
        why.append('the take was made with a stand-in')
    if claims != 1:
        why.append(f'the job was taken {claims} times, not once')
    used = [c for c in connections if claim and c.get('connection_id') == claim.get('connection_id')]
    if len(used) != 1 or used[0].get('redirect_origin') != MUSE_SIGN_IN:
        why.append(f'the sign-in that took the job is not from {MUSE_SIGN_IN}')
    if not pages or not all(muse_page(origin) for origin in pages):
        why.append("the right window showed a page that is not Muse's")
    if any(note.lower().startswith('stand-in') for note in notes):
        why.append('the worker says it is a stand-in')
    return why


def main():
    command, take, dalan = sys.argv[1], pathlib.Path(sys.argv[2]), sys.argv[3:]
    worker = os.environ['WORKER']
    start = float((take / 'start').read_text())

    def ask(*words):
        out = subprocess.run([*dalan, *words], capture_output=True, text=True, timeout=60)
        if out.returncode:
            sys.exit(f'dalan {words[0]} failed: {out.stderr.strip()[:300]}')
        return json.loads(out.stdout)

    since = datetime.datetime.fromtimestamp(start - 5, datetime.timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')

    def pages(words, key):
        rows, cursor = [], None
        while True:
            page = ask(*words, '--since', since, '--limit', '500', *(['--cursor', cursor] if cursor else []))
            rows += page[key]
            cursor = page.get('next_cursor')
            if not cursor:
                return rows

    mine = [j for j in pages(['jobs', '--json', '--worker', worker], 'jobs') if (stamp(j['created_at']) or 0) >= start]
    if not mine:
        if command == 'find':
            return
        sys.exit(f'no job for {worker} since the take started')
    job = max(mine, key=lambda j: j['created_at'])
    if command == 'find':
        print(job['status'])
        return

    got = ask('get', job['request_id'], '--peek', '--json')
    events = [e for e in pages(['events', '--json'], 'events') if e['request_id'] == job['request_id']]
    connections = ask('connect', 'list', '--json')['connections']
    claimed = [e for e in events if e['type'] == 'claimed']
    report = got.get('report') or {}
    said = [p['note'] for p in got.get('progress') or []] + [report.get('summary') or '', report.get('result') or '']
    shown = json.loads((take / 'pages.json').read_text()) if (take / 'pages.json').exists() else []
    record = {
        'request_id': job['request_id'], 'worker': worker, 'jobs_in_take': len(mine),
        'status': got['status'], 'outcome': report.get('outcome'),
        'queued': stamp(job['created_at']), 'claimed': stamp(claimed[0]['at']) if claimed else None,
        'completed': stamp(report.get('created_at')),
    }
    why = verdict(os.environ['MODE'], len(claimed), got.get('claim'), connections, said, shown)
    record.update(real=not why, why_not_real=why)
    (take / 'record.json').write_text(json.dumps(record, indent=1))
    print(json.dumps(record))


if __name__ == '__main__':
    main()
