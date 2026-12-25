# Record the README demo again

The demo is one real run, recorded in two terminals and drawn side by side. Record it again when Dalan or either agent looks different.

You need tmux, Python 3, ffmpeg, Node.js 24 or newer, Claude Code (signed in), opencode, and a Chromium for Playwright (`npx playwright install chromium`, or set `CHROME` to one you have). Then, from the repository:

```sh
.github/readme/record/demo.sh            # the newest release; or give a version
```

It takes two to three minutes. It installs that release in a scratch folder, starts a separate trial with the [example project](../example), lets opencode wait for jobs, types one sentence to Claude Code, and records until the answer is there. Your own Dalan is not touched.

A take is refused if a GIF lost pictures, if the tests do not pass at the end, if the tests themselves were changed, if no job sent a patch back, or if your user name, computer name or home folder was on a screen. Models vary, so a refused take is normal: run it again.

It writes `demo.gif`, `demo-phone.gif` and the facts in [docs/demo.md](../../../docs/demo.md). Before you publish, look through the numbered pictures in the folder it names, for private names and for a last screen that shows the result.

## The recording with Muse

`muse.sh` records the same request with Muse, on a Dalan that Muse is already connected to, so it does use your own Dalan and sends one small job through it:

```sh
DALAN_HOME="$HOME/.local/share/dalan-service" .github/readme/record/muse.sh
```

It writes `muse.gif` and `muse-phone.gif`. The facts in `docs/demo.md` are written by hand.

| File | What it does |
|---|---|
| `demo.sh` | everything for the recording with opencode, in order |
| `muse.sh`, `muse-view.sh`, `muse-draw.sh` | the recording with Muse: the run, its right window, its pictures |
| `stamp.py` | writes what a terminal prints, with the time |
| `cuts.py` | decides which waits play faster, and writes the facts |
| `render.html`, `render.mjs` | draw the pictures |
