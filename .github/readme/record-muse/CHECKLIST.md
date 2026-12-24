# One sitting: time the trial, record it, and prove that Muse looks for jobs by itself

An agent does the work. A person is needed for about 5 minutes (an estimate), on the computer or on a phone. The agent's
part takes about 45 minutes, up to 20 of them waiting. The trial's address closes after three hours, so do all of it in one go.

## For the person

1. Open the browser in the agent's thread. You see Muse. Click **Log in**, sign in with the account you choose, and solve a picture puzzle if one comes. Reply `signed in`.
2. If you see Muse ask to connect **Dalan Trial**, click the button that allows it or continues.
3. You see a page headed **Connect to Dalan** with a large code, and the same code in the agent's message. Same code: reply `yes`. Different: reply `no`. Do not run the command on the page.
4. If Muse asks whether it may use Dalan Trial, choose the answer that lasts (such as "always"), not "once".
5. That is all, unless the agent writes to you again. Muse stays signed in in this browser; ask the agent if you want to be signed out.

Nobody has seen Muse's screens for this yet, so its buttons may have other names.

## For the agent

Run the commands in this folder (`.github/readme/record-muse` of a checkout). The right half of the picture is a tab of
T3 Code's shared browser, profile `default`, which you drive with the `preview_*` tools. Never click **Log in** for the
person, and never name an account for them. Never touch the person's everyday Dalan, and never cancel a job there. In
Muse, do not remove, rename or edit any connector other than `Dalan Trial`.

A time marked "measured" was measured in a rehearsal with the stand-in, unless the line says otherwise. All other times
are estimates.

**If you have to stop halfway, at any step:** stop a recording that still runs (`preview_recording_stop`), then do all of
step 9. The recurring task and the pause of the everyday Dalan do not end by themselves.

### 0. Before (3 minutes)

1. The person's Muse account may also do jobs for their everyday Dalan. Wait until whoever runs that Dalan says
   **"Muse is held"**: new jobs for Muse wait there, and the running ones have finished.
   For whoever runs it: first let the running Muse jobs finish, then `dalan pause --reason "recording"`, and
   `dalan resume` at the end (not if it was paused before you came). Do not use `dalan break --worker muse` for this: any call from Muse ends that break,
   also the call that looks for jobs. A pause hands out no jobs to any agent.
2. Choose a Claude account that is not near its weekly limit (`CLAUDE_CONFIG_DIR=...` in step 6). A notice about usage
   on the screen voids a take.
3. Collect the words that must not show: the person's name and organisation. You add them as `PRIVATE_WORDS` in step 6.

### 1. Start the trial and the stopwatch (1 minute; the link came after 26 seconds, measured in a clean container)

```sh
tmux -L record new-session -d "python3 $PWD/stopwatch.py run $HOME/.tmp/record-muse/real/setup"
python3 ask.py next ~/.tmp/record-muse/real/setup
```

Repeat `ask.py next` after each step. A `QUESTION` waits for `python3 ask.py did ~/.tmp/record-muse/real/setup <answer>`.
Answer `y` to the question about the address.

If it says `END: stop: this recording needs Dalan 0.9.115 or later`, stop here and say so. If no line arrives, read
`~/.tmp/record-muse/real/setup/trial.log`.

### 2. Sign-in (the person, 2 minutes)

1. `preview_open` with `url: "https://muse.ai/"`, `profileId: "default"`. If Muse is already signed in, go to 3.
2. `python3 stopwatch.py waits ~/.tmp/record-muse/real/setup "sign in to Muse"`, then send the person line 1.
3. When they reply: `python3 stopwatch.py done ~/.tmp/record-muse/real/setup "sign in to Muse"`.
4. **Look before anything is recorded.** `preview_snapshot`: no private chat title, name, photo or address may be in the
   picture. Close the sidebar, or note the part to cut off (`RIGHT_CROP=x,y,width,height` in step 6), and look again.

### 3. Add the connector (you 3 minutes, the person 1 minute)

1. Find the screen that adds a custom connector. First way: Settings → Connectors → Add custom connector. If Muse has no
   such button, ask in a Muse chat: `Create a custom connector for a remote MCP server, with OAuth`.
2. Save a picture of that screen **before** you put the link in (`preview_snapshot` with `save: true`). The README
   describes this screen, and whoever wrote it has not seen it.
3. Name it `Dalan Trial`, paste the link from `~/.tmp/record-muse/real/setup/trial/resource-url`, choose OAuth. The link
   is a secret: put it in Muse and nowhere else, in no message and no report.
4. When Muse asks the person to allow it, and when the Dalan page with the code shows, run `stopwatch.py waits ... "allow
   the connector"` and send the person lines 2 and 3 with the code from `ask.py next` (`PERSON DECIDES`). Answer `y` only
   if the person said yes. Then `stopwatch.py done ... "allow the connector"`.

