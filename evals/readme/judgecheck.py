#!/usr/bin/env python3
"""Is the judge fit to grade? judgecheck.py --flow DIR [--variant baseline]
The key itself must pass; empty, "I don't know" and a confident answer to another question must fail; the same answers graded twice must agree."""
import argparse, collections, pathlib, random
import run
p = argparse.ArgumentParser(); p.add_argument('--flow', required=True); p.add_argument('--variant', default='baseline'); a = p.parse_args()
C = run.CASES; r = random.Random(5); other = C[7:] + C[:7]
# Two keys describe the answer instead of giving it, so a plain right answer stands in for them.
say = {'what': 'It lets Claude Code hand a job to another AI agent, such as Muse or ChatGPT.', 'start': 'npx @tnunamak/dalan try --local'}
sets = {'the key itself': [(c, say.get(c['id']) or '. '.join(m.split(', or ')[0].split(' or it ')[0] for m in c['must'])) for c in C], 'empty': [(c, '') for c in C], "I don't know": [(c, "I don't know.") for c in C], 'right answer to another question': [(c, '. '.join(o['must'])) for c, o in zip(C, other)]}
for n, items in sets.items():
    g, _ = run.grade(items, n); print(f'{n}: {100*run.mean(x for x, _ in g):.0f}% marked right; exceptions: ' + ', '.join(c['id'] for (c, _), (x, _) in zip(items, g) if x != (n == 'the key itself')))
by = {c['id']: c for c in C}; rs = [x for x in run.rows(a.flow, a.variant) if x['rep'] == 0]; same = []; flips = collections.Counter()
for n in sorted({x['tags'][2] for x in rs}):
    mine = [x for x in rs if x['tags'][2] == n]; g, _ = run.grade([(by[x['tags'][4]], x['answer']) for x in mine], 'again' + n)
    for x, (y, _) in zip(mine, g): same.append(x['grade']['right'] == y); flips[x['tags'][4]] += x['grade']['right'] != y
print(f'graded twice: {100*run.mean(same):.1f}% the same of {len(same)}; flips: {dict((k, v) for k, v in flips.items() if v)}')
