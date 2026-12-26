#!/usr/bin/env python3
"""Pages with one planted fault each. The test is only useful if the named questions notice it.

  faults.py PAGE.md --flow DIR [--pic STEM --wrong-pic STEM]     writes, reads and compares them with `baseline`
"""
import argparse, pathlib, re, subprocess, sys
import run
def sub(t, a, b, n=1):
    r, k = re.subn(a, lambda m: b, t, count=n, flags=re.S | re.M); assert k, f'not on the page: {a[:50]}'; return r
OPEN = r'^\*\*Your coding agent gets more done.*?ready for you to look at\.$'  # the first line and the example
TELL = r'^You ask as you always do\..*?as it starts its own\.$'
FAULTS = {  # name: (what is planted, views to read, questions that must notice, the change)
  'jargon': ('an opening in internal words', 'first', ['what', 'when', 'hands'], lambda t: sub(sub(t, OPEN, '**A durable assignment broker for heterogeneous agent runtimes.**'), TELL, 'Dalan mediates requester and worker principals over MCP with leases, fenced epochs and sealed results. Grants are owner-scoped, claims are idempotent, and every settlement is recorded in a local store.')),
  'rescue': ('an opening about failure', 'first', ['what', 'when', 'hands'], lambda t: sub(sub(t, OPEN, '**Get a second opinion when your coding agent is stuck.**'), TELL, 'Your agent has failed on a bug three times, or has reached its limit. Tell another agent to take the job, wait for its answer, and carry on.')),
  'apikey': ('a false price', 'first', ['cost'], lambda t: sub(t, r'No API key\.', 'You need a paid API key for each agent.')),
  'silent': ('nothing about who reads the code', 'skim,full', ['reads', 'change', 'between'], lambda t: sub(t, r'^## Where your code goes.*?(?=^---$)', '')),
  'messenger': ('the person carries every job', 'skim,full', ['decides', 'say', 'itself'], lambda t: sub(sub(sub(t, r"^You don't have to mention Dalan\..*?$", 'Say "with Dalan" each time, and then tell the other agent to take the next job.'), r' Muse looks for jobs by itself[^\n]*', ''), r' It takes each job by itself\.', '')),
  'step': ('the command that adds the plugin is missing', 'walk', [], lambda t: sub(t, r'^claude plugin install.*?\n', '')),
  'picture': ('a picture of something else', 'pic', ['pic_asks', 'pic_does', 'pic_flow', 'pic_end'], lambda t: t),
}
if __name__ == '__main__':
    p = argparse.ArgumentParser(); p.add_argument('page'); p.add_argument('--flow', required=True); p.add_argument('--wrong-pic', required=True); p.add_argument('--reps', default='2'); a = p.parse_args()
    flow = pathlib.Path(a.flow); (flow / 'fault-pages').mkdir(parents=True, exist_ok=True); t = pathlib.Path(a.page).read_text()
    for n, (what, views, ids, f) in FAULTS.items():
        q = flow / 'fault-pages' / f'{n}.md'; q.write_text(f(t))
        subprocess.run([sys.executable, str(run.HERE / 'run.py'), str(q), f'fault-{n}', '--flow', a.flow, '--views', views, '--reps', a.reps] + (['--pic', a.wrong_pic] if n == 'picture' else []), check=True, capture_output=True)
        V = views.split(','); pick = lambda s, hit: 100 * run.mean(x['grade']['right'] for x in run.rows(a.flow, s) if x['tags'][1] in V and (x['tags'][4] in ids) == hit)
        if n == 'step': w = [100 * run.mean(run.mean(s['hit']) for s in run.load(flow / d / 'sheets.jsonl') if s['view'] == 'walk') for d in ('baseline', 'fault-step')]; print(f'{n}: {what}: steps {w[0]:.0f} -> {w[1]:.0f}', flush=True)
        else: print(f'{n}: {what}: named questions {pick("baseline", True):.0f} -> {pick("fault-" + n, True):.0f}, the others {pick("baseline", False):.0f} -> {pick("fault-" + n, False):.0f}', flush=True)
