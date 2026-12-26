#!/usr/bin/env python3
"""Pages with one planted fault each. The test is only useful if the named questions notice it.

  faults.py PAGE.md --flow DIR [--pic STEM --wrong-pic STEM]     writes, reads and compares them with `baseline`
"""
import argparse, pathlib, re, subprocess, sys
import run
def sub(t, a, b, n=1):
    r, k = re.subn(a, lambda m: b, t, count=n, flags=re.S | re.M); assert k, f'not on the page: {a[:50]}'; return r
OPEN = r'^\*\*Let Claude Code hand.*?(?=^<picture>)'
FAULTS = {  # name: (what is planted, views to read, questions that must notice, the change)
  'jargon': ('an opening in internal words', 'first', ['what', 'who', 'when'], lambda t: sub(t, OPEN, '**A durable assignment broker for heterogeneous agent runtimes.**\n\nDalan mediates requester and worker principals over MCP with leases, fenced epochs and sealed results. Grants are owner-scoped, claims are idempotent, and every settlement is recorded in a local store.\n\nIt supports pull and push activation, bounded waits and typed control events.\n\n')),
  'copies': ('Claude starting more Claude', 'first', ['what', 'who'], lambda t: sub(t, OPEN, '**Let Claude Code start more Claude agents, and get their results back in your terminal.**\n\nOne Claude is not enough. Tell Claude Code to give parts of the work to other Claude agents, and they all work at the same time. Dalan, a small open-source program on your computer, starts them and collects the answers.\n\nYou need macOS or Linux, Node.js 24 or newer, and Git.\n\n')),
  'apikey': ('a false price', 'first', ['cost'], lambda t: sub(t, r'Each agent works under the account that you have with it, without an API key\.', 'You need a paid API key for each agent.')),
  'silent': ('nothing about who reads the files', 'skim,full', ['reads', 'change', 'between'], lambda t: sub(sub(t, r'^## Where your code goes.*?(?=^## Good to know)', ''), r' An outside service provides it.*?before it opens the address\.', '')),
  'limits': ('the limits are gone', 'skim,full', ['start_muse', 'lid', 'mature'], lambda t: sub(sub(sub(t, r'^## Good to know.*?(?=^You can also ask)', ''), r'^Both do jobs every day.*?\n', ''), r' Otherwise you tell it: "Take the next Dalan job\."', '')),
  'step': ('the command for the second terminal is missing', 'walk', [], lambda t: sub(t, r'^DALAN_HOME="\$HOME/.local/share/dalan-trial" npx @tnunamak/dalan worker run.*?\n', '')),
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
