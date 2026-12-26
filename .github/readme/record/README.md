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

`muse.sh` records the terminal side of the same request with Muse. It needs a Dalan that Muse is already connected to, so it uses your own Dalan and sends one small job through it:

```sh
DALAN_HOME="$HOME/.local/share/dalan-service" .github/readme/record/muse.sh
```

Muse's own window is photographed by hand:

1. Open a new side chat in Muse, 540 points wide, and type "Take the next Dalan job." Do not send it yet.
2. Start `muse.sh`. Send the message in Muse as soon as the job is queued (`dalan jobs --json --worker NAME --status queued`). If Muse also looks for jobs by itself, start just after one of its checks, or the check takes the job.
3. Take a picture when Muse says that it takes the job, and one when it says that the tests pass, each in light and in dark colours. Cut off everything that does not belong to this job.
4. Save them in the work folder (`~/.tmp/muse-film`) as `muse/light/NAME.png` and `muse/dark/NAME.png`, 1080 by 1005 pixels, and write their order and seconds into `muse/order.json`: `[["asked", 1.1], ["passed", 1.4]]`.

Then draw: `muse-draw.sh ~/.tmp/muse-film`. It writes `muse.gif`, `muse-phone.gif`, their dark versions, and a still picture of each for readers who asked for less motion. The facts in `docs/demo.md` are written by hand. Look at every screen before you publish: Claude Code may show how much of your plan you have used.

| File | What it does |
|---|---|
| `demo.sh` | everything for the recording with opencode, in order |
| `muse.sh`, `muse-draw.sh` | the recording with Muse: the run, its pictures |
| `muse.html`, `muse.mjs` | draw the pictures with Muse |
| `stamp.py` | writes what a terminal prints, with the time |
| `cuts.py` | decides which waits play faster, and writes the facts |
| `render.html`, `render.mjs` | draw the pictures with opencode |
