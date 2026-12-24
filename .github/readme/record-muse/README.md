# Record Claude Code asking Muse for a fix

`take.sh` records one true run of the README's "Try it" as one picture: Claude Code in a terminal on the left, the Muse
chat in a browser on the right, one clock for both. It writes `muse.gif` (16:8) and `muse-phone.gif` (4:3, the two
windows stacked), each also as MP4, with its end frame and a sheet of eight moments.

[CHECKLIST.md](CHECKLIST.md) is the one sitting a person needs for the real take.

It needs **Dalan 0.9.115 or later**: the request is "npm test fails. Have Muse fix it with Dalan.", and an older trial
refuses the name. `take.sh` and `stopwatch.py` stop with one line on an older one.

## Rehearse

Needs Linux, tmux, ffmpeg, Node 24, Google Chrome, Claude Code signed in, and a Chromium that playwright downloaded (or
`CHROME`). With bubblewrap (`bwrap`), files show as owned by `you` and not by your account. Run `npm ci` in the checkout
once.

```sh
./take.sh rehearsal
```

It makes its own bridge in a private folder, a scripted stand-in ([`standin.mjs`](standin.mjs)) in place of Muse and a
plain page ([`standin-page.html`](standin-page.html)) in place of its chat, in a window you do not see. The project is
[`../example`](../example), the one "Try it" uses. It does not touch
your Dalan.

The stand-in cannot have Muse's sign-in address, so Dalan knows it only as "an agent that calls itself Muse", and Claude
Code may say so in a rehearsal.

To rehearse with a version that is not published, build it (`npm pack` in its checkout) and set `DALAN_SPEC` to the
file, with a `TOOL` folder that has no Dalan yet. It does use your Claude Code plan for one short session. A take takes about four minutes and needs about
250 MB; set `TOOL` to the `tool` folder of an earlier take to reuse the download.

## Record the real one

```sh
./take.sh browser   # once: sign in to Muse in the window that opens
./take.sh preview   # one picture of what a take would show: look for a name or a face
./take.sh real      # with the trial of CHECKLIST.md running and Muse connected to it
```

A real take sends one job through that trial, as your Claude Code would.

## What is real in a take

Both sides are recorded as they happen. The recorder types the sentence into Claude Code and `Take the next Dalan job.`
into the chat. Nothing is written into Muse's page, and nothing on the screen is edited. The picture differs from your
screen in these ways, all of them settings or visible in it:

- Waiting plays faster, with a label such as `sped up 5×`; the clock keeps real time.
- `npm test | sed -n 1,7p` stands for `npm test`: a failing run prints more than 50 lines, mostly stack traces.
- The end frame shows the request and the newest lines, with `⋯` where lines between them do not fit. On a phone it also
  leaves out the bottom of the chat page, where one types.
- Only the page of the browser is recorded: no address bar, tabs or profile picture.

Claude Code runs with these, which a new user does not have:

- its own settings are left out, and only the trial's Dalan is connected;
- it does not answer the `npm test` line by itself (`respondToBashCommands`). By default, Claude Code 2.1.358 reads the
  failing tests and fixes the code before you ask anyone;
- it may not list other jobs, and is told not to try: their titles could show;
- a call that runs past two minutes stays in front (`BACKGROUND_AFTER_MS`). By default Claude Code moves it to the
  background and ends its turn with a status line, which in a rehearsal was already out of date;
- no tips, no plugin offers.

## What makes a take void

Claude Code sent no job, the job did not finish, the tests do not pass afterwards, a test file was changed, Claude Code
started a helper of its own, a private name, address or path was on a screen, or (real takes) a notice about your account
was on a screen or the job was not Muse's, or a line about a refused job is in the end frame. Run it again. The check reads text only: look at the pictures for faces and
initials, and set `PRIVATE_WORDS` to add your own name and organisation.

## The stand-in mark

Every picture is stamped `REHEARSAL, STAND-IN, NOT MUSE` unless [`records.py`](records.py) finds all of this: the take
was started with `real`; one worker took the job once, with a sign-in that returns to `https://agent.meta.ai`; every page
the right window showed was on `muse.ai` or `meta.ai`; and no note of the worker says it is a stand-in. No setting removes
the stamp. This stops a mistake, not a person who sets out to fake a take.

## Time the setup

```sh
python3 stopwatch.py times.json   # in the folder where step 3 of "Try it" will be run
```

It prints the first command, with `--route tunnl-gg-temporary` so that a computer with Tailscale shows the same picture
as the README. Press Enter as you run it. It notes when the link is printed, Muse is signed in, the first test job is
accepted and the three tests pass.

## Change it

The sentence, the line to Muse, the titles, the picture lengths, the sizes and the addresses are in
[`settings.sh`](settings.sh). Set any of them in the environment. `TYPE_IN_BROWSER=0` lets a person type the line to Muse.
