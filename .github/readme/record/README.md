# Record the README demo again

The demo is one real run, recorded in two terminals and drawn side by side. Record it again when Dalan or either agent looks different.

You need tmux, Python 3, ffmpeg, Node.js 24 or newer, Claude Code (signed in), opencode, and a Chromium for Playwright (`npx playwright install chromium`, or set `CHROME` to one you have). Then, from the repository:

```sh
.github/readme/record/demo.sh            # the newest release; or give a version
```

It takes two to three minutes. It installs that release in a scratch folder, starts a separate trial with the [example project](../example), lets opencode wait for jobs, types one sentence to Claude Code, and records until the answer is there. Your own Dalan is not touched.

A take is refused if a GIF lost pictures, if the tests do not pass at the end, if the tests themselves were changed, if no job sent a patch back, or if your user name, computer name or home folder was on a screen. Models vary, so a refused take is normal: run it again.

It writes `demo.gif`, `demo-phone.gif` and the facts in [docs/demo.md](../../../docs/demo.md). Before you publish, look through the numbered pictures in the folder it names, for private names and for a last screen that shows the result.

## The recording with local and remote subagents

`feature.sh` records one normal request that Claude Code splits between local and remote subagents. It needs a Dalan with a remote worker that takes jobs by itself and may use the public repository you name:

```sh
DALAN_HOME="$HOME/.local/share/dalan-service" REPO=OWNER/NAME SHOW=WORKER .github/readme/record/feature.sh "Add a dark theme and CSV export, with tests."
```

Then draw it: `feature-draw.sh ~/.tmp/feature-film`. It writes `feature.gif`, `feature-phone.gif`, their dark versions, and a still picture of each for readers who asked for less motion. The facts in `docs/demo.md` are written by hand.

Use up the results of earlier runs first (`dalan accept REQUEST_ID`), or Claude Code may take one of them instead of doing the work. The request must not name Dalan or an agent. A take is refused if nothing changed, if the tests fail, or if a private name or another worker was on a screen.

| File | What it does |
|---|---|
| `demo.sh` | everything for the recording with opencode, in order |
| `feature.sh`, `feature-draw.sh` | the recording with local and remote subagents: the run, its pictures |
| `feature.html`, `feature.mjs` | draw its pictures |
| `stamp.py` | writes what a terminal prints, with the time |
| `cuts.py` | decides which waits play faster, and writes the facts |
| `render.html`, `render.mjs` | draw the pictures with opencode |

The pictures `muse*.gif` and `muse*.png` are from an older front page. The npm page of release 0.9.132 still loads them from the main branch, so delete them only after a newer release is out.
