#!/usr/bin/env python3
"""Readers from other companies, through Dalan itself. Held back: used for the first page and the last one only.

  others.py send PAGE.md VARIANT --flow DIR --workers NAME=ChatGPT,NAME=Muse [--reps 2]      sends the page and the questions
  others.py take VARIANT --flow DIR                                              collects the answers; run.py grades them
"""
import argparse, json, pathlib, subprocess
import run
p = argparse.ArgumentParser(); p.add_argument('what', choices=['send', 'take']); p.add_argument('rest', nargs='+'); p.add_argument('--flow', required=True); p.add_argument('--workers', default='', help='the names of your Dalan workers and what they are, such as gpt=ChatGPT,muse=Muse'); p.add_argument('--reps', type=int, default=2); a = p.parse_args()
d = pathlib.Path(a.flow) / a.rest[-1]; d.mkdir(parents=True, exist_ok=True); ids = d / 'others.jsonl'; sheets = d / 'sheets.jsonl'
who = {n: f'a developer who uses {what} every day' for n, _, what in (w.partition('=') for w in a.workers.split(',') if w)}
def questions(w, view, k): return run.number([c for c in run.CASES if view in c['views']], f'{view}{w}{k}')
if a.what == 'send':
    page = pathlib.Path(a.rest[0]).read_text(); have = {(r['worker'], r['view'], r['rep']) for r in run.load(ids)}
    for w in who:
        for k in range(a.reps):
            for view, body in (('first', run.first(page)), ('skim', run.skim(page)), ('full', run.visible(page))):
                if (w, view, k) in have: continue
                qs = questions(w, view, k); see = run.SEE[view].replace(' Its moving picture is shown as it looks at 0, 2 and 5 seconds.', ' "[picture]" marks a picture that you do not see here.')
                brief = 'A reading test. Do not open any website, repository or tool, and do not use anything you know about the project: only the text below counts.\n\n' + run.READ.format(who=who[w], see=see) + f'\n\n<page>\n{body}\n</page>\n\n' + '\n'.join(f'{q}: {c["q"]}' for q, c in qs.items()) + '\n\nReturn only the answer lines as the result of the job.'
                r = subprocess.run(['dalan', 'submit', '--worker', w, '--brief', brief, '--json'], capture_output=True, text=True); j = json.loads(r.stdout); run.add(ids, dict(worker=w, view=view, rep=k, id=j['request_id'])); print(w, view, k, j['request_id'])
else:
    have = {(s['view'], s['reader'], s['rep']) for s in run.load(sheets)}
    for r in run.load(ids):
        if (r['view'], r['worker'], r['rep']) in have: continue
        out = subprocess.run(['dalan', 'get', r['id'], '--json'], capture_output=True, text=True).stdout
        try: j = json.loads(out); text = (j.get('report') or {}).get('result') or j.get('result') or ''
        except Exception: text = ''
        text = text if isinstance(text, str) else json.dumps(text)
        qs = questions(r['worker'], r['view'], r['rep']); got = run.parse(text, qs)
        if len(got) < len(qs) - 1: print('not yet or unreadable:', r['worker'], r['view'], r['rep'], j.get('status') if out else ''); continue
        run.add(sheets, dict(view=r['view'], reader=r['worker'], rep=r['rep'], answers={c['id']: got.get(q, '') for q, c in qs.items()}, try_=None, model=r['worker'])); print('taken:', r['worker'], r['view'], r['rep'])