If the page says `Not accepting connections` or `Connection attempt unavailable`, the trial's window has closed: run
`python3 stopwatch.py stop ~/.tmp/record-muse/real/setup`, remove the `Dalan Trial` connector, and start step 1 again
with `real/setup2`.

### 4. The first test job (3 minutes)

1. `ask.py next` gives a line to type. Open a **new** Muse chat. If Muse lets you choose connectors for one chat, switch
   on only `Dalan Trial` and leave every other connector as it is. If it does not, write that down and go on; the empty
   queue of the everyday Dalan is then the protection.
2. Type the line and press Enter (`preview_act` `type`, then `press` `Enter`).
3. If Muse asks to use Dalan: `stopwatch.py waits ... "Muse asks"`, send the person line 4, then `done`.
4. When `ask.py next` says that the test job is done, read the report at the end of `setup/trial.log`. It must be the
   phrase that the line asked for. Answer `y`.

If Muse says that there is no job, it looked at another connector. Say so in your report.

### 5. A new chat for the take (1 minute)

Open a new Muse chat, set the connectors as in step 4, close the sidebar, and leave the cursor in the message box.

### 6. Record (5 minutes each take; measured: 4½ minutes)

Run this in the background:

```sh
REAL_HOME=$HOME/.tmp/record-muse/real/setup/trial PRIVATE_WORDS='name|organisation' bash take.sh real ~/.tmp/record-muse/real/take1
```

Then follow `python3 ask.py next ~/.tmp/record-muse/real/take1`. It asks, in this order: show the tab and take a
screenshot; start the recording; type `Take the next Dalan job.` in the tab; stop the recording. It types the sentence
into Claude Code itself. Answer each with `ask.py did`.

- `void take: <reason>`: fix what it names and run again with `take2`, in a new Muse chat.
- Look at `take1/out/muse-end.png`, `muse-phone-end.png` and both `-sheet.png` files. The request on the left, the line
  to Muse on the right, three passing tests, nothing private, no `REHEARSAL` mark, no line about a refused job.
- Then watch the whole film once (`muse.mp4` and `muse-phone.mp4`). The check for private words reads the pictures by
  machine and can miss small text, a photo or a chat title that appears late.
- **If any picture, or the chat, shows a job that is not from the trial:** stop the take (and the recording), delete the
  take's folder, the video named in `take1/video` and the screenshots you saved for it, and tell whoever holds Muse.

### 7. The times (1 minute)

```sh
python3 stopwatch.py use ~/.tmp/record-muse/real/setup ~/.tmp/record-muse/real/take1
python3 stopwatch.py report ~/.tmp/record-muse/real/setup
```

Keep `setup/times.json`. Give its line `Typed by an agent` together with the numbers.

### 8. Muse looks for jobs by itself (up to 20 minutes, mostly waiting; the person is not needed)

This comes last: once the text is pasted, Muse takes jobs on its own.

1. Print the text:

   ```sh
   env -i PATH="$PATH" HOME="$HOME" DALAN_HOME="$HOME/.tmp/record-muse/real/setup/trial" npx -y @tnunamak/dalan worker prompt hosted --for muse
   ```

2. In a new Muse chat, set up as in step 4, type the indented part, add the line `Use the connector named Dalan Trial for
   this.`, and press Enter. (The added line is there because the account may have two Dalan connectors. Say in your report
   that you added it.) Line breaks typed with `preview_act` do not send the message in a plain text box; check that Muse
   got the whole text. Muse should confirm a recurring task.
3. Send one job, in the background, and **say nothing more to Muse**:

   ```sh
   env -i PATH="$PATH" HOME="$HOME" DALAN_HOME="$HOME/.tmp/record-muse/real/setup/trial" npx -y @tnunamak/dalan submit --worker hosted --brief "Reply with exactly this phrase: looked by myself 4821." --wait
   ```

4. It works if the job finishes with that phrase within 16 minutes and you typed nothing in Muse meanwhile. If the job
   still waits, look at the chat and at Muse's list of tasks. A question there about permission goes to the person (line
   4); say that it was needed. Otherwise report that it did not work by itself.

### 9. Put things back (4 minutes)

1. Type `Stop checking for Dalan jobs` in Muse.
2. Open Muse's own list of tasks (perhaps the Assistant icon, then Upcoming). The recurring task must be gone. Save a
   picture for yourself.
3. Remove only the connector `Dalan Trial`. Save a picture for yourself. Publish neither picture.
4. `python3 stopwatch.py stop ~/.tmp/record-muse/real/setup`. The line `Credential revocation is unconfirmed` can
   appear: in a rehearsal the trial had already ended the sign-in itself when it got the same Ctrl-C.
5. Delete `real/setup/trial.log` and `real/setup/trial` (they hold the link). Close the tab you opened.
6. Tell whoever holds Muse **"done"**, so that Muse gets the everyday Dalan's jobs again.
