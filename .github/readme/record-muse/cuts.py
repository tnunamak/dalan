"""Decide where a take plays faster: cuts.py TAKE_DIR. Writes cuts.json, rows of [real second, picture second, side].

The stretches are those of the storyboard. Each PICTURE_* setting is how long one lasts in the picture; a stretch
never plays slower than it happened. The side is the window that is working: l (Claude Code) or r (the browser).
"""
import json
import os
import pathlib
import sys

take = pathlib.Path(sys.argv[1])
start, typing, sent, said, end = (float((take / name).read_text()) for name in ('start', 'typing', 'sent', 'said', 'end'))
record = json.loads((take / 'record.json').read_text())


def length(name):
    return float(os.environ[name])


stretches = [(typing, 'PICTURE_LEAD', 'l'), (sent, 'PICTURE_ASK', 'l'), (record['queued'], 'PICTURE_SEND', 'l'),
             (said, 'PICTURE_SAY', 'r'), (record['completed'], 'PICTURE_WORK', 'r'), (end, 'PICTURE_BACK', 'l')]
rows, shown = [[0.0, 0.0, 'l']], 0.0
for until, setting, side in stretches:
    real = until - start - rows[-1][0]
    if real <= 0:  # for example, the worker took the job before the line was typed
        continue
    shown += min(length(setting), real)
    rows.append([round(until - start, 2), round(shown, 2), side])
rows.append([rows[-1][0] + 0.01, round(shown + length('PICTURE_HOLD'), 2), 'l'])  # the end frame stands still
(take / 'cuts.json').write_text(json.dumps(rows))
print(f'real {end - start:.0f} s, picture {rows[-1][1]:.0f} s')
