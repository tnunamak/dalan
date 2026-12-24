"""Decide where a take plays faster: cuts.py TAKE_DIR. Writes cuts.json, rows of [real second, picture second, step].

Steps: 1 the person asks, 2 the other agent works, 3 the result is used. Typing and the end play at normal speed.
With --facts DEMO_MD DALAN CLAUDE AGENT AGENT_VERSION MODEL COMMAND it writes the facts of the take into docs/demo.md instead.
"""
import datetime
import json
import pathlib
import re
import sys

take = pathlib.Path(sys.argv[1])
start, sent, end = (float((take / name).read_text()) for name in ('start', 'sent', 'end'))
# The right pane is still while it waits. Its first and last output after the question is the other agent's work.
work = [json.loads(line)[0] for line in (take / 'right-live.jsonl').read_text().splitlines()]
work = [at for at in work if sent < at < end] or [sent + 1, end - 5]
begun, done = work[0], work[-1]

if '--facts' in sys.argv:
    page = pathlib.Path(sys.argv[3])
    day = datetime.datetime.fromtimestamp(start).strftime('%-d %B %Y')
    facts = (f'- **When:** {day}. **Versions:** Dalan {sys.argv[4].split()[-1]}, Claude Code {sys.argv[5].split()[0]}; the other agent: {sys.argv[6]} {re.search(r'[0-9][0-9.]+', sys.argv[7])[0]}'
             f'{" with the model " + sys.argv[8] if sys.argv[8] else ""}, started by Dalan as `{sys.argv[9]}`.\n'
             f'- **Real time:** {end - sent:.0f} seconds from the question to the end; the other agent worked for {done - begun:.0f} of them.')
    text = re.sub(r'(<!-- facts:.*?-->\n).*?(\n<!-- /facts -->)', lambda m: m[1] + facts + m[2], page.read_text(), flags=re.S)
    page.write_text(text)
    raise SystemExit

# length in the picture, in seconds, for each stretch of the real run
typing = sent + 0.6 - start
stretches = [(sent + 0.6, typing * 0.75, 1), (begun, min(4.5, begun - sent), 1), (done, min(6, done - begun), 2)]
tail = min(6.0, max(1.0, (end - done) / 2))
stretches += [(end - tail, min(6, max(1, end - tail - done)), 3), (end, tail, 3)]
rows, shown = [[0, 0, 1]], 0.0
for until, length, step in stretches:
    if until - start <= rows[-1][0]:
        continue
    shown += max(length, 0.3)
    rows.append([round(until - start, 2), round(shown, 2), step])
rows.append([rows[-1][0] + 0.01, round(shown + 3.5, 2), 3])  # hold the last screen
(take / 'cuts.json').write_text(json.dumps(rows))
print(f'real {end - start:.0f} s, picture {rows[-1][1]:.0f} s: {rows}')
