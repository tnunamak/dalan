# A test for the README

It measures what a stranger understands and can do after seeing the front page. It does not measure whether somebody likes it. [IDENTITY.md](IDENTITY.md) says what the page must get across; the right answers follow from it.

## How a page is read

Each reader is a new session of a language model without tools, memory or this repository. It sees one of four views, because people do not read a page from top to bottom:

| View | What the reader sees |
|---|---|
| `pic` | the moving picture alone, at 0, 2 and 5 seconds, at the size of a phone or of a desktop page |
| `first` | the first screen: the text up to the first section, at most 170 words, and the picture |
| `skim` | what a scanning person sees: headings, bold words, code, and the first 12 words of each paragraph, list item and table row |
| `full` | the whole page, with closed folds closed |

There are 30 questions, such as "What does the person have to do each time, so that work goes to another agent?" The readers answer in their own words; nobody offers them a choice of answers. A stronger model compares each answer with the key. It does not see the page, or which version was read.

**Score:** the share of right answers, where each question in each view counts the same. A third of the questions is held back: they are scored every time, but nobody reads their answers while the page is being improved. One local kind of reader and two readers from other companies are held back until the end.

**Then ask somebody else.** Whoever writes the page and the questions ends up writing the page for the questions, also for the third that is held back. So before a version counts as final, have another agent or person write new questions from [IDENTITY.md](IDENTITY.md), without showing them the page, and do not read them. Put them as `cases.json` beside a copy of `run.py`, and read the old and the new page with them. Expect a smaller gain there; that is the honest one. Once you have looked at them, they are ordinary questions, and the next version needs new ones.

Beside the score: the list of what an agent would type to do the trial, how willing the readers say they are to try it (a weak sign: models are polite), the number of words, and blind pairs against the tops of README pages that developers praise (`pairs.py`).

**No points for doubt.** Model readers like a page that lists what was not tested, and call it honest. A visitor learns nothing from it that helps them. So no question asks for proof or test status, and `pairs.py` does not ask which page admits more. Warnings count only where somebody could lose data or money, or give access without knowing it.

## Use

```sh
python3 run.py ../../README.md v1 --flow DIR --pic STEM      # STEM-0.png, STEM-2.png, STEM-5.png and STEM-phone-0.png …
python3 run.py --report --flow DIR baseline v1               # the difference, with a 95% range
python3 pairs.py ../../README.md v1 --flow DIR --rivals DIR
```

It needs a signed-in Claude Code and uses its plan. `others.py` sends the same questions to ChatGPT and Muse through Dalan.

## Is the test itself any good?

- `judgecheck.py`: the key must pass, and an empty answer, "I don't know" and a right answer to another question must fail. The same answers graded twice must agree.
- `faults.py`: seven pages with one planted fault each. The questions that belong to the fault must notice it, and the others must not.
- `audit.py`: a strong model reads every question with its key and the page, and looks for keys that are too strict, answers that a reader can guess, and questions that the page cannot answer. It found 12 of the first 32; those were rewritten, and every page was then read again from the beginning.
- The same page read twice gives the noise. A new version counts as better only if it wins by more than that. `run.py --noise --flow DIR VARIANT` halves the readings of one page in every way and shows how far the halves lie apart. How willing readers say they are to try it hardly differs between a clear page and an unclear one, so do not steer by it.

## What it cannot show

The readers are models. They read patiently, know the names of tools, and never get bored. A better score means that the page says something more plainly and earlier. It does not prove that more people will install Dalan. Before a claim about people, watch a few people.
