# Record Claude Code asking Muse for a fix

`take.sh` records one true run of the README's "Try it" as one picture: Claude Code in a terminal on the left, the Muse
chat in a browser on the right, one clock for both. It writes `muse.gif` (16:8) and `muse-phone.gif` (4:3, the two
windows stacked), each also as MP4, with its end frame and a sheet of eight moments.

[CHECKLIST.md](CHECKLIST.md) is the sitting for the real take. A person is needed for about five minutes of it; an agent
does the rest.

It needs **Dalan 0.9.115 or later**: the request is "npm test fails. Have Muse fix it with Dalan.", and an older trial
refuses the name. `take.sh` and `stopwatch.py` stop with one line on an older one.

## Who does what

The left half is Claude Code in a private tmux session, which [`take.sh`](take.sh) types into. The right half is a tab of
T3 Code's shared browser, so that a person can sign in to Muse there from a computer or a phone. Only an agent can drive
that browser. `take.sh` and `stopwatch.py` therefore ask for what they need through [`ask.py`](ask.py):

```sh
python3 ask.py next FOLDER          # waits up to 45 s for the next note or question
python3 ask.py did FOLDER <answer>  # answers the question
```

[`frames.py`](frames.py) turns the browser's recording into pictures on the same clock as the terminal. It takes the
recording's start time from `preview_recording_start`; in four recordings the video began 0.10 to 0.16 s earlier than
that, and it corrects for 0.13 s.

## Rehearse

Needs Linux, tmux, ffmpeg, tesseract, Python with Pillow, Node 24, Claude Code signed in, T3 Code's shared browser, and a
Chromium that playwright downloaded (or `CHROME`). With bubblewrap (`bwrap`), files show as owned by `you` and not by
your account. Run `npm ci` in the checkout once. An agent starts it, in the background, with a folder that does not exist:

```sh
bash take.sh rehearsal ~/.tmp/record-muse/rehearsal1
python3 ask.py next ~/.tmp/record-muse/rehearsal1
```

It makes its own bridge in a private folder, a scripted stand-in ([`standin.mjs`](standin.mjs)) in place of Muse and a
plain page ([`standin-page.html`](standin-page.html)) in place of its chat, served on this computer only. The project is
[`../example`](../example), the one "Try it" uses. It does not touch your Dalan.

The stand-in cannot have Muse's sign-in address, so Dalan knows it only as "an agent that calls itself Muse", and Claude
Code may say so in a rehearsal.

To rehearse with a version that is not published, build it (`npm pack` in its checkout) and set `DALAN_SPEC` to the
file, with a `TOOL` folder that has no Dalan yet. It does use your Claude Code plan for one short session. A take takes
about four and a half minutes and needs about 250 MB; set `TOOL` to the `tool` folder of an earlier take to reuse the
download.

## Time the setup

```sh
tmux -L record new-session -d "python3 $PWD/stopwatch.py run FOLDER"   # starts `dalan try --public` and watches it
python3 ask.py next FOLDER
python3 stopwatch.py waits FOLDER "sign in"   # ... and `done FOLDER "sign in"` when the person has done it
python3 stopwatch.py use FOLDER TAKE_FOLDER   # adds the recorded take: from the sentence typed to the answer
python3 stopwatch.py report FOLDER
```

It takes the machine's moments from the trial's own output: the link is printed, Muse is signed in, the first test job is
accepted. The waits for the person are what the agent marks. The report says which part an agent typed. Approving the
connection stays the person's decision: the stopwatch passes their yes on.

To rehearse it without a public address or Muse, with a checkout of 0.9.115 or later in `DALAN_SOURCE`:

```sh
python3 stopwatch.py run FOLDER -- node standin-trial.mjs
```

## What is real in a take

Both sides are recorded as they happen. The recorder types the sentence into Claude Code, and the agent types `Take the
next Dalan job.` into the chat. Nothing is written into Muse's page, and nothing on the screen is edited. The picture differs from your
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

## Change it

The sentence, the line to Muse, the titles, the picture lengths, the sizes and the addresses are in
[`settings.sh`](settings.sh). Set any of them in the environment.
