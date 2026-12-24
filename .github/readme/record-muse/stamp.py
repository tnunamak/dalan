"""Write what a terminal program prints, with the time of each piece: stamp.py FILE

stamp.py --text TAKE_DIR prints the words that the take shows, without colours, to look for private names in the terminal.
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
    pieces = [json.loads(line) for line in (take / 'left.jsonl').read_text().splitlines()]
    text = ''.join(piece for at, piece in pieces if at >= start).encode('latin-1').decode('utf-8', 'replace')
    print(re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[A-Za-z]|\x1b.', '', text))
    raise SystemExit

with open(sys.argv[1], 'w', buffering=1) as out:
    while piece := os.read(0, 65536):
        out.write(json.dumps([time.time(), piece.decode('latin-1')]) + '\n')
