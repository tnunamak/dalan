# Record the README demo again

The demo is one real run, recorded in two terminals and drawn side by side. Record it again when Dalan or either agent looks different.

You need tmux, Python 3, ffmpeg, Node.js 24 or newer, Claude Code (signed in), opencode, and a Chromium for Playwright (`npx playwright install chromium`, or set `CHROME` to one you have). Then, from the repository:

```sh
.github/readme/record/demo.sh
```

opencode uses the model it picks itself. To choose one, set `AGENT_MODEL`, for example `AGENT_MODEL=opencode-go/glm-5.3-fast`. It starts without your own opencode settings.

It takes two to three minutes. It uses the newest release, starts a separate trial in an empty home folder with the [example project](../example), lets opencode wait for jobs, types one sentence to Claude Code, and records until the answer is there. Your own Dalan is not touched.

A take is refused if the command in its second window is not in the README word for word, if a GIF lost pictures, if the tests do not pass at the end, if the tests themselves were changed, if no job sent a patch back, or if your user name, computer name or home folder was on a screen. Models vary, so a refused take is normal: run it again.

It writes `demo.gif`, `demo-phone.gif` and the facts in [docs/demo.md](../../../docs/demo.md). Before you publish, look through the numbered pictures in the folder it names, for private names and for a last screen that shows the result.

| File | What it does |
|---|---|
| `demo.sh` | everything, in order |
| `stamp.py` | writes what a terminal prints, with the time |
| `cuts.py` | decides which waits play faster, and writes the facts |
| `render.html`, `render.mjs` | draw the pictures |
