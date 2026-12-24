# One sitting: time the trial, record it, and prove that Muse looks for jobs by itself

About 45 minutes, of which about 15 are waiting. The times are estimates unless a line says otherwise: nobody has run
this with Muse yet. The trial's address closes after three hours, so do parts 1 to 3 in one go.

The order matters. The sign-in comes first so that nothing private gets into a take. The stopwatch runs on an untouched
trial. The text for Muse goes last: once it is pasted, Muse takes jobs on its own, and it could take the timed job or
the recorded one before you ask.

## Before the trial (about 8 minutes)

**This needs Dalan 0.9.115 or later.** The request names Muse, and an older trial refuses that name. The first command
below looks at the published version and stops with one line if it is too old.

| Do | Time | You should see |
|---|---|---|
| In your Dalan checkout on `main` or this branch: `bash .github/readme/record-muse/take.sh browser`. In the window that opens, sign in to Muse. Use this window for Muse all the way through. | 3 min | A Muse chat in a window with no address bar. |
| Close Muse's sidebar. Then `bash .github/readme/record-muse/take.sh preview`. | 2 min | `no private word found in the text`, and a picture at `~/.tmp/pair-preview.png`. **Open it.** No name, initials, photo or other chats. If there is one, set `RIGHT_CROP=x,y,width,height` to leave that part out, and preview again. |
| Export your own private words, for example `export PRIVATE_WORDS='yourname\|yourorganisation'`. | 1 min | Nothing. A take that shows one of them is thrown away. |
| Pick a Claude account that is not near its weekly limit (`export CLAUDE_CONFIG_DIR=...`). | 1 min | Claude Code starts without a notice about usage. A take with such a notice is thrown away. |
| Make sure no other Dalan is connected to Claude Code (`claude mcp list`). | 1 min | No `dalan` in the list. |

## 1. Time the trial as a new user (about 10 minutes)

| Do | Time | You should see |
|---|---|---|
| Open a spare terminal in a new empty folder. `python3 <checkout>/.github/readme/record-muse/stopwatch.py ~/.tmp/trial-times.json` | 1 min | `Press Enter in the same moment as the first command...` |
| In a second terminal type `npx @tnunamak/dalan try --public --route tunnl-gg-temporary --home ~/dalan-trial`. Press Enter in both at once. Type `y` at `Use this route?` | 1 min | The private link. The stopwatch prints `link printed` (26 s in a clean container). |
| Step 2, first way: in Muse, **Settings → Connectors → Add custom connector**, name `Dalan Trial`, paste the link, OAuth. **If there is no such button,** ask in a Muse chat: `Create a custom connector for a remote MCP server, with OAuth`, and give it the link. Compare the two codes; type `y`. | 3 min | The same code in the browser and the terminal. The stopwatch prints `Muse signed in`. |
| Paste the test job into a new Muse chat. Allow Dalan if Muse asks. When the report appears in the terminal, type `y`. | 3 min | `Recorded as accepted`. The stopwatch prints `first test job accepted`. |
| Step 3, from the same folder as the stopwatch: fetch the example, `claude mcp add`, `claude`, the sentence, then `Take the next Dalan job.` in Muse. | 5 min | The three tests pass. The stopwatch prints `three tests pass` and the total. |

**Take a screenshot of what you see in Muse when you add the connector,** whichever way works, and pass it on with the
times. The README describes that screen, and whoever wrote it has not seen it.

Note anything you had to guess: it is what a new user will trip on. Then close that Claude Code and, in the example
folder, `claude mcp remove dalan`. **Leave the trial's terminal running.**

Why `--route`: on a computer with Tailscale the trial would offer Tailscale's address. The README's picture should show
what a reader without Tailscale sees.

Claude Code may first try a job that changes files, be refused, and then send a job in text. That is expected.

## 2. Record (about 15 minutes, two or three takes)

| Do | Time | You should see |
|---|---|---|
| In the recording browser, open a **new** Muse chat with the connector on, and leave the cursor in the message box. | 1 min | An empty chat. |
| `bash .github/readme/record-muse/take.sh real` in your checkout. Touch nothing: the recorder types both lines. If it says `NOW type this to Muse`, type the line it shows and press Enter in the terminal. | 4 min per take (a rehearsal took 3½) | Claude Code's side is not on your screen. In Muse, `Take the next Dalan job.` appears and Muse works. At the end, a list of files. |
| Look at `muse-end.png`, `muse-phone-end.png` and both `-sheet.png` files. | 3 min | The request on the left, the line to Muse on the right, three passing tests. Nothing private. No `REHEARSAL` mark. **No line about a refused job in the end frame;** if there is one, record again. |

A take that says `void take:` and a reason is not usable; run it again with a new Muse chat.

## 3. Prove that Muse looks for jobs by itself (about 20 minutes, mostly waiting)

Dalan prints the text to paste (the trial's terminal does not show it):

```sh
DALAN_HOME=~/dalan-trial npx -y @tnunamak/dalan worker prompt hosted --for muse
```

It asks Muse for a task that looks for a job every 15 minutes, takes one job each time, and stays silent when there is
none. A similar text has worked in Muse; this exact one has not run there yet.

| Do | Time | You should see |
|---|---|---|
| Run that command and paste the text it prints into a new Muse chat, once. | 2 min | Muse confirms a recurring task and says when the first check runs. Note a permission it asks for, and where the setting is. |
| In a new folder with the example, connect Claude Code as in step 3, and ask: `Have Muse tell you with Dalan what checkout() in src/cart.js returns for an empty cart.` **Say nothing to Muse.** | 2 min | Claude Code sends the job and waits. |
| Wait. | up to 15 min | The answer arrives in Claude Code. `DALAN_HOME=~/dalan-trial npx -y @tnunamak/dalan jobs` shows the job `finished`. No message from you in Muse. |
| Tell Muse `Stop checking for Dalan jobs`. Check the Assistant icon → Upcoming. | 1 min | The task is gone. |

## Put things back (3 minutes)

Press Ctrl-C in the trial's terminal. `claude mcp remove dalan` in each folder where you added it. Delete the example
folders and `~/dalan-trial`, and remove the connector from Muse. The recording browser stays signed in, in
`~/.local/share/dalan-recording/browser`; delete that folder when the pictures are published.
