"""The right half of a take, from a recording of the shared browser tab.

  frames.py take TAKE VIDEO STARTED_AT    pictures with their times (right.jsonl) and the words in them (words-right.txt)
  frames.py words PICTURE                 the words in one screenshot

STARTED_AT is what preview_recording_start returned. The recording's first picture is 0.13 s older than that, measured
with a page that flashed at known times (within 0.05 s of 0.13, no drift in a minute). The file's own creation time is
only a whole second, so it is not used. RIGHT_SIZE is the page's size and RIGHT_CROP the part of it that is shown.
The words are read from the pictures themselves with tesseract, which can miss some: look at the pictures too.
"""
import concurrent.futures
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys

LEAD = 0.13
width, height = map(int, os.environ['RIGHT_SIZE'].split('x'))
crop = [int(n) for n in os.environ['RIGHT_CROP'].split(',')] if os.environ.get('RIGHT_CROP') else [0, 0, width, height]


def size(picture):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
                          '-of', 'csv=p=0', str(picture)], capture_output=True, text=True, check=True).stdout
    return tuple(map(int, out.strip().split(',')[:2]))


def words(picture):
    scale = size(picture)[0] / width
    x, y, w, h = (round(n * scale) for n in crop)
    cut = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(picture), '-vf', f'crop={w}:{h}:{x}:{y},format=gray',
                          '-f', 'image2pipe', '-c:v', 'png', '-'], capture_output=True, check=True).stdout
    return subprocess.run(['tesseract', '-', '-', '--psm', '11'], input=cut, capture_output=True, check=True,
                          env={**os.environ, 'OMP_THREAD_LIMIT': '1'}).stdout.decode()


def take(folder, video, started_at):
    folder = pathlib.Path(folder)
    begun = datetime.datetime.fromisoformat(started_at.replace('Z', '+00:00')).timestamp() - LEAD
    start, end = float((folder / 'start').read_text()), float((folder / 'end').read_text())
    if begun > start:
        sys.exit('void take: the browser recording started after the take')
    length = float(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video],
                                  capture_output=True, text=True, check=True).stdout)
    if begun + length < end - 1:
        sys.exit('void take: the browser recording stops before the take ends')
    w, h = size(video)
    if abs(w / h - width / height) > .01:
        sys.exit(f'void take: the recording is {w}x{h}, not the shape of {width}x{height}; resize the tab and record again')
    frames = folder / 'frames'
    frames.mkdir(exist_ok=True)
    # Ten pictures a second, as the output has, and only those that differ from the one before.
    chain = (f"fps=10,select='between(t,{start - begun - 1},{end - begun + 1})',"
             f'mpdecimate=hi=512:lo=256:frac=0.02,scale={width * 2}:{height * 2},showinfo')
    done = subprocess.run(['ffmpeg', '-hide_banner', '-i', video, '-vf', chain, '-fps_mode', 'vfr', str(frames / '%05d.png')],
                          capture_output=True, text=True)
    times = [float(t) for t in re.findall(r'Parsed_showinfo.*?pts_time:\s*([0-9.]+)', done.stderr)]
    names = sorted(p.name for p in frames.glob('*.png'))
    if done.returncode or not names or len(times) != len(names):
        sys.exit(f'void take: cannot read the recording ({len(names)} pictures, {len(times)} times): {done.stderr[-300:]}')
    (folder / 'right.jsonl').write_text(''.join(json.dumps([begun + t, f'frames/{n}']) + '\n' for t, n in zip(times, names)))
    with concurrent.futures.ThreadPoolExecutor(os.cpu_count()) as pool:
        read = pool.map(words, [frames / n for n in names])
        (folder / 'words-right.txt').write_text('\n'.join(dict.fromkeys(line for text in read for line in text.splitlines() if line.strip())) + '\n')
    print(f'{len(names)} pictures of the browser')


if __name__ == '__main__':
    if sys.argv[1] == 'words':
        print(words(sys.argv[2]))
    else:
        take(*sys.argv[2:])
