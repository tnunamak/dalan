"""Write what a terminal program prints, with the time of each piece: stamp.py FILE [--screen]

--screen reads one still screen (plain lines) and writes it as output at this moment, so a pane can start as it looks now.
stamp.py --text TAKE_DIR prints the words that the take shows, without colours, to look for private names.
"""
import json
import os
import pathlib
import re
import sys
import time

if sys.argv[1] == '--text':
    take = pathlib.Path(sys.argv[2])
    start = float((take / 'start').read_text())
    for name, since in (('left.jsonl', start), ('right.jsonl', 0)):
        if not (take / name).exists():
            continue
        pieces = [json.loads(line) for line in (take / name).read_text().splitlines()]
        text = ''.join(piece for at, piece in pieces if at >= since).encode('latin-1').decode('utf-8', 'replace')
        print(re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b.', '', text))
    raise SystemExit

with open(sys.argv[1], 'w', buffering=1) as out:
    if '--screen' in sys.argv:
        text = sys.stdin.read().rstrip('\n').replace('\n', '\r\n') + '\r\n'
        out.write(json.dumps([time.time(), '\x1b[2J\x1b[H' + text.encode().decode('latin-1')]) + '\n')
    else:
        while piece := os.read(0, 65536):
            out.write(json.dumps([time.time(), piece.decode('latin-1')]) + '\n')
