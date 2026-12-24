"""How take.sh and stopwatch.py ask the agent to act: the browser they need is one that only the agent can drive.

  ask.py next FOLDER            wait up to 45 s for something new, and print it
  ask.py did  FOLDER WORDS...   answer the open question

A script writes what it has to tell to FOLDER/feed.jsonl. A question is a line there too; its answer is FOLDER/answer.
One question is open at a time.
"""
import json
import pathlib
import sys
import time


def say(folder, text, question=False):
    folder = pathlib.Path(folder)
    if question:
        (folder / 'answer').unlink(missing_ok=True)
    with open(folder / 'feed.jsonl', 'a') as feed:
        feed.write(json.dumps([time.time(), 'QUESTION' if question else 'NOTE', text]) + '\n')


def answer(folder):
    """The answer to the open question, once. None while there is none."""
    path = pathlib.Path(folder) / 'answer'
    if not path.exists():
        return None
    words = path.read_text().strip()
    path.unlink()
    return words


def ask(folder, text, seconds):
    say(folder, text, question=True)
    for _ in range(seconds * 4):
        words = answer(folder)
        if words is not None:
            return words
        time.sleep(.25)
    sys.exit(f'nobody answered within {seconds} s: {text}')


def following(folder):
    folder = pathlib.Path(folder)
    seen = int((folder / 'seen').read_text()) if (folder / 'seen').exists() else 0
    for _ in range(180):
        lines = (folder / 'feed.jsonl').read_text().splitlines() if (folder / 'feed.jsonl').exists() else []
        if len(lines) > seen:
            (folder / 'seen').write_text(str(len(lines)))
            for line in lines[seen:]:
                _, kind, text = json.loads(line)
                print(f'{kind}: {text}')
                if kind == 'QUESTION':
                    print(f'  when done: python3 {pathlib.Path(__file__).resolve()} did {folder.resolve()} <answer>')
            return
        time.sleep(.25)
    print('nothing new in 45 s. Look at the browser tab: if it waits for the person, tell them. Then ask again.')


if __name__ == '__main__':
    command, folder, *words = sys.argv[1:]
    if command == 'next':
        following(folder)
    elif command == 'did':
        partial = pathlib.Path(folder) / 'answer.part'
        partial.write_text(' '.join(words) + '\n')
        partial.rename(pathlib.Path(folder) / 'answer')
    elif command == 'ask':  # for take.sh: ask and print the answer
        print(ask(folder, words[0], int(words[1])))
    elif command == 'say':
        say(folder, words[0])
    else:
        sys.exit(__doc__)
