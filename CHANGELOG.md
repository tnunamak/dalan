# Changelog

## 0.9.158

Follow what the installer says, and Claude Code hands out work by itself.

- **One way to connect Claude Code.** The last lines of `dalan service install` now name the same command as the README: `claude plugin install dalan --marketplace tnunamak/dalan`. Before, they named one that gives Claude Code Dalan's tools but not the habit of handing out work. Did you set up Dalan with that older line? Take the entry out with `claude mcp remove dalan`, then add the plugin.
- **`dalan doctor` says what to do, or that there is nothing to do.** On a healthy new installation it no longer reads like a list of faults. `dalan doctor --all` prints every single reading, as before. `--json` stays the same.
- **The worker's window agrees with itself.** When the agent's test program counted its results, the window shows that count, for example "803 passed", and no longer says that no tests were reported. It also names a job by what it asks for, not by the heading "Objective:".
- **Files that stayed behind are named exactly.** For example `lib/__pycache__/`, not the whole folder `lib/`.

The database keeps its number, 92. The list of tools that connected agents see stays the same.

## 0.9.157

The first day with Dalan goes better: when something is in the way, you read what it is and what to do.

- **The trial explains itself.** If its small example is not ready, the trial tries once more, and then says the real reason in words. The guide says what the trial needs, and how to stop after the first look.
- **GitHub problems have their own words.** When GitHub's hourly limit is used up, Dalan says so, and until when. When the GitHub sign-in on your computer has run out, it says that, and no longer calls it a wrong branch.
- **Two traps in the setup are gone.** `dalan service install` stops before it changes anything when another program uses the port. `dalan service update` without an installed service leaves nothing behind that would stop a later install.
- **You see when a cloud agent has stopped answering.** `dalan status` and the answer to a new job say since when, and which sentence to write in its app. Dalan then wakes it less often, and at once for a new job.
- **An agent that says "still working" keeps its job.** The same words again hold it for up to one lease (one hour, unless you changed it) after the last real work. Before, a worker with a silence limit lost it after that limit. Dalan tells the agent that the same words are no work.
- **A busy answer says that it is busy,** how many test runs may be active at once, and when to try again.
- **Connecting a second agent** has its own last step in the guide, and `dalan connect --help` begins with the three steps. One rule stands everywhere: the address is no secret, the code is.

The database keeps its number, 92. The list of tools that connected agents see stays the same.

## 0.9.156

You connect an agent with one address that holds no secret, and a short code.

- **One command: `dalan connect --worker NAME`.** It adds the worker while Dalan runs, and prints one address, `https://HOST/mcp`. Paste it into the agent's settings or into a chat. The agent opens a page with a short code. Type the code in the terminal, read which app asks, and type `yes`. This also works for an agent that takes an address only in its chat.
- **A second account of the same product** is the same command with another name. You can remove each one alone with `dalan connect revoke NAME`.
- **Connected agents stay connected.** Nothing changes for an agent that uses the private link. The new address answers only after you use the command for the first time. [What protects it](docs/design/ordinary-address.md).
- **From your phone.** `dalan connect agents on` lets your own agent on that computer pass on the code that you read on the page. It is off until you turn it on in a terminal. It works for a new worker only: Dalan refuses it for one that was connected before or has a repository. Turn it on only when you trust the agents that run as you.
- **When the time is over, the page says so** and names the command to run again.
- **The guides begin at the computer where Dalan runs,** before you open the other app.

The database keeps its number, 92. The list of tools that connected agents see stays the same.

## 0.9.155

A helper agent can no longer take all the memory of your computer.

- **On a Mac, the trial finishes with opencode 1 too.** opencode 1 installs a package of its own when it starts in a new home folder, and on a Mac that took more and more memory and never ended. In the trial it now leaves that out. Outside the trial, or when your project has an `.opencode` folder, use opencode 2 on a Mac.
- **Dalan stops a job that takes too much memory,** with every agent. It counts the agent and everything that it started. It stops them when they hold more than half of the computer's memory while the computer is running out, or more than the computer has. Whoever sent the job reads how much it was. A big build on a computer with room goes on.
- **Clearer guides.** One says that it is your choice whether Codex hands out work by itself, and the check for systemd no longer stops in a pager.

The database keeps its number, 92. The list of tools that connected agents see stays the same.

## 0.9.154

Somebody who starts from the README or from `npx @tnunamak/dalan try` now learns in time what they need and what they must do themselves.

- **ChatGPT waits for your word, and Dalan says so at once.** When nothing shows that a worker looks for jobs, your coding agent is asked to tell you so as soon as it has sent the job, with the words to say. The README says it too.
- **The right advice for a cloud agent.** That line names "Take the next Dalan job." first. `dalan worker run` is only for an agent on your own computer.
- **What you need, before you install.** The README names the Tailscale account, its app and `sudo`, and where to look whether your ChatGPT account can add a connector. It also says how to repair npm's permissions error, and gives the steps for Codex CLI.
- **The guide gives the command for ChatGPT under each one for Muse,** and says when to skip the second Dalan plugin.
- **The trial fits Codex CLI.** It gives the line that lets Codex send the jobs, and says how to get opencode to do them.
- **From the example to your own project.** The trial says that Claude Code needs its line again in each folder. At the end it says what stays behind and how to remove it, and its last link starts at the install. Closing its terminal window now stops it the way Ctrl-C does.
- **A trial that cannot start names the error** before the details of the crash.
- **When the trial is gone, the other terminal says so.** It tells you to start the trial again, not that nobody approved the sign-in. And before the trial asks whether an answer is right, it shows what the job asked for.
- **On a Mac, use opencode 2.** opencode 1 may not finish its job there and can use many gigabytes of memory; the guides now say so.
- **A helper agent leaves the main agent's results alone.** In Claude Code, the line about waiting results tells a subagent to leave them to the agent that started it.
- **No second call for a job that was cancelled.** An agent that waits for several jobs is now told to read a cancelled one too.

The database keeps its number, 92. The list of tools that connected agents see stays the same.

## 0.9.153

Connecting a cloud agent now leads all the way to your first change, and the agent that gave away the work hears of more things by itself.

- **From the install to the first change.** [One guide](docs/whole-repositories.md) leads from the public address to a patch with the output of its tests. It says what to do when the ten minutes for the sign-in run out, which name to give the connector, how to see who has the job, and how to read a patch before you apply it.
- **Your agent hears when nobody took the job.** When a job ends because no agent began it in time, the T3 Code thread that sent it is told after two minutes instead of the next day.
- **Your agent hears of waiting results during long work.** Each answer of a Dalan tool names results and questions that have waited ten minutes, also with the Dalan plugin.
- **A remote agent learns how to ask.** When it only writes "QUESTION:" or "BLOCKED:" in a progress note, Dalan tells it that this calls nobody, and how to ask so that your agent is called.
- **A new approval without removing the address.** If the terms of your public address change, `dalan service open-address` shows them and asks you again. Until now you had to remove the address first. If the provider is signed in to another account, Dalan says so and asks you to switch back.
- **Gozar 0.10.1.** Your public address and your approval stay as they are.
- **Dalan shows what is really so.** An old question no longer offers an answer command that cannot work. A reply that you took back no longer reaches the remote agent as an answer. An address that Dalan cannot reach for some minutes is no longer shown as open. `dalan service go-back` names the version that runs now. A remote agent is not called for a job that it already has.

The database keeps its number, 92. The list of tools that connected agents see stays the same.

## 0.9.152

A remote agent now reaches the coding agent that gave it the work, as a local helper does: with its result, its question and a note about its job, also while your agent rests.

- **Your agent goes on by itself.** When a job is finished, or the remote agent asks something, Dalan starts a turn in the session that sent the job: in Claude Code, Codex, OpenCode and T3 Code. While your agent works, it hears of it in between. Claude Code and OpenCode also go on when you closed the session. Other clients hear of it with their next answer from Dalan. [What each client can do](docs/features/messaging.md#when-your-agent-hears-of-it)
- **Only after your yes.** Setup asks once whether Dalan may start a resting agent. If you have Dalan already, nothing changes until you run `dalan wake on`. Each start uses your own plan. Results, questions and notes about a job start one agent at most 20 times a day, and all agents 100 times. `dalan wake off` ends it.
- **Tell your coding agent something from a chat.** Say to ChatGPT, Muse or another connected agent: "Tell my coding agent that the release can wait until Monday." The message goes to the agent that you used last, if Dalan knows which one that is. If not, it waits on your own list and is named in each of them. `dalan messages` shows who gets it and what waits, and `dalan messages to here` chooses one. In T3 Code, choose the thread once. Your agent can answer.
- **The remote agent hears the truth.** It learns whether your agent was called, or why the message waits. Dalan never says that a message was read, because it cannot know that.
- **Copies of repositories take a limited space.** Above 8 GiB, Dalan removes the ones that were not used for the longest time. It keeps those that are in use or were used just now.

**If you have connected an agent already:** refresh the Dalan connector there once, so that it sees the new description of `notify_owner` and can name the job that a note is about. Without that, everything else works. Because this description changed, an update by the timer waits until you run `dalan service update --yes` yourself. If you use the Dalan plugin in Claude Code or Codex, run `dalan status`: it shows the changed start settings and the command to accept them.

The database keeps its number, 92.

## 0.9.151

Sending a job for a private repository no longer opens a password window on your desktop, and Codex goes on by itself when a remote agent has finished.

- **No more window that asks for your GitHub user name.** On a Linux desktop, sending a job for a private repository could open one, although you were signed in, and Dalan then said that it could not find the repository. Now it uses the GitHub sign-in that you already have. If there is none, it says so in words and names the command to sign in.
- **Codex goes on by itself.** Codex can hand work to a remote agent and end its turn. When the work is finished, or the other agent has a question, your open Codex session goes on without you. Each message uses one turn of your own Codex plan; jobs that stop together share one. It needs a Codex with the command `codex queue`. If you use the Dalan plugin in Codex already, accept its changed start settings once: [the steps](docs/clients/codex-cli.md#continue-when-a-job-stops).
- **The guide and the help are corrected.** They now say which jobs run commands on your computer, when a change is not tested there, which workers cannot ask questions, and that you save your trial results and stop the trial before you install.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.150

Connecting an agent in the cloud says in plain words what you need, and leads you there step by step.

- **The installer explains the web address first.** An agent in the cloud reaches Dalan through a public web address. Before, `dalan service install` went straight into technical text, and `n` ended with an error. Now it says what the address gives you, what it costs, what it needs and who can read the traffic, and asks before the first step. If you answer `n`, or if there is no terminal, it changes nothing and prints the other ways.
- **Each step says what to do.** You read one short instruction, with the provider's details below it. When you have finished a step and type `y`, the installer goes on; before, it stopped with an error. When a step does not finish, it shows the state and the provider's advice.
- **The guide has all steps on one page.** [Use Dalan on whole repositories](docs/whole-repositories.md) says beforehand which account you need, how to add the link to Muse or ChatGPT, what to do when the sign-in time is over, and where to read the change and the tests. It also has a ready command for an address that you already have.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.149

A worker on your own computer can run your project's tests, and a change that nobody tested says so.

- **Claude Code as a worker can now run the tests.** The command that Dalan printed for it let it change files, but every test was refused, because nobody was there to say yes. The new command lets it run commands without asking: `claude -p --allowedTools Bash --permission-mode acceptEdits`. It can then run any command on your computer as you, and Dalan tells you so before you start it.
- **An installed worker keeps its command until you change it.** To let it run tests, stop it with Ctrl-C and start it again with `dalan worker run NAME -- claude -p --allowedTools Bash --permission-mode acceptEdits`. When you start the old command, Dalan shows you the new one. For opencode nothing changes.
- **Every agent that Dalan starts to change code is asked to run the tests,** and to say which it ran and what came out, or why it ran none.
- **A change without a test says so in plain words.** Your agent now reads that Dalan has no test result for the change, which commands the worker says it ran, and that it should run the tests when it joins the change. Before, it read only `Tests: not run (host_execution_not_used)`. Messages that Dalan sends into a T3 Code thread, or to wake an ended session, keep those short words.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.148

Agents plan better who does what, more repositories can have their changes tested, and an update no longer interrupts anybody.

- **Agents decide whether to split a task.** Until now they were told to cut every big task into parts and send them all at once, also when that was slower. Now they learn what a remote worker is good at, what handing on a part costs, and when one agent should keep the whole task. At the start of a session, Claude Code also hears which workers take only one job at a time.
- **Codex can hand out work by itself.** Codex does that only when you allow it, so `dalan service plugins on` and the Codex guide now show one line for your own `AGENTS.md`. Dalan never adds it for you.
- **JavaScript projects without a lock file can be tested.** `dalan checks enable` used to refuse them, although most small libraries have none. It now installs what `package.json` names.
- **Python projects get pytest,** also when they name it only for tox or in a `dev` group. Before, their jobs came back with a failed test.
- **You learn at once if a test can work.** `dalan checks enable` now runs the tests once on your unchanged code. When they fail there already, it says so, because every job would come back as failed.
- **A wait goes on through a restart.** When Dalan restarted, for example for an update, `dalan wait` and the `dalan_wait` tool gave up, and an agent could start doing the same work again. Now they wait for Dalan to come back.
- **The Claude Code plugin from GitHub gets updates.** It always carried the same version number, so Claude Code never offered a newer one. To get this version: `claude plugin marketplace update dalan`, then `claude plugin update dalan@dalan`.
- **An update names the way out** when a worker was added since the last restart: restart the service first.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.147

Half-finished work is called half-finished, and two dead ends are gone.

- **A job that came back in part says so at the top.** When a worker's report opens by calling itself a partial patch, `dalan get` says the job came back in part and shows the patch as one to review before applying, instead of looking finished. Workers are told that "completed" means everything you asked for.
- **A very large repository that can't be sent whole now gets a useful answer.** Dalan asks you to name the files or folders the job needs, instead of telling you to remove one path.
- **A worker gets back a place that an old cancelled job kept.** For some jobs, `dalan retire decide` said that the place would come free by itself, but it never did. Now your decision frees it.

## 0.9.146

An agent can hand out a big task in parts, and each change that comes back can be tested.

- **A big task goes out in parts.** Agents are told to cut a big task into parts that can run at the same time, send them all at once and join the results.
- **One wait for several jobs.** `dalan wait ID ID` waits for up to 20 jobs side by side and comes back early when one of them has a question. The `dalan_wait` tool does the same with `request_ids`.
- **Tests on your computer run side by side,** as far as memory and processor allow. Before, one ran at a time, and a job that waited two minutes for its turn got a failed test. Now a test that finds no place counts as not run.
- **A long test keeps its result.** When a test on your computer ended after the worker's time limit, its result was thrown away. Now the running test holds the job until it ends. When its install step fails, or it never gets a free place, the job says so, and the worker still has the job.
- **Dalan says when a job will come back untested** because it was sent with `--execution worker` or `none`, although your computer has a test for the repository.
- **Threads in T3 that your agents started can be started again when a result arrives,** and your own are left alone: `dalan wake threads only add created-by:agent`.
- **pnpm works in more cloud workspaces.** Dalan tells the worker where pnpm needs a folder that it may write to.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.145

The screens for your jobs say plainly what waits, where a change goes and what to type next.

- **Status starts with what to do next.** It also names a job that only one worker may take and that waits much longer than this worker usually needs, with the safe way to send it to another one. Time in which Dalan was away or the worker had no free place doesn't count.
- **You see where a change goes.** `dalan get` names the repository and branch that a change was made for. `dalan apply` names the branch in your folder, and tells you when the folder belongs to another repository than the job.
- **A failed or blocked job shows the way on.** When it left no change to look at, `dalan get` names the command for another try and how to close it. In the inbox it is now called failed, not finished.
- **The inbox is honest when it is incomplete.** It no longer says "inbox empty" when there are more results than it looked at, and names the command that shows them. On a narrow terminal every entry stays readable, with its command on a line of its own.
- **Results that you have read stay read.** A new agent session was told every day about results "never read", also about those that somebody had opened. Now it hears only of the others.
- **A command stopped by its memory limit says so.** A worker that ran such a command on your computer used to see only an exit code.
- **A returned job shows how long it waited and worked,** and the tokens when the worker reported them. For a follow-up, Dalan says whether the earlier result was carried along.
- **A mistyped option of `dalan submit` or `dalan wait` gets a suggestion.**

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.144

Updates get through on slow computers, and a check that ran with files held back tells you its real result.

- **An update has more time on a slow disk.** Trying the new version on a copy of your data used up the time for the whole update. Now the preparation, with that trial, has up to 15 minutes while your jobs keep running, and the switch can have another 15. A trial that hangs ends by itself, says at which step, and can be tried again. If daily updates are on, run `dalan service auto-update on` once to give an older timer the new limits.
- **A check that ran tells you its result.** When files had been held back from a check, Dalan said "not run", even when all tests had run. Now you see the exit code and which files were held back. Such a run still never counts as a full pass.
- **More projects can run their checks.** pnpm projects that patch a package get their dependencies. Tests that ask who is running them get a made-up user instead of a crash. When an install step needs the network, the result says where the download belongs.
- **The plugin for Claude Code and Codex can follow Dalan's updates.** Run `dalan service plugins on` and register the printed folder once. A new hook, tool or permission waits for your yes, and Dalan never changes your client's settings. `dalan service plugins off` ends it.
- **T3 Code reminds you of results that nobody has read.** When the thread that sent the job runs again, Dalan can name each such result there once, with the command that shows it.
- **Commands that you lend to a worker can be closed in.** On Linux with bubblewrap you can hide your home folder from such a command and turn its network off. If Dalan can't enforce that, the command doesn't start.
- **A backup with saved tools can be restored.** Saving a tool for your workers used to make every later backup fit for reading only. Before a restore, the preview now also counts the jobs that wait for another job.
- **Going back is more exact.** It allows only the changes that Dalan saw in the trial, so permissions that you took back stay taken back. A damaged plugin folder no longer stops an update or the way back.
- **Explanations and messages don't get lost.** The reason that a worker gave stays when the job runs out of time afterwards. A follow-up that was refused keeps its text, so you can send it again. A worker sees new messages first, and older unread ones get their turn.
- **A waiting follow-up no longer stops automatic draft pull requests.** While one job waited for another, Dalan opened no drafts for any finished job.
- **Small repairs.** Dalan waits until an interrupted preparation has really stopped before it starts another one, and frees the worker's place by itself afterwards. Repeating a patch or an answer whose reply was lost gets a true answer. Dalan's automatic progress notes are marked as Dalan's. When T3 Code can't send a build from your checkout, the message shows how to ask for one of a published commit.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.143

Work that you hand over in the newest T3 Code arrives as what it is, and "always" at a held job saves you the next question.

- **Tasks from the newest T3 Code arrive right again.** Since its nightly version of 27 December, T3 Code wraps a task in another order. Dalan then refused a task that names a repository to read, didn't recognise one that asks for a change, and sent T3's own rules to the worker with every task. Now the worker gets your task and nothing else. If T3 Code changes the order once more, Dalan refuses the task and says why.
- **You can say "always" when a job is held.** A job waits when its worker may not read the repository it names. Until now you could approve only that one job. Now you can also answer `always`, and all later jobs of that worker may read that repository. Enter alone still approves nothing. The question shows the command that takes it back.
- **A corrected job keeps its repository.** After `dalan correct ID --brief "..."` the new job arrived without its code. It now works on the same repository, commit and paths. If the first job was allowed to change files, say so again with `--change`.
- **A change that a worker attaches as a file arrives whole.** Renamed files, pictures, empty files, names like "é", changes of more than 256 KiB and one file for each commit used to get lost, while the job looked finished. Dalan takes up to 8 MiB now, and the worker hears the reason when it can't take a file.
- **Downloads of large repositories hold out.** A big update of a repository goes on after a cut connection instead of starting again at zero. A repository with several hundred thousand files is no longer called unreadable. A job from T3 Code waits for the first download by itself. When a download fails, the message says what is wrong.
- **After a failed update, Dalan is back sooner.** It puts back only the files that the update changed, instead of copying all of them again.
- **Ctrl-C during `dalan apply` no longer leaves half a change.** The command finishes writing or puts every file back. If a file can't be put back, it names the file and the command that restores it.
- **Agents can read long answers.** A long status or list used to be cut in the middle, and an agent couldn't read it. A long report now shows its beginning and says how long it is.
- **Read results are no longer called waiting.** After sending a job, your agent was reminded of results that you had already read or whose job you had deleted.
- **Small repairs.** A job can be sent again after a full disk cut its first try. A made-up job number gets a clear answer. An answer about a job always shows its number. `dalan status` counts waiting jobs in one way, and a message that waits gives the true reason. A first download that is still running no longer sets off an alarm.

The database keeps its number, 92. The list of tools that workers see stays the same.

## 0.9.142

An update no longer keeps Dalan offline while it copies, and a result that nobody read comes back.

- **An update no longer keeps Dalan offline while it copies.** It stopped Dalan first and then copied all its files, which took many minutes after a hundred thousand jobs. Now it copies while Dalan runs. In the pause it copies only what has changed since. When the time isn't enough for the update and for the way back, it stops before the pause, and Dalan keeps running. `dalan service update` still starts your old version's updater this one time. If you have sent tens of thousands of jobs, that can keep Dalan offline for minutes and then give up. Start the new updater instead: `DALAN_NO_FOLLOW=1 npx -y @tnunamak/dalan@0.9.142 service update --yes`. If daily updates are on, do this before the next one.
- **A result that nobody has read comes back.** After a day the thread that sent the job gets one more message with everything it hasn't read, if you have turned messages on (`dalan wake threads on`). After two days the result is named in a message to the thread that gets the notes of your workers: one message a day at most, and each result once.
- **One number for unread results.** `dalan status`, `dalan inbox` and the tools of your agents now say the same, for example "56 finished results not read, the oldest 6 days, 3 more than yesterday". They used to count in three ways.
- **Dalan no longer files a result away after a week,** and never deletes the patch that it stored with a result because of its age when nobody has read it. Results from before jobs named their reader keep their old rule.
- **Commits in one patch file count as the patch.** A worker that attached its work as a `git format-patch` file was answered with "No patch came with this result". Now Dalan takes the change from it, so you can apply it or open a pull request as usual. When no patch came, the message names the files that did.
- **No more alarm about a worker that is at work.** Dalan warned that a job had missed its start, although the worker had already written about it several times. Now a second, different note counts as the start.
- **The second program that waits for a job hears of a question at once** when the first one has stopped waiting. It could take up to half an hour.
- **Clearer words during a long first download.** A preview no longer says that a job will be sent.
- **Small repairs.** The inbox no longer shows "undefined" for a waiting job that Dalan ended. A wrong `ALERT_LEAD_MS` no longer turns off the warning before a subscription ends. The daily self-check looks at the certificate on the port that your address names.

## 0.9.141

The first job on a large repository works on a slow connection too, and the inbox opens at once.

- **The first download of a repository goes on where it stopped.** A download that was cut off or took longer than two minutes was thrown away, and the next try began from nothing. Now it continues, and `dalan submit` waits and says how far it is. The first download of a small repository takes a little longer than before.
- **`dalan inbox` answers in about a quarter of a second.** In an agent session on a computer that has sent many thousands of jobs, it took one to two seconds. It no longer counts unread results older than its time window; it says that there may be some and names the command that lists them.
- **The first `dalan status` after a start comes sooner.** With 50,000 old jobs it takes a little over one second instead of more than four.
- **A job that waits for another one can be sent from Claude Code like any other.** `dalan submit --after` was refused there with `consumer_unreachable`.
- **One alert for each worker that has stopped reading its messages.** You got one for every single message.
- **The guides say what Dalan really does.** The getting-started guide answers what a first user ran into, and thirty other points are corrected.
- **`dalan service open-address` names the right next step in two rare cases.**

## 0.9.140

Dalan stays quick when it has many old jobs, and a job that waits for another one is safer.

- **The inbox and the count of what you used open faster after many jobs.** With 100,000 old jobs, `dalan inbox --all` takes 1.9 seconds instead of 2.3, and the count for the last 30 days takes a quarter of the time.
- **A waiting job stays when Dalan can't read its stored text for a moment.** Dalan ended such a job and its text was gone. Now the job waits, Dalan tries again with growing pauses, and you are told.
- **When a waiting job can't start, the message says why.** It named only a short code. Now it also gives the reason in the words of the refusal.

## 0.9.139

A paused trial starts again, and `dalan status` fits on one screen.

- **`dalan status` fits on one screen again.** Agents that work, have waiting jobs or were seen in the last day have a line each; the others share one. Messages that an agent has not read are counted for each agent, no longer listed one by one. `dalan status --all` shows everything, now also every unread message.
- **Dalan's advice says `dalan` again, not a long path.** With an installed service, every command that Dalan told you to run began with `node` and a path of its own.
- **The guides say at the start that jobs on a repository need Python 3.8 or newer.**
- **A trial that you closed while it was paused starts again.** `dalan try` stopped at once with "bridge paused", and `dalan resume` could not help, because it needs a running Dalan. Now the trial starts, says that Dalan is paused, why and until when, and goes on when the pause ends or you end it.
- **One damaged time in Dalan's records no longer stops its count of late jobs.** It stopped the count for all agents, without a word. Now it costs at most the notice about that one job, and any other fault touches only the agent it belongs to.
- **A chained job that can't start holds up nobody, and says why.** When Dalan refused its start for now, it was tried twice a second and every chained job behind it stood still. Now it waits a little longer each time, up to five minutes; `dalan get` shows the reason and the next try, and you are told once.
- **A chained job is no longer lost because its start is refused just then.** When T3 was closed, Dalan was full or the computer had just restarted, the job was cancelled at the moment of its start, and its text was gone. Now it waits and tries again, and you are told. It is cancelled only when the job itself must be changed or its chat is gone.
- **A result that can't be made ready for its chat no longer tries every minute for ever in silence.** The first tries follow within seconds, as always. After about a minute the pauses grow, up to five minutes, you are told once, and the result stays in your inbox.
- **What a cut-off download left behind goes after a day.** It stayed for ever when no job used that repository again, and kept Dalan's copy of the repository on the disk too.
- **One wait gives one alert.** With the setting `dot_liveness_ladder` on, two alerts could tell you about the same waiting job.
- **`dalan status` says when the connection to an agent is lost.** With `--all` its line says so; `--json` gives `connection_lost` as the reason why its free places are unknown.

## 0.9.138

Your computer can tell you when a result is ready, and Dalan keeps its own folder small.

- **Your computer can tell you that a result is ready, also when your coding agent is closed.** Turn it on with `dalan desktop-notices on`. You then get a notice such as "Dalan: 3 results ready. Run `dalan inbox`." Results that arrive within a minute come as one notice. It names no job and sends nothing over the network. It works on Linux with `notify-send` and on macOS, and it is off until you turn it on.
- **An update that fails goes back by itself.** When a new version started but failed its health check, Dalan said that your data was newer and left you with the faulty version, although nobody had done any work. Now the new version writes nothing until it is confirmed, so the old one comes back with your jobs as they were. Real new work still stops the way back.
- **A power cut right after an update no longer keeps Dalan from starting.** The saved copy and the new version's folder are now safely on the disk before Dalan switches over.
- **`dalan inbox --all` lists every unread message from your agents.** Before, only the newest 20 were shown, and no command listed the older ones.
- **You are told once when a job that changes code goes on three times without a new patch or file.** The message says when its last note was saved. Dalan does not stop the job for this.
- **`dalan steward status` says why a repair of your pull request is still waiting.** Before, it only said that it was waiting.
- **A repair that the worker may not do any more asks for you.** After you took a repository away from a worker, Dalan tried to send the repair every hour and said nothing. Now the list shows the reason, and after three refusals it says that it needs you.
- **An agent's patch is no longer refused because one line of Git's own is missing.** A plain diff without the line `diff --git` was refused, and the finished work could come back empty. Dalan now adds the line and then checks the patch like any other.
- **An old message to an agent no longer stays out of its sight while new ones keep coming.** An agent sees the newest 50 unread messages; when there are more, the last place now shows the oldest one.
- **Dalan's own folder stops growing.** Dalan keeps a copy of each repository that your agents work on, and removes it after a week without use. One damaged job folder stopped that for all copies, without a word. Now it stops nothing, and `dalan status` names such a folder. Dalan also packs a copy that many jobs have scattered; two such copies shrank from 1,044 MB to 188 MB. And a finished job's folder no longer stays for ever because its check never got an answer: it goes after a week.
- **A result without the patch you asked for says so.** When a job that hands in only a patch ended without one, the message read "No pull request: patch only was asked for", as if the patch were there. Now it says that no patch came.
- **A result for a chat that is gone says so.** When a result waits for a chat that you archived or settled, or whose session can't be checked any more, `dalan inbox` promised for ever that it would still be sent. Now it says why it was not sent, and the result stays there unread.
- **An agent that writes often reaches you within the hour, not the next day.** Its first six messages of a day still arrive at once. The seventh was held for up to a day, also when it was urgent; now the first message in an hour always arrives at once, and only the others of that hour arrive together. An answer to a message of yours takes no place. `agent_messages_per_day` in `limits.json` changes the number, with who set it and why, and `dalan status` shows that while a message waits.
- **The warning about a held-back file now says when it is a link,** and how to get the tests on your computer back.
- **One alert when jobs wait too long, not six.** You get one for each agent, and only when a job has waited longer than is usual for that agent; it names the late jobs. When Dalan can no longer wake the agent, the same alert says so and what to do. The time is learned from the agent's last two weeks: at least your pickup limit, and at most two hours unless that limit is longer. An agent that took fewer than 20 jobs in that time gets your pickup limit itself. `worker_pickup_alert_ms` sets it by hand, and `dalan status --json` shows it.
- **An agent that works without Dalan's checks is no longer reported as not started** once it has saved a note about its work.
- **An agent that may only read is no longer asked to hand in a change.**
- **A job that rightly ended without a change no longer reads like a fault.** Dalan now says plainly that no patch came with the result, and that nothing is missing if no change was needed.
- **An agent whose test record is refused is told what is wrong.** It got only a code and left its tests out. Now it reads what is wrong, and for a badly formed record also that it can send the same result without that part.
- **`dalan status` still lists your grouped alerts when the record of one group is damaged.**

## 0.9.137

Jobs that wait for something start when it happens, and an agent always sees your newest message.

- **A job that you chained behind another one no longer waits for ever.** That could happen when the first job was cancelled before an agent had taken it. One chained job that cannot start also no longer holds back the others.
- **A chained job sent again with other content is refused.** Before, Dalan could run the old text without a word. Now it compares every part of the job. To change a waiting job, cancel it and send it under a new ID.
- **A session that was busy when its result came is woken when it is free,** within the 15 minutes in which the wake is valid. Nothing is sent for a result that you have already read or decided.
- **An agent's work is kept when you decline its question.** The job could be closed while the agent was still working on it.
- **An agent always sees your newest message.** With more than 50 unread messages it got only the 50 oldest. Now it gets the newest first, and a message that you send again with the same words counts as new. The older ones are counted and come into view as it reads.

## 0.9.136

What an agent writes to you reaches your chat also on a day with many alerts.

- **A day full of alerts no longer holds back what an agent writes to you.** Alerts and messages shared one number of 50 in 24 hours. When alerts had used it up, a message was saved in your inbox but came to your chat hours later. Now alerts and messages are counted apart; each agent still gets six messages a day through, all together 40. A message that 0.9.135 held back for this reason goes out soon after the new version starts, if none of these numbers is used up. A total that you set yourself with `dalan wake policy --max-attention-per-owner-24h` still counts both together.
- **A damaged record no longer silences an alert for good.** When the stored record of a group of alerts could not be read, an alert that belonged to it could stay silent for ever. Old records of alerts that can be read are now also cleared away, a few at a time.

## 0.9.135

Your agents can write to you at any time and no message is lost, alerts of the same kind arrive together, and a job that only ran out of time goes on.

- **An agent can write to you at any time, and no message is lost.** It needs no job and no special right for it. Dalan saves the message first and then brings it to your thread; what cannot be brought now goes out later. `dalan inbox` lists the newest 20 messages that you have not read and says how many older ones there are, and `dalan tell --reply ID "TEXT"` answers it. Before, an agent without a job could not reach you, and a message over the day's number was gone. To get these messages in a thread of their own, set `worker_notes_thread_id` in `limits.json`.
- **An alert that was held back by the daily limit is still true when it arrives.** Dalan could tell you a day late that jobs were waiting for an agent, although they had ended long before. It now looks again before it sends: it says nothing when no job waits any more, and otherwise names only those that still do. An agent that builds on its own machine is no longer reported as not started after it has saved its first progress.
- **A repair no longer comes back empty only because your computer cannot run its tests.** The agent is now told what to do then: run the tests on its own computer if it has one, hand in the change anyway, and say what was not tested.
- **Alerts of the same kind arrive together.** The first one comes at once, as before. Those of the next ten minutes come in one message that lists up to twenty of them. Before, ten jobs that stood still for the same reason were ten messages.
- **You hear about a message that a remote agent does not read.** When it has waited for half an hour and the agent has asked for work since, you get one alert with its first words. Before, only `dalan status` showed it.
- **The advice after a held-back patch now works.** When Dalan holds back a worker's patch because it seems to hold a password, it says to ask for a correction. That correction was refused, and you had to send the whole job again. Now the worker gets it, once for each job. A patch that you can apply is still protected from being replaced.
- **A draft pull request that Dalan did not test shows fewer commands in full.** The others are counted, as before.
- **A repair that Dalan could not send because too many jobs were open is tried again for up to a day.** After three tries it gave up and asked you to look. Any other refusal still ends after three tries. An unclear refusal now counts too, once Dalan knows that the job never arrived; before, Dalan tried every hour without end and told nobody.
- **An agent that asks for several jobs at once is told when a full disk holds a build job back,** and what to do. If the disk filled up in that moment, the answer gave no reason.
- **Checking a backup no longer writes a copy of the big tables to the disk first.** On a database of 486 MB that was about 630 MB each time.
- **A build that only ran out of time goes on, and an agent's reason for stopping is not lost.** An agent often ended such a job as blocked, and you had to send it again. Now Dalan keeps the reason and asks once more: the agent names what is missing, or it saves its state and goes on in its next turn. If it does not answer, its first reason is the result.
- **An agent that really works keeps its job through several restarts of Dalan.** The time that Dalan was away was given back only up to one limit for the whole job, so a long job could be taken away in the middle of its work. Now each real step of work starts that limit again. An agent that is silent still loses the job after the same time.
- **You see when a remote agent asks for jobs and takes none.** When it calls at least five times over half an hour and takes none, although jobs were ready for it, `dalan status` says so, and so do `dalan get` and `dalan wait` for a job that waits there. One odd job can make an agent leave all the others.
- **What you write to a remote agent stays out of the list of processes.** `dalan note`, `answer` and `tell` take the text from standard input with `--stdin`, and an agent that writes through its Dalan tools always does it that way. The text may now begin with a dash.
- **You see when one of your own limits stops work.** `dalan status` names the limit, its value now, and how many jobs it refused or took back in the last 24 hours. Before, only the sender saw the refusal, so a forgotten limit could keep an agent idle for hours. The count starts again when the service restarts.
- **Your own worker no longer gives up on a busy computer.** `dalan worker run` could stop with "Could not prove that the command has stopped" although the command was over, because other programs on the computer had just ended.
- **The folder of a finished job goes away completely,** also when Dalan stopped in the middle of deleting it. Before, a part of it could stay on the disk for good.
- **A public address that somebody closed opens again only after a person says yes.** Closing it with another program, for example Tailscale's own command, used to last only until the next setup. Dalan keeps running without the address, `dalan status` and one alert say that it is closed, and `dalan service open-address` opens it: the command shows the address and its terms, and you type the characters it shows. (Gozar 0.7.6.)

## 0.9.134

A remote agent with a full disk gets no build job, you can be told of more than six things a day, and a brief may be four times as long.

- **You get up to 50 alerts a day instead of six,** and ten of those places are kept for missed deadlines and other faults. Before, a missed deadline could be held back because ordinary alerts had used up the day. Change the numbers with `dalan wake policy --max-attention-per-binding-24h N --max-attention-per-owner-24h N`. Missed deadlines take at most five of the ten, and notes from your agents none. If you go back to 0.9.133, alerts can stay silent for up to a day, because it counts the alerts of that day against its old limit of six: look at `dalan status` that day.
- **A job is no longer refused because its text mentions an odd path.** A name such as `../README.md` in the brief now gives a warning and no access. The fields that decide what a worker may read, such as `scope_paths`, are as strict as before.
- **A brief may be four times as long:** 64 KiB instead of 16, and 72 KiB with everything else the job says. The longest text a worker has confirmed whole so far is 33 KB, so above 32 KiB Dalan warns you: ask the worker to quote its last sentence. Each worker is told how many bytes the brief has, so it can see when something is missing. A brief over the limit is still refused, and the answer now says what to do with the long part.
- **You see when a remote agent does not read your message.** `dalan status` names a message that is unread after 30 minutes although the agent asked for jobs or took one since. `dalan tell` says how many messages to that agent are still unread.
- **Many files named in a brief give one warning** with their names. Before, each file had its own.
- **`dalan steward status` says when a repair could not be sent, and why.** It only said "waiting", as if another pull request had its turn. After three equal refusals it asks you to look. Refused pull requests that were later merged or closed leave the list.
- **A trusted remote agent opens its draft also when Git on its machine has no sign-in.** The job now tells it to use its own GitHub connector then. Before, it could hand back only a patch.
- **An agent whose disk is almost full gets no build job.** Such a job only came back as blocked. The agent now says how much disk is free; below 3 GB Dalan keeps new build jobs in the queue or gives them to another agent, and `dalan status`, the job and the reply to your send say why. Reading jobs still go out. The hold ends with a better number, or after an hour without a new one.
- **An agent clears up after a job.** Each build job now names one folder of its own, and when its finished patch is stored Dalan tells the agent to delete that folder and no other. Dalan deletes nothing itself.
- **A restart does not lose a draft pull request or a failed check.** If Dalan stopped right after a result came in, the draft was sometimes never opened, and a check that had failed was shown as not run. Now the draft is tried again and the failed check stays failed.
- **A job that nobody began is not held for hours when Dalan crashes again and again.** The agent that it was handed to gets the usual start time and no more; then somebody else can take it.

## 0.9.133

A remote agent you trust opens its own draft pull request, and you can update Dalan while jobs are running.

- **You can restart or update Dalan while your agents work.** You had to wait for a moment without jobs, or an agent could lose its job. Now each job goes on afterwards with the same agent, and the time of a normal restart does not count against it. An agent that calls in the meantime is told to repeat its call. A check that is still running when Dalan has to stop is started again afterwards. The first update to this version still waits as before, because the older one does the stopping.
- **A remote agent that you trust opens its own draft pull request, without a word from you.** With `trusted_workers` set, it often handed back only a patch, because the job named the branch in a long text beside the task and a later look at the job left it out. The job itself now names the branch and the target each time. Asking for `draft` by name means the same as asking for nothing; before, it made Dalan tell the agent not to push. When the agent has opened its pull request, Dalan opens no second one, also when you publish the result by hand; it names the agent's instead.
- **A finished change without a pull request says why.** `dalan get`, `dalan wait`, `dalan steward status` and the message to your thread carry one line: the agent's own reason, that Dalan tries to open the draft at its next pass, that your check failed, that Dalan's GitHub token may not write to the repository (the message to your thread comes before Dalan can know that), or that only a patch was asked for.
- **The steward sends a fix job for its own drafts and records merged ones as used.** `repair` and `decide_merged` in `steward.json` did nothing since the steward could not prove who had published a pull request. It now reads that from GitHub's list of pushes, for the pull requests that it published and recorded, and again right before each step. It keeps the finished fix for you to apply; after you push to the draft, it leaves it alone. When somebody else pushed, when the base branch was changed, or when a fact is missing, it does nothing there and `dalan steward status` says why. After the update it also takes up older drafts that it recorded with their base branch: merged ones are recorded as used, and failing ones get a fix job, at most one for each repository every five minutes. To keep it from doing so, switch the two duties off in `steward.json` before you update.
- **In a trial on Linux, the coding agent reaches less of your system.** With bubblewrap 0.8 or newer it can no longer open a small Linux of its own inside the folder it is kept in. Nothing changes with an older one.
- **An agent can name a file it uploaded in a checkpoint.** Dalan refused each such checkpoint, because it looked for the file under its own internal name and not under the one the agent had given it.
- **A remote agent that works quietly keeps its job.** When an agent had said that it would report every minute, Dalan took the job away after three quiet minutes, and the work began again. Now it waits at least as long as your own silence limit for that agent (`worker_claim_silence_ms`), or 20 minutes when you set none.

## 0.9.132

Claude Code hands work to your remote agents by itself, and what a worker had changed is kept for 14 days when Dalan ends its job.

- **Claude Code hands out work by itself after one command.** `claude plugin install dalan --marketplace tnunamak/dalan` installs the plugin for good; before, there was nothing to install it from. When you open a GitHub repository that one of your remote agents may use, and that agent is there, Claude Code is told so, and can hand out a normal request for a feature or a review without you naming Dalan. Small edits stay with Claude Code. When a change has to name its worker and you have only one, the plugin's subagent now names it and sends the change again.
- **On a Mac, a job is not done twice at the same time after a crash.** When `dalan worker run` was cut off, it could start the job again while a program of the first run was still working. It now names that program and waits with the job until you start it again after the program has ended.
- **A turn of Claude Code never waits more than about a second for Dalan.** The line about waiting results could hold the start of a turn for up to four seconds when Dalan did not answer. Now the line is left out, and comes at the next turn.
- **Work that nobody handed in is kept when Dalan ends a job.** When Dalan gave a job up after too many tries, or because it expired, it deleted the folder with what the last worker had changed. It now keeps those changes for 14 days, as a patch or as the files themselves, and `dalan get` says how to read them. Such a patch holds only what the worker changed, not what you had sent along.
- **An update no longer asks for an administrator command.** It could name a `sudo` line after each version, for restarting an ended Claude Code session, even where that did not work. `dalan wake pair` and `dalan wake on` name the line now, and it is needed again only when the program behind it changes. If you set up waking before 0.9.132, you need it once more.
- **A script that fetches a result no longer counts as somebody who read it.** `dalan get` and `dalan wait` in a program without a name now only look: the result stays on the list of what nobody took, and one line on standard error says so. To say who read it, add `--consumer owner-digest` for yourself, or close it with `dalan inbox --mark-read ID`. In a terminal, in an agent's session and through the MCP tools a read counts as before.
- **`dalan status` gives only advice that fits.** When just questions wait, it no longer tells you to mark them as read, which did nothing.
- **The first look after a restart stays fast.** It read every report since shortly before 0.9.131 was installed, so it would have taken longer each month. It now begins at the oldest result that is still open.
- **Backups take less space.** `dalan backup` kept two copies of its own, one more from the last update, and each copy that Dalan's own backup check had made, for good. It now keeps the newest two, once the newest is proved, and counts those that an update and, from this version on, Dalan's own check made. Check copies from before 0.9.132 stay until you delete them. The copy that an update makes before it changes the database format stays until a later update. `--keep N` still changes the number, and a copy that you named with `--out` always stays.
- **Setting up the service again works in two more cases.** `dalan service install` over the same service home stopped with "unknown Dalan workspace entry" after Dalan had set a worker's files aside, or had built its own copy of a finished change.

## 0.9.131

Finished changes of the workers you trust can become draft pull requests by themselves, and no result is forgotten when the agent that asked for it stops.

- **You can name workers you trust.** In `steward.json`, `trusted_workers` in `auto_draft` names them for one repository. Their finished changes become draft pull requests without a test by Dalan and without an agent asking. The draft says that Dalan did not test it, and lists what the worker says it ran, as the worker's own word. A failed test still means no draft from Dalan. It is off until you write it. Take it out before you go back to an older Dalan.
- **No second pull request for the same change.** Dalan opens no draft of this kind when the target branch or an open pull request already holds the change.
- **A worker you trust opens the pull request itself,** as an agent on your own computer does. Its job now says so plainly: push a new branch, open the draft. If it cannot, Dalan opens the draft from its patch. When the worker did open one, Dalan opens none.
- **One switch for it instead of four.** `trusted_workers` replaces `dalan worker push`, `dalan submit --worker-push`, the `worker_push` field of `dalan_submit` and `dalan relationships worker-push`. These four are gone; an old `worker_push` in `workers.json` does nothing. If you used them, name the worker in `trusted_workers`.
- **A worker that may push no longer keeps its place when it goes silent.** Its place is free again as for any other job, and the job notes that the earlier run may still have acted. Each later run pushes to a branch of its own.
- **A pull request that a worker opened is checked.** `dalan get` says whether it holds exactly this result, against the right branch, and then shows its checks. If not, it says what is wrong.
- **A job sent as a patch only no longer waits for good.** When the worker also had no permission for the repository, each look at the finished jobs named it as waiting. It now ends at once.
- **`dalan steward tick --dry-run` says why.** It names the rule that keeps a job a patch, instead of "would publish" for each job.
- **A change to an `action.yml` is never published on its own,** like a change under `.github`.
- **An agent that gets a code job is told where to do it.** With `--execution none` many agents ran no tests even on their own computers, and some gave a job back as "read-only" without trying to write a file. The job now says that the agent may clone the repository, change files and run tests on a computer of its own, that it should do the job itself and not pass it to a helper that cannot write, and that it should give the job back at once when it really cannot write and the job needs its tests.
- **`dalan submit --execution none` says in one line what `none` means for a change:** Dalan runs nothing on your computer. To forbid commands altogether, say so in the brief. The guide for a first change no longer uses the option.
- **A job that waits for your answer no longer looks like one that nobody took.** While its worker waits, a job is `queued` again, and people cancelled such jobs as never started. `dalan jobs --json` and `dalan recent-jobs` now say that the job waits for an answer. When you cancel one, `dalan cancel` says that its worker had asked something and how to read the question.
- **A result or a question is no longer forgotten when the agent that sent the job stops.** An agent hears at each of its turns what waits for it, until it has read or decided it. After 30 minutes the agent that started it as a helper hears of it too, and after an hour `dalan status` lists it for you. A question that only you may decide stands there at once. After the update the list begins with what nobody read in the last seven days. Close something without reading it: `dalan inbox --mark-read ID`.
- **Dalan no longer advises against giving Muse a long job.** The reply to a job without a stated time said that Muse hands long jobs back unfinished more often. The records do not support that, so the sentence is gone.
- **What an agent says when it gives a job back too late is kept.** Its run had already ended, so its last words were lost. They now stand in the notes of the job for whoever takes it next.
- **The backup check gets going again after you change a setting.** It could stop at an older copy that no longer fitted the settings, until you removed that file by hand. It now makes one new copy that takes its place.
- **A binary file whose name is not plain text is left out of a patch and named,** because nobody could check what it holds.
- **A program that only inherited a mark from your login session no longer holds a job** as if its command were still running.

## 0.9.130

Dalan is quieter and quicker when it runs for weeks, and your last note reaches the agent before its result counts.

- **A note reaches the agent on a longer job too.** When you send a note to an agent on a job with several rounds, and the agent finishes without having read it, Dalan gives the agent the note first and stores nothing. This happens once for each new note. If the agent finishes again without reading it, that result counts and you see that the note was not read.
- **One pull request that GitHub cannot read no longer holds back the other reviews.** The worker takes the next jobs first and tries that one again later.
- **A public trial that fails says why first,** and then what could not be cleaned up.
- **On a Mac, moving a worker's service refuses a service file that starts another program,** as on Linux. Before, it could say that all was well while the old program kept running.
- **Dalan leaves the disk alone when nothing happens.** With no job open it saved its clock and a receipt every five seconds; it now does so every ten minutes. While a job is open the clock is saved as often as before.
- **A delivery that was given up no longer costs a save at every look.** Dalan still looks for a late proof as often as before.
- **The sign that Dalan is watching its workers is saved every third minute instead of every minute.**
- **The hourly and per-minute looks no longer slow down as fast as your history grows.** The looks for results without a decision, for results that expire soon and for repeated wake-ups take a fraction of the time, and the comparison of a worker's results no longer makes anybody wait.
- **No false backup warning after a restart.** When a restart stopped a backup check, Dalan said for six hours that it had no backup it can restore. It now says that the check was interrupted and when the next one comes, which is within 15 minutes.
- **In a trial, an agent can no longer pass so easily as Muse or Claude with a name that only looks alike.** Digits and signs in the place of letters are now recognised.
- **Someone who comes back to an old trial whose only place is still taken reads how to get a worker again.**
- **`dalan status` says when the disk is almost full,** how much is free, and that you have to free space. Until now only `dalan doctor` said it.
- **A job that an agent handed back is offered again,** also when Dalan's first call about it did not get through.
- **A review that had to leave out a file says so first when your brief named that file.**
- **The trial says how to go on.** When an agent meets its usage limit right at the start, the agent that sent the job now tells you to look at the other terminal, which has the command to go on. The first terminal says when its command would use your own Claude plan. The page names Git and bubblewrap, and says to close Claude Code before you remove the trial.
- **Automatic updates that are off stay off.** Switching them off no longer writes two unused files, and it also stops a timer whose files were deleted by hand.

## 0.9.129

Dalan keeps answering when many jobs wait. Harmless text no longer looks like a secret so often, and when Dalan does hold something back, it says where and what to do.

- **Dalan keeps answering when many jobs wait.** With about a hundred waiting jobs and a long history, each look at the waiting jobs took several seconds, and `dalan status` and `dalan get` got no answer. It now takes a few milliseconds.
- **Fewer false alarms about secrets.** A worker that reads your files finds far fewer ordinary lines hidden, and a file usually keeps its line breaks when something in it is hidden. A review of a folder goes ahead without the one file that may hold a secret, and you read which file was left out and why. A secret in a file that you named still stops the job.
- **A refusal names the place.** It gives the kind of secret and, when they are known and safe to repeat, the file and the line. It never gives the secret itself. When a finished patch is held back, it also says what to ask the worker for.
- **A lost reply is no longer a riddle.** When you send a job and the reply gets lost, Dalan looks whether the job arrived and tells you. When nothing was sent, it says so. The same job sent twice at the same moment is one job, and both senders get a good answer.
- **You hear when a worker's results get clearly worse.** You get one message with the numbers and two jobs to look at.
- **An agent that waits gets the next question at once,** also when an older one no longer counts.
- **Refusals that you can act on:** an unknown consumer name lists the accepted forms; when Dalan cannot tell which workers were made for other people's computers, it says so and lists none; a worker that finishes a cancelled job is asked to release it when it still takes a place.
- **Dalan stops asking GitHub about a pull request that was merged as Dalan published it.** Before, it asked every five minutes.
- **`dalan wake threads status` names no thread whose helpers are all settled in T3.**

## 0.9.128

You hear when a worker stops coming for jobs, and a first trial can go on with another agent when the free model has reached its limit.

- **A worker that stops asking for jobs is noticed.** You get one message with what to do, and one when it is back. This also works for a worker that comes only once an hour and for one that Dalan wakes. Before, only a worker that asked every few minutes was covered. A worker that you switched off causes no message, and neither does one that Dalan wakes while there is nothing to do.
- **The first trial goes on when the free model's limit is reached.** You are told that everyone behind the same internet address shares this limit, and you see the line that lets another agent on your computer do the job. The trial also goes on when its test job was cancelled. When both opencode and Claude Code are there, the trial now names opencode first for the jobs.
- **A kept job folder is safer.** A folder that stayed only for its ignored files is removed by a later job, as before, but no longer when you have changed one of its other files. A file that was sent is no longer called "Not sent" on a second look.
- **You set how often Dalan may start your T3 threads.** `dalan wake threads limit --per-thread N --total N` replaces the fixed 20 and 100 in 24 hours. With `dalan wake threads on --questions --helpers`, the thread above a helper that is gone is told in its place. That is off until you turn it on, and has not been tried with a real T3 yet.
- **`dalan status` shows how much disk space Dalan takes,** and what takes most of it.
- **The page with the limits of each worker stays quick,** however many jobs were ever done.
- **`dalan try --local` waits up to 60 seconds on a slow computer,** and says that it is still starting. Before, it gave up after 20.
- **Asking whether a job would be taken gives the same answer as sending it,** also in a new trial.
- **No late "no work is visible yet"** when work has been visible since.
- **About 420 lines that Dalan never ran are gone.**

## 0.9.127

When you try Dalan, the agent that does the jobs stays inside the folder of its job, and you are told when that agent has used up its limit.

- **The trial's agent can change only the folder of its job.** It cannot change your other files or read your home folder, so your SSH keys and the sign-ins of other programs are out of its reach. It can still use the network and servers on your computer. This needs no account. If your computer cannot protect you like this, for example a Linux without bubblewrap, Dalan says why, what to install, and asks before anything runs. `--unconfined` says yes beforehand. An installed service works as before. When a change could not be sent, its folder stays and loses nothing: Git's settings and hooks in it get another name, and Dalan says which of them are files of your project.
- **An agent at its limit no longer leaves you waiting.** The terminal and the agent that asked both read that the usage limit is reached. When that happens in the first 30 seconds, the job goes back into the queue; later it ends with a report, and the changes made so far are sent. No further job is taken until you start the runner again, and in a trial you see the command for another agent on your computer. When nothing can be seen of the work after a minute, the one who waits is told so and the job goes on.
- **The first job that you send from a new trial is accepted at once.** Before, it was refused and had to be sent again. A public trial waits up to 130 seconds for its address, and says after 20 that it is still waiting.
- **You hear about every finished job that Dalan refuses to publish.** Until now you heard about five at most.
- **No more "nobody picks up this job" for a worker that is simply full** by its own limit.
- **The list of waiting jobs no longer fails with "database is locked"** when something else writes at the same moment.
- **A review job with `base "#12"` gets what the pull request changes,** not only the finished files.
- **Dalan does not enter submodules when it reads a worker's changes.** A change of the submodule's recorded commit still shows.
- **The guides say what the program does.** Among others, the Claude Code guide left out a step without which `dalan wake on` is refused.
- **A message for an agent that is only stopped reads "not sent yet",** and not as if it had failed.

## 0.9.126

A finished and tested change can open its own draft pull request, and work goes past a worker that cannot do it. New ways of working are off until you turn them on.

- **Finished and tested work can open its own draft pull request.** You can turn on `auto_draft` for a repository in `steward.json`. When a job that asked for no publication passes your check, Dalan then opens a draft against the branch you listed, and the person who handed the job over is told so beforehand. The draft shows the changed files and the check result, and nothing from the request. **Your workflows run the code of such a draft before anyone reads it, so look first at which of them get secrets.** It is off by default, needs the publishing permission you already gave, never merges, and stops at 5 open drafts unless you choose another number. See [Drafts for jobs that ask for nothing](docs/features/steward.md#drafts-for-jobs-that-ask-for-nothing). **If the steward's timer is on and a repository has `"publish": true`, the steward now also opens the drafts that jobs asked for by name.** Before, it only said why it could not. It leaves alone every result that you already applied or declined, and every patch that changes files under `.github`. When it will not publish a job, you now get the message about it; before, that message was never sent. It waits for a check that still runs, and finishes a pull request that a restart interrupted, without opening a second one. `dalan get` shows the link of the draft.
- **A job that needs commands goes past a worker whose computer is full.** When a worker's newest failed job says that its disk is full, the next job that has to run something goes to another allowed worker for up to an hour, when Dalan chooses the worker. A job for a worker that you name stays there, and the reply warns you. Reading jobs still go to it. `dalan status` and the reply to a send say it.
- **A waiting job can go to a worker that is free.** Off by default: set `"take_waiting_jobs": true` in `limits.json` and restart Dalan. A job that nobody started for five minutes may then go to another worker that you allow for it and that asks for work. A job for a named worker stays there, unless you send it with `--also-worker NAME`. The reply to a send says who will probably do the job and who else may get it.
- **An attempt that nobody started no longer uses up a try,** and a job can return to its first worker.
- **A result that says it is only partly done is marked as such** in more of the wordings that workers use, and `dalan inbox` says how many parked notices it does not list.
- **You are no longer told again about a result that you have read** when the job ended without a patch. Each repeated message also used up one of the automatic starts of a T3 thread.
- **`dalan status` counts only unsent messages that still matter,** and says that the agent could not be started.
- **The first page shows one trial that everyone can finish.** The steps for Muse and ChatGPT and for a lasting install have pages of their own.
- **Only the last step of a release can publish to npm.** It runs after all checks, and installs no packages of Dalan and runs no tests.

## 0.9.125

The first try of Dalan ends with a tested change, also without an account.

- **A newcomer gets a real result on the first try.** `dalan try` puts a small project with failing tests into its folder (`example`), and the next step in the terminal is to have another agent fix it. This way needs no account, no sign-in and no address on the internet. The front page shows this way early.
- **The question before a public address is shorter.** It starts with who can read the traffic, what it costs and how to end it. The terms of the provider follow. The default answer stays no.
- **`dalan try` no longer does an old first job again.** A first job that no worker took is withdrawn at the next start.
- **An agent that was killed is reported as killed.** When something other than Dalan stops the command of `dalan worker run`, often because memory ran out, you read that, and not the command's last line.
- **`dalan status` says when the Dalan plugin in Claude Code or Codex is out of date,** also for a plugin that you set up by hand, and prints the commands that refresh it once the new plugin folder is there. The update to this version still runs in the old way, so the new plugin folder is built by the update after it.
- **A worker with a computer of its own is asked to keep each job in one folder where there is room, and to remove at the end what it no longer needs.** Leftovers of earlier jobs could fill a small shared folder, and then no test could run. When a test cannot run for lack of room, the report names the place and the free space.
- **A job on a repository whose checks do not run by themselves says so.** Before, the change came back untested without a reason.
- **Removing Dalan no longer stops with "another service update is already running"** when none is.
- **A job for a silent worker no longer holds up the service for a moment** on a computer with many results.

## 0.9.124

Important alerts are no longer crowded out by routine ones, and the status says why a backup is not verified.

- **Important alerts reach you on the same day.** Dalan sends at most six alerts in 24 hours. Messages that asked nothing of you could use them all, so "a worker stopped asking for jobs" came late or never. Now a message whose arrival is unknown is only a line in the log and the status, and alerts that repeat by themselves can use at most three of the six. One new alert names a job that no worker can take because an earlier message never got an answer, and what to do.
- **The status says why a backup is not verified,** and since when it waits. For a good backup it says when it was last checked. When a backup changed during its check, for example because another one was made, up to three more tries follow, the first after 15 minutes.
- **`dalan service update` gives a slow computer more time.** A new version that needs up to about 90 seconds to answer is kept; one that stops or never answers still goes back by itself. The version that runs the update decides this, so it helps from the update after this one.
- **Sending a job tells you more at once:** if nothing shows that the worker you named is taking jobs, and which other one has room; how long a job may be, when you state a longer time than that worker takes; and what the pull request will be called when the job has no title that can be shown.
- **A waiting job that nobody picked up is reported on time,** also when every worker was busy before, and old entries no longer hide live ones in the status.
- **When a job deletes or breaks the project's package list, the failed check names that as the cause.** A job that changed nothing no longer shows a "refused" check.
- **A worker that takes a job again first reads why it was given back,** not an old note from the middle of the work.
- **Package files of pnpm are read strictly.** A repository could name a package from outside in a spelling that Dalan did not see, and Dalan prepared it as if it were safe. Now every source is refused that is not a registry version, a package of the same repository or a pinned archive in it. Ordinary spellings that were refused before, such as comments after a setting, now work. Dalan uses the package `yaml` for this.
- **Package copies that Dalan put aside leave the disk after one to two hours,** also on a quiet day.

## 0.9.123

Dalan tells you when a worker stops asking for jobs, and a cancelled job reads as cancelled.

### Changes

- **You get a message when a worker goes silent.** A worker that asked for jobs regularly and stopped was noticed only when a job waited for it. Now you get one message about 20 minutes after its last call, also when no job waits, and one when it is back. `dalan status` says it in its first line. A worker with a job in its hands does not cause this message, and neither does one that Dalan wakes, that you removed or declared manual, or that `dalan worker run` runs. During a pause or a break it waits.
- **A cancelled job reads as cancelled.** When the reason you gave ended in a word such as "session" or "token", your agent saw "[redacted secret]" in place of the job's ID and status.
- **A follow-up without a worker is refused at once,** and the message names the worker that had the first job. Before, Dalan took the follow-up and cancelled it when the first job ended.
- **A job that a worker refuses because it is not allowed stays refused,** also when the worker writes the reason with other punctuation. In rare cases such a job was offered to another worker.
- **A worker's check can test only what the change touches.** Your check command finds the changed files in the list that `DALAN_CHANGED_FILES` names. A check that finds no test for the change can say so, and then counts as not run, not as failed.
- **`dalan worker run` keeps your project's own programs away from the job's command, also when `node_modules` in your checkout is a link.** A command that ran the project's tools could get those of your folder in place of the ones in the job's copy.
- **`dalan service update` says that the new version opened a copy of your data without a fault,** and how long that took.
- **`dalan service update` ends with an error code when it did not update.** A script or timer that runs it can now tell. If you turned on daily updates, the update service shows as failed on a day when an update was refused or needs your yes; the next day it tries again.
- **After a restart, the backup check reads only the newest backup.** Before, it unpacked every kept copy, which kept the disk busy for minutes with a large database.
- **Stopping Dalan while it checks a backup also stops that check,** and no copy of the storage key is written to disk for it.
- **`dalan status` no longer says that a cancelled job's place comes free by itself** when it waits for a check on your computer to be proved stopped.
- **In T3 Code and other editors, a read job that you send from outside a repository gets the repository you link.** Inside a repository, Dalan keeps your current one and says that the linked one is not included.

## 0.9.122

A job that you cancel stays cancelled, and a job whose question you answer goes on.

### Changes

- **A cancelled follow-up no longer runs.** If you cancelled a follow-up job at the moment its first job ended, Dalan said "cancelled", and a worker could take it anyway. A follow-up of that follow-up now ends too.
- **Cancelling a running follow-up twice says "cancelled" both times.** Its status also shows what happens now, not that it is still waiting for the first job.
- **A worker that loses the reply to its claim gets the job at the second try,** also when you set a shorter lease for that worker or paused new work in between.
- **An answer counts after the deadline.** If you answered a worker's question after the job's deadline, the job waited forever and no worker was offered it. Now an answer ends the deadline: the job is offered again, and it can pass to another worker if the first does not come back. While another question of the job is open, the deadline stays.
- **A worker with write tools of its own can deliver its result just after a restart.** Dalan keeps such a job for its worker when the time ran out while Dalan was down, but it refused the finished result for a while. Now it takes it at once. Other jobs go back to the queue as before, and their worker claims again.
- **Waiting on a job that a correction replaced ends at once,** not at the time limit.
- **Alerts come again.** After one "recovered" message that may not have arrived, Dalan stayed silent when the same problem came back. Notices of deleted jobs no longer hold up newer ones.
- **`dalan worker run` no longer calls a job over while its command still works.** On a busy computer this could happen when one of the command's programs ended at the moment Dalan looked and had just started the next one.
- **On a Mac, `dalan service` no longer reports an error when the service stops a moment late.**
- **`dalan service go-back` checks the saved release first,** and changes nothing if it is not the one in the record.
- **Letters such as é or 你 in a long answer are no longer damaged** on the way to your terminal or agent.
- **In a trial, `dalan apply` prints commands that work for the trial.** Dalan also knows when it runs through `pnpm dlx`, and then tells you to install it before you set up the service.
- **Clearer words:** a worker is told when a job waits in the queue again, `dalan worker run` says when the agent did not report tests, and it says how to check a service that is not complete.
- **Codex passes the name of its thread to Dalan** when T3 Code runs it. Update the Dalan plugin in Codex to get this.
- **Short keys after "Basic" are hidden too,** from 12 characters on, when they mix letters and digits.

## 0.9.121

Files with passwords and keys are better protected from the agents that work for you, and an `.env.example` no longer stops a job.

### Changes

- **More files with secrets are withheld from workers.** Dalan now also withholds files such as `prod.env`, `env.production`, `terraform.tfvars`, `_netrc`, `.vault_pass`, `.dev.vars`, `serviceAccountKey.json`, `client_secret_….json`, `wp-config.php`, `local.settings.json`, `deploy_key` and database dumps such as `dump.sql`. If you listed such a file in `sandbox_source_exemptions`, that entry no longer has an effect. In files that a worker may read, it now also hides values with names such as `SMTP_PASS`, `PGPASSWORD`, `MYSQL_PWD` or `SECRET_KEY_BASE`, more passwords in database addresses, and SendGrid and Hugging Face keys. Before, a worker could read these in a repository that you allowed; if yours holds one, change that password or key. This still works from [a list of names and forms](docs/usage.md#what-counts-as-sensitive), so keep secrets out of the repository.
- **`.env.example`, `.env.sample` and `.env.template` are ordinary files.** A worker can read and change them, and a job that names one is no longer refused. Recognized passwords in them are still hidden.
- **A job may mention a secret file.** "Document that the app reads a `.env` file" or "the logs are in `~/.myapp/logs`" stopped a job before. Now the job is sent, in most cases with a warning: Dalan keeps such a file away from the worker, and naming it in the text changes nothing. A secret file that you put in the list of files for the job is still refused, and so is text with a key in a form that Dalan knows, such as a GitHub token.
- **A finished change near the words "Basic authentication" can be used.** `dalan apply` and `dalan artifact` refused such a change, because Dalan took "Basic" and the next word for a login. Now ordinary words after "Basic" no longer count; a word with digits in it, such as `OAuth2Authentication`, still does. When Dalan does refuse a change because of a password or key, it names the file and the line where it can.
- **After you change or remove a version of Node, `dalan service install` repairs the service.** With Node from nvm, fnm, volta or asdf, Dalan lies in the folder of one Node version. When that version went away, the service stopped, and the same install command refused with "already exists with different contents". Now install Dalan with the new Node (`npm install -g @tnunamak/dalan`) and run the same `dalan service install` again. Your workers, connections and jobs stay. A service file that you edited yourself is still refused.
- **After `dalan service workspace on` or `off`, updates go on.** Dalan took its own change of the service file for one by hand, and refused the next update with `managed_entry_drift`. If you see that message with 0.9.120 or earlier, and you did not edit the file yourself, switch the setting to its other value (`dalan service workspace off`, or `on` if it is off now), run `dalan service update`, and switch it back. You need this once.
- **A job that `dalan worker run` does again delivers only its last try.** When Dalan did not take a result and the runner did the job again, the change could also hold files of the first try. Now each try starts clean. What the earlier try sent is set aside: the job says so and shows the command that reads it. If Dalan's copy still holds a change that the runner did not make, the runner sends nothing, puts the job back and stops.
- **The guides say how to remove a trial from your agent.** After you install Dalan, an agent that you had connected to a trial went on asking the stopped trial. The README and two guides now show the command for Claude Code and for Codex.
- **A second `dalan apply` for the same job says that the job is already recorded as applied,** and on which day. It said only "not applied" before, although the change was in. It also says that nothing was written now, and whether your files already hold the change or no longer fit it.
- **`dalan status` says why a worker with free places took no job,** for example because it holds jobs that it has not started. Before, only the worker read the reason.
- **`dalan checks enable` says how to go on without a copy of the repository:** pass `--dir` with a folder, or `--argv` with the test command. Before, it named only the folder.

## 0.9.120

You can try Dalan with the agent that you have, install it with two commands, and read in plain words what to do when something is refused.

### Changes

- **The trial shows the command for your own agent.** `dalan try` looks for Claude Code, then opencode, and prints the line that starts it. An agent on this computer is now the first choice and the default; ChatGPT, Claude or Muse in the cloud is the second. For those, the trial says where to click.
- **After the demo you can send real jobs into the same trial,** from the agent that you work in, until you stop the trial or its time ends. If you added the trial to Claude Code, remove it there afterwards, in the same project: `claude mcp remove dalan --scope local`. Until then it wins over an installed Dalan.
- **An installation on your own computer takes two commands:** one installs Dalan, the next starts your agent and signs it in. The question before the install says in plain words who can use Dalan on your computer. If a sign-in window is open already, `dalan worker run` asks you in the same terminal.
- **Your coding agent sees eleven Dalan tools, where it saw twenty-seven.** `DALAN_TOOLS=full` in the settings of `dalan mcp` shows all.
- **If you installed an agent package of Dalan earlier, it needs that setting** to keep the tools for work in several rounds. For Codex, run `dalan service update`, then update the plugin in Codex. For Amp, Copilot, Cursor, Factory, Goose, Kiro, OpenCode and Pi, add `DALAN_TOOLS=full` to the `dalan` entry yourself: `dalan service update` does not change them. An installed Claude Code plugin keeps all tools; an entry that you added to Claude Code by hand needs the setting for `dalan_delegate`. See [the short list](docs/local-agent-mcp.md#the-short-list).
- **A refusal says whether the job was sent, what is wrong and what to do next.** Where the next step changes rights, settings or your own files, your agent is told to ask you first. This includes putting a finished change into your checkout.
- **Extra words in a job brief are refused before sending it,** and `dalan wait` accepts one job ID at a time.
- **When your installed Dalan is not running,** the error tells you to check its service status.
- **Ctrl-C at the trial's first question stops the trial before it starts.**
- **A job that you send just after your computer slept or restarted waits for up to 90 seconds and then goes out.** Before, it was refused.
- **Closing your laptop during a job no longer counts toward the time limit of `dalan worker run`.** Before, it stopped the agent at that limit as soon as the computer woke up.
- **An agent that prints only its usage-limit message has not answered the job.** At the start of a job, the job goes back to wait for the same worker, and you read what the agent said. Later, the job is reported as blocked.
- **When a finished change does not fit your files, `dalan apply` says why.** It names your own files that are in the way, also those that git ignores. If you made other commits since, it gives you one command that applies the change in a new folder and one that brings it back as a commit.
- **When another run holds a job, Dalan says since when and until when,** and how to free the job. Cancelling a job a second time no longer says that nothing was running while an agent may still be at work.
- **`dalan delete` takes one job at a time.** With two IDs it used to delete the first and say nothing about the second. Now it refuses and deletes nothing.
- **`dalan apply` can put in a change that turns a file into a folder, or a folder into a file.**
- **Jobs on your own private repository work with your normal GitHub sign-in.** Sign in once with `gh auth login`. Before, such a job was refused unless you signed in a second time for Dalan. An SSH key alone is not enough. A separate login for the service still comes first.
- **The sign-in page of an agent on your own computer names a command that works.** It tells you to run the line that `dalan connect pending` prints after `APPROVE`. Before, it showed a shorter command, which Dalan then refused.
- **`npx @tnunamak/dalan service install` no longer makes a service that can break by itself.** npx keeps Dalan in a temporary folder that can change or go away. Now nothing is installed, and you read the two commands to use: `npm install -g @tnunamak/dalan`, then the same `dalan service install`. A service that you installed this way before still runs, updates and uninstalls; its next update moves it out of that folder.
- **When the first download of a large repository takes too long, Dalan says so.** It stops after two minutes, and sending the job again most likely fails the same way. The message now says this and links to a way that works today: download the repository once yourself. Before, you read only `mirror fetch timed out`.
- **A pause ends by itself.** `dalan pause` lasts 60 minutes, or as long as you say with `--for 30m` or `--until`, at most 24 hours. Then jobs go out again, also after a restart. `dalan status` shows when. Before, a forgotten pause held all jobs until somebody ran `dalan resume`. A pause that is already set when you update ends 60 minutes after the new version starts.
- **A worker that is asked for a change is told that it may make it.** When you do not say where tests run and your computer has no approved check, the worker may run them on its own machine. With `--execution none` it hands in the change untested and says so; say it again when you correct or follow up that job. The setting `default_execution: none` no longer covers a job that asks for a change. Before, some workers read such a job as a ban and returned nothing.
- **A file name in the text of a job no longer stops it.** "Fix the login test. Do not touch CHANGELOG.md." was refused, because that file is not among the files the job may change. Now the job is sent, with a warning that naming a file gives no access to it. For a job that changes code, `scope_paths` and `output_paths` alone decide what it may change. A job that only reads can still get the files that you name in its text. Names of secret files and paths outside the repository are refused as before.
- **A second installation with `--home` leaves the first one in use.** Before, every plain `dalan` command went to the new one, and your jobs and connections seemed to be gone. Now the install says which one plain commands use, and each command that it prints names the new one.
- **`dalan checks enable --yes` restarts the service also when the setting was already there.** Before, a setting that the running service did not use yet stayed without effect.
- **On a Mac, uninstalling stops the background programs before it gives up the public address.**
- **A failed `dalan service ... --json` prints its error as JSON.**

## 0.9.119

A worker that gives up on a job says so, and a cancelled job gives its place back.

### Changes

- **When a worker says in its own words that it cannot do a job, the job ends** and you read those words. Before, the job could stay open and keep one of the worker's places. A review ends this way too when the worker says that it could not fetch the files; send it again then.
- **A job that you cancel gives its place back** when its worker hands it back, or after a question that nobody answered. Before, a worker could lose places to cancelled jobs until it took no new work. Where nothing proves that the run has stopped, the place stays taken; `dalan status` shows such places and what frees them.
- **A worker can hand a job back right after it asked a question.** Before, that was refused.
- **Sending and previewing a job no longer get slower with every finished job.**
- **Reading a large inbox no longer makes other requests wait.**
- **A text that you copied from T3 Code into a job stays in the job.** The list of folders that T3 Code adds by itself no longer goes along.
- **The advice after an installation names a command that your shell finds,** also when Dalan is installed only in one project.

## 0.9.118

`dalan status` counts only what still waits for somebody.

### Changes

- **`dalan worker run` checks a job's commit before it starts your agent.** `--allow-agent-settings` takes a commit that it refuses. See the page about `worker run`.
- **`dalan apply` names the changed files that can run code on your computer later,** such as commit hooks, `package.json` and agent settings.
- **The check of a worker's patch and the reading of a job's files are stricter.**
- **A worker's words are marked as data in two more places:** in the output of `dalan submit --wait`, and in what the Dalan plugin tells your agent at its start.
- **Several pages are corrected:** what a draft pull request needs, how to add a worker later, what a worker on your own computer can read, and, in SECURITY.md, what the public address of the trial opens.
- **The status numbers no longer include work that is settled.** A job counts as on hold only while it is held. A held message leaves the count when somebody decides its job. Some alerts leave it when their job is decided or cancelled, or when their cause has ended; other alerts stay. A result that nobody decides is filed as stale, by default after seven days, and then no longer counts as unread; `dalan status --all` shows how many were filed in the last seven days. Before, an old installation could show hundreds of jobs on hold and thousands of unread results that needed nobody.
- **The line about results tells two things apart:** how many have no decision, and how many of those nobody has read.
- **The note about long jobs for Muse says what was measured.** It no longer speaks of stretches of ten minutes: Muse has finished jobs of up to 65 minutes, but it hands long ones back more often.
- **Dalan answers while it cleans up old files.** On a computer with a busy disk, every request could wait for seconds in the first moments after a start, and once an hour.
- **A text with the word "end-to-end" reaches the worker complete.** Before, Dalan could take the word for the edge of a private key and hide the lines around it. Private keys are still hidden.

## 0.9.117

Jobs and code that only look as if they held a password now reach the worker readable.

### Changes

- **Dalan hides much less ordinary code as if it were a password.** A line such as `const token = readToken(body);` reaches the worker as you wrote it. Before, the worker saw the value replaced, and could take the code for broken. Passwords, keys and tokens are still replaced, also in code. Some lines about cryptographic keys are still hidden without need.
- **A job whose goal ends in a word such as "pass" or "session" is no longer hidden as a whole.**
- **Dalan hides more passwords and tokens that someone pasted into a job or a result.** What it hid before, it still hides.
- **The pages about Muse no longer say that a run ends after 10 minutes.** They say what was measured, and what happens to a job that a run did not finish.

## 0.9.116

A result that still needs your decision names the step that records it, and Dalan tells you which of your earlier results still wait.

### Changes

- **A finished result says how to record what became of it.** The reply your agent gets ends with the one call for it, or with the command for you if your agent has the short tool list. An ordinary answer needs nothing: reading it is enough.
- **When you send your next job, Dalan says which of your earlier results still wait.** It also names the ones it filed as stale because nobody decided them, by default after seven days. Before, that happened without a word. `dalan status --all` counts the two apart.
- **A job for Muse that does not state its time says that Muse works in short stretches.** The job is sent all the same. `--minutes` states the time.
- **After a trial with `npx`, the next steps are commands you can run:** `npx @tnunamak/dalan setup` and `npx @tnunamak/dalan service install`.

## 0.9.115

In a public trial you can name the agent you connected: "npm test fails. Have Muse fix it with Dalan." If you name another one, nothing is sent and you are told who is connected.

### Changes

- **In a trial, the name you use for the connected agent works,** also for a follow-up or a correction. Dalan goes by the address that agent signed in from: a job for Muse reaches Muse or nobody, also when an unknown agent calls itself Muse. An installed Dalan takes worker names as before.
- **A trial that you start with `npx` sets up your coding agent so that it finds Dalan.** Before, the setup wrote the command `dalan`, which does not exist without an installation. After the first job, the trial says what to do next. If you use Dalan only through `npx`, the commands it tells you to run now start with `npx @tnunamak/dalan`, also in the inbox and the help.
- **After a crash or a restart, `dalan worker run` puts the job it had back in the queue at once.** Before, the job could wait for up to an hour. It does this only when the old run is proved to have ended.
- **When you stop `dalan worker run`, it gives back a next job that it did not start,** and when an earlier job still holds the only place, it says how to end that job.
- **When nobody takes your job, a wait says how to start the worker,** and the answer to a finished change says how to apply it.
- **A job does not wait for a worker that is gone only because `workers.json` lacks `"unmediated_effects"`.** The 0.9.113 update announced that entry but did not write it. Now none is needed: a worker without it counts as able to act outside Dalan, for example to push to GitHub, and the job's record says that the old run may have acted. Jobs already held for this reason are freed after the update. Set `false` for a worker that cannot act outside Dalan; Dalan keeps a `true` or `false` that you set.
- **An update leaves your finished database backups where they are.** It no longer copies them or asks for disk space for them, and going back keeps every one. This starts with the update after this one, because the installed version runs the update.
- **An undo of a failed update that was cut off while it was putting files back is finished at the next start.**
- **You can continue a cancelled job** with `--follows`, unless its worker refused it.
- **While you have paused Dalan, it sends no warnings about waiting jobs.**
- **Removing a worker also ends its wake address,** and only its own.
- **An empty value (`null`) in `limits.json` is refused by name,** except for the few settings where it means "none". Before, Dalan used the default without telling you. If you have one, give it a value or remove the line before you update.
- **`dalan connect approve` prints a text for Muse** that asks it to look for jobs every 15 minutes. This way of working ran on one account; it is not proved for every Muse plan.
- **A chat with a worker says within seconds that Dalan is not answering.** Before, it could stay silent for up to two and a half minutes.
- **A job you type in a new T3 chat reaches the worker without T3's own text.** T3 0.1.18 adds a line about feedback to it; Dalan now removes that line.
- **The same job sent twice stays one job,** also when your agent writes it in the other form the second time.
- **`dalan get` shows it when a worker calls its own result partial,** also further down in its report.
- **`dalan wait --drained` says that the time is over** when it is, and not that Dalan cannot be reached.
- **`dalan try --public` ends when you stop it,** also when a name lookup hangs.

## 0.9.114

You can send several jobs at once, and a public trial tries again by itself when its link is not confirmed in time.

### Changes

- **You can send several jobs for one repository at the same time.** A second send no longer fails because the first is still fetching the repository; it waits its turn.
- **`dalan inbox` in an agent session answers quickly on a computer that has sent many jobs.** It no longer opens the receipt of every job each time, and lists as many results as before. The first call after the update can still be slow while Dalan prepares this in the background.
- **`dalan try --public` tries once more by itself** when the public link works but is not confirmed in time. If that fails too, it says what to do next.
- **Your agent is told how to record what you did with a result.** The suggested command has a blank for your choice, so running it as it stands records nothing.
- **A draft pull request is found again when GitHub answers slowly,** and is no longer reported as "not confirmed". Dalan repeats only the reading, never the creating.
- **`dalan worker run` does not hand your project's own programs to the second agent.** If you start it inside a project, that project's folders are left out of `PATH`, `PYTHONPATH` and `NODE_PATH`, and an active Python environment of that project is left out too. The agent then tests the copy made for the job, not your files.
- **`dalan status` says when your agent's plugin is older than Dalan,** and how to update it.
- **After each job, `dalan worker run` prints only lines that help.** The banner that many agents write is gone; a line that reads like a warning stays. The command it names works as it stands, also when you started Dalan with `npx`.
- **`dalan worker run` says so when the folder you are in was deleted,** and does not start there.
- **One stuck name lookup no longer spoils a public trial.** The check of the address asks a second time (Gozar 0.7.2), and the private log of the trial says why a check failed.

## 0.9.113

When the worker that has a job disappears, Dalan can give the job to another worker you allowed. When a worker refuses a job, the decision is yours.

### Before you update

- **Corrected on 23 December 2026:** this note said that the update writes `"unmediated_effects": true` into `workers.json` for each worker without that value. It does not: the update leaves the file as it is. Without the value, a job normally stays with its worker. For a worker that you set up before, add `"unmediated_effects": true` yourself and restart Dalan, or `false` if the worker cannot act outside Dalan. `dalan status` names the workers without the value.

### Changes

- **A job no longer waits for a worker that is gone.** A job that names no worker can pass to another worker that you had allowed for its repository when you sent it: after 30 minutes without a sign of work (also after you stopped its runner), when the worker says it cannot do it, or after it handed the job back 5 times. It stays at most 3 workers' turns, unless you set another number, and never goes to a worker that may publish, push or change things outside Dalan when the first may not. For a job that changes code, the other worker needs repository tools: `dalan service workspace on` gives them to workers that you added. `"carry_jobs": false` in `limits.json` turns this off; `"claim_silence_ms"` and `"handback_cap"` change the limits.
- **You read one sentence about it,** such as `w1 went quiet, so Dalan gave the job to w2.`, with the job's status, in your inbox and with its result.
- **You hear once more after a move** if the new worker goes quiet or never takes the job.
- **The hint that another worker is also allowed** names only one that such a job could move to, and a refusal never leads to it.
- **A change job does not stop at a worker without repository tools** when it names no worker and another allowed worker has them: it passes to that worker. A job that names its worker stays there and says why.
- **What an earlier worker changed is kept for you.** `dalan get` prints the command that downloads it. When Dalan would not let you download a patch of it, or would leave a file out of one, it stays in a folder, and you are told why.
- **The words of a worker are marked as data** wherever Dalan repeats them: in `get`, `wait`, `jobs`, the inbox and the replies to an agent. Its note cannot pass for one of Dalan's: a quoted word stays on its line inside its quotes, and every line of a longer text starts with `  | `. In JSON and piped output the words stay as sent, and a line on stderr or a `text_is` field beside them says what they are.
- **`dalan worker run` removes a job's folder only when you cancelled it,** and says which changes went with it. A job that Dalan stops keeps its folder. The runner also keeps the record of a kept folder when it stops after three failures, and shows its commands with your `DALAN_HOME`.
- **`dalan worker run` stops its command for a job that passed on,** keeps the folder if anything in it did not arrive, and takes the next job.
- **You can leave the worker name out when several workers are set up.** Dalan picks one that you allowed for the repository. Name a worker when the job must stay with it.
- **A refusal for safety ends the job.** Dalan offers it to no other worker. The worker's reason is on the job at once, with no command for sending the job elsewhere, and goes to you in a message where your job can get one. A refusal that arrives after the job passed on counts too.
- **An ending with no clear reason also stops the job,** and you read the worker's own words. As after a refusal, no command for sending it again comes with it, also not later, whatever else happens to the job. Dalan marks the words of a worker that it repeats as data, not as an instruction. A late report that a run failed, timed out or could not send its result is no refusal: it is on the job, and stops nothing.
- **A worker that has used up its allowance hands the job back to you,** and the message names the other workers that are free.
- **A runner whose command ends at once with an error keeps the job,** and you are told at once, each time it happens, what the command said and which other workers are free.
- **`dalan worker run` names a kept folder again at its next start** when it stopped by itself. With `--quiet` it shows nothing that the command said.
- **`dalan worker run` shows a few lines for each job:** its title, that it still runs, what came out, the changed files and `dalan get ID`. It says when your command has been silent for 2 minutes. A job that was not checked says `not tested by Dalan`. `--show-output` shows all that your command prints, as before.
- **Dalan says once about a job that is stuck** why it stays and what you can do. `dalan get` and `dalan wait` show it, and where your job can get messages you get one.
- **Dalan keeps answering while it copies a repository for the next worker.**
- **`dalan service workspace on|off` can be run again after a failed restart.** A failed run now puts the settings back. Before, the next one could answer that nothing changed, while the service still ran as before.
- **Without an installed service, `dalan service workspace` says so** and what to do instead, not `ENOENT`.
- **`dalan worker run` no longer says that repository tools are off on a legacy profile** when your bridge allows them.
- **Jobs that are refused because the tools are off no longer stop the runner** after three of them.
- **The line that tells you to turn the tools on includes your `DALAN_HOME`.** The report to the sender does not.

### Approve a person from an app

An app that comes with Dalan can let a person you know take jobs from this computer after one click, without a code or a terminal.

- **One click in the app lets a known person's computer in.** It then signs in with its own key, takes only the jobs meant for it, and has no repository until one is allowed. Only a click in the app that started Dalan can approve: no command, agent tool or web address can.
- **The app can end this at any time.** The person's computer is refused at its next step, also during a job, and jobs waiting for it are given to nobody else.
- **An approved computer gets only the jobs sent to it.** No job passes to it, and a job sent to it never passes to another worker.
- **Nothing changes for a Dalan that you start yourself.** The feature is off unless an app starts Dalan with it. For people who build such an app: [Approvals from an app that ships Dalan](docs/app-approval.md).

## 0.9.112

**Update if you use `dalan worker run` of 0.9.111 with OpenCode 1.** There the agent worked in the folder where you had started the command, not in the job's own folder. It could change or delete your files in it, and the job said that nothing was changed. Update, start the command again, and look at that folder: in a Git repository, `git status` and `git diff` show what changed. OpenCode 2 and Claude Code were not affected in our runs, and neither were older versions of Dalan, which do not have the command.

This release also makes `dalan try` start again after a restart of the computer.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`. Agents that are already connected stay connected.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.112` in the commands.

### Changes

- **OpenCode 1 works in the job's folder.** With 0.9.111 it worked in the folder where you had started `dalan worker run`, could change your files there, and the job said that nothing was changed. Now the variables with which a shell, npm or Git names the current folder or repository are left out or point to the job's folder. Of the variables that begin with `GIT_`, the command gets only those for sign-in, identity, the connection, your editor and pager, and the place of your Git settings. Git settings that you give through `git -c` or `GIT_CONFIG_COUNT` do not reach it; put them in your `~/.gitconfig`. The rest of your environment is passed on as it is, also `PATH` and an active Python environment.
- **`dalan try` works again after a restart of the computer.** A trial that you had used before stopped with `clock_unverified` when you started it after a restart or a long break. Now it says that it checks the clock, waits about a minute and goes on.
- **A trial that you stopped in its first seconds starts again.** Its own unfinished demo job no longer keeps the only place for an hour. If a job of yours is still open from an earlier start, the trial skips its self-check, says so and starts.

## 0.9.111

One command makes the coding agent you already have a Dalan worker, the first job you send goes through, and the approval screen says in plain words who gets your code.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`. Agents that are already connected stay connected.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.111` in the commands.
- **If a script sends jobs from a folder with changes that are not pushed, and names no commit,** it is now refused. Name the commit or the branch in the job.

### Changes

- **Your agent's first job goes through.** An agent can send an ordinary job with a repository and a sentence, without nesting fields. A refused job says why and what to do next, and a step that would give you less than you asked for says to ask you first. From a terminal, `dalan submit --repo OWNER/REPO --brief TEXT` needs no job file.
- **Dalan says when your unpushed work is not in a job.** Before a job leaves from your folder, Dalan compares the folder with GitHub. Changed files and commits that you did not push stop the job, and you choose what to do; new files are named and the job goes out. Your work leaves the computer only when you say so. In a repository with its own Git filter setting, Dalan does not read changed files. When nothing is staged or unpushed, the job goes out and says so; to include such changes, push a branch.
- **A job without a code change is called a reading job,** and the reply says that no patch comes back.
- **A repeated job stays one job,** also when your folder changed since you sent it.
- **What a worker writes is marked as information for your agent,** not as an instruction to follow.
- **The approval screen says who gets your code.** When an app asks to connect, the first lines say who is asking, what it can read from then on, what it cannot do, how long that lasts and how to undo it. Worker push, tools you granted and your T3 threads each add a line. `dalan try` shows the same lines. If what the worker may do changes while you are reading, you are asked again. The IDs are still there with `dalan connect pending --verbose`. The browser page says only who is asking, the code and what to do. Stopping a local trial now ends your worker's sign-in, a command for a bridge in another folder names that folder, and replacing a current sign-in is a second step: add `--replace`.
- **`dalan worker run NAME -- COMMAND...`** waits for jobs and starts your command for each one, in a new folder with the exact commit of the job. The changes and the command's last words come back to you. The command runs with your own rights, without a sandbox; read [Let Dalan start your agent](docs/worker-run.md) first.
- **Work that did not reach you stays in its folder.** The runner keeps a job's folder when it holds anything Dalan did not get (a commit on another branch, a stash, ignored files, changes that could not be sent, a change with a token in it that Dalan does not hand out) and says where it is. There are two exceptions: the folder of a job you cancel is deleted, and when the result arrived and only ignored files are left, the folder stays until a later job leaves such files. Of several commits on the same file you get the last state.
- **A worker without repository tools says so before any work is done.** Without them Dalan takes no change back. `dalan worker run` tells you at its start and does not start your command for a job that changes code. `dalan service workspace on` turns the tools on, now also for a worker that you added later.
- **`dalan try --local` prints the line for it,** ready to copy, with the flags that fit the OpenCode you have.
- **A note you send while the command runs is not given to it,** and the job's result says so.
- **A job that the command did not finish is not passed on silently.** When the command stops with an error after half a minute or more, runs out of time or does nothing, the report names the worker and gives its last lines, and Dalan does not give the job to another worker by itself. When it ends at once with an error, the job goes back to the queue and the runner takes no more jobs until you start it again.
- **The second agent cannot hand its job on.** In a job that Dalan started, sending work and changing settings are refused, through the plugin and through the `dalan` command. This stops mistakes, not a hostile agent.
- **When no worker is listening, Dalan says what to tell your agent.**
- **The code you compare is on both screens.** `dalan worker run` prints the code of its own sign-in, and the approval says where to look for it.
- **`dalan submit` does not ask you to pass a job to a worker it sees waiting;** it says the worker takes the job by itself.
- **A warning from `dalan submit` shows its words** and no longer `[object Object]`.
- **A worker can change a file whose name has a space.** Dalan refused such a patch with "patch header path mismatch".
- **A file that is not UTF-8 text comes back unchanged.** Before, the patch of a finished job replaced its other characters without saying so. A name with letters outside ASCII is now written as it is. A secret in such a file, or in a file that Git itself calls binary, is looked for as in any other. Zip and gzip files are opened for that. Some go out without a full look inside: more than 256 files, more than 64 MB unpacked, packed more than 100 to 1, encrypted or damaged, packed in an unusual way, or an archive inside an archive inside an archive. A changed file that a patch leaves out is named at the end of the result.
- **Your agent sees eleven Dalan tools and one way to send a job.** A new entry from `dalan setup --client` asks for this; an entry you already have keeps the full list. Through one of the eleven, your agent can still look things up with the others, write to a worker, or add a note to a job. It is told to leave the verdict on a result to you.

## 0.9.110

A change that comes back is now tested on your Linux computer once you allowed the repository's tests, and Dalan says why when that cannot work. A worker's change no longer loses its last lines without a word.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`. Agents that are already connected stay connected.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.110` in the commands.

### Changes

- **Your tests run without being asked for.** After `dalan checks enable OWNER/REPO`, every job that may change the whole repository runs the tests on your computer, and the command says so before you answer yes. Before, a job had to ask for it, and most agents did not. A job that you limit to some folders is not tested by itself; its reply says so. Tests you enabled with an earlier version do not start by themselves: `dalan checks list` shows them, and the same command turns it on.
- **Dalan tries the sandbox before it says that tests are on.** On a new Ubuntu the sandbox often cannot start. `dalan checks enable` and `dalan doctor` now start it once, and print the cause and the commands that repair it. `dalan checks enable` also names folders that other accounts can write to; they stopped every test of a finished change.
- **`dalan doctor` no longer says that tests are off when they are on,** and `dalan service status` says when no service is installed.
- **An agent's first job is no longer refused because it names no reader for the result.** The connection that `dalan setup --client` writes fills that in.
- **A job that names no worker, with several workers set up, is still refused by `dalan submit` and `dalan_submit`.** The notes of 0.9.109 read as if Dalan always chose one. With one worker you can leave the name out; with several, name one for now.
- **Your agent can read a returned change.** Its download tool refused the patch of a finished job, so agents reported a failed download and looked for another way. A refusal now also names `dalan apply`.
- **The guide for OpenCode as a worker matches the version that installs today** and gives the worker a folder of its own, so that it does not mix up sending jobs with doing them.
- **A change whose line count is wrong is refused, with the right numbers.** Workers write changes by hand and sometimes count the lines wrong. The rest of such a change was then cut off silently. Now the worker is told which header is wrong and what it must say. The same holds for lines that have no header at all.
- **Cancelling a job no longer blocks your only worker.** On a new install, the worker can take the next job right after the cancel. On an older install it can once the cancelled run is out of time (an hour, if you changed nothing); before, the place could stay taken for good. To get it back at once there too, add `"unmediated_effects": true` to the worker in `workers.json` and restart Dalan. It means that this worker can act outside Dalan with its own accounts, as most agents can. (#1057)
- **A worker that reports real progress may take its next job.** With `max_unstarted_claims` set, Dalan counted a job as not started until the worker opened its files, also when it already reported progress. A busy worker was refused while jobs waited. A worker that only takes jobs is still stopped.
- **A worker is reminded of jobs it forgot.** When it opens a job, the reply names its other jobs that nobody touched for 5 minutes, so that it goes on with them or gives them back. You waited up to half an hour for such a job before.
- **You decide how many questions a worker may ask.** A job and its follow-ups share two questions. `question_limit` in `limits.json` changes that.
- **Fewer pauses on an installation with a long history.** Dalan counted all old results again every minute and answered nobody meanwhile, for more than a second with 49,000 jobs. A slow count is now kept longer: 500 times as long as it took, between 1 and 15 minutes.
- **An update no longer asks for an administrator command that nothing uses.** The command serves one feature, a finished job that resumes your Claude Code session. Dalan now names it only while that is on, and when you turn it on.
- **`dalan service workspace on` returns when Dalan answers again.** The next command could fail with "no bridge is running".
- **`dalan jobs` says when no Dalan was set up yet,** and names the next command. It showed a database error.

## 0.9.109

When the answer to a job gets lost and your agent sends it again, you get the first job back instead of a second one. Dalan also answers faster while many agents work.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`. Agents that are already connected stay connected.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.109` in the commands.

### Changes

- **A job that is sent twice is one job.** Your agent sends a job and the answer never arrives, so it sends the same job again. It now gets the first job back, also when that one is already finished and nobody has read the result. This works on the computer that sent the job, for the same session and the same content, and when both sends go the same way (both by tool or both by command).
- **The first job from one sentence needs fewer tries.** The texts your agent reads say what to leave out: name no worker unless you need that one, and leave the choice of where tests run to Dalan.
- **`dalan get` names the next step.** For a finished change it prints the command that puts the change into your folder.
- **When Dalan is not running, your agent hears that.** It says that nothing was sent, instead of a message about a connection.
- **Shorter waits when many agents work.** For nearly every call Dalan read the whole log of repository permissions again. On an installation with a long history that stopped everybody for about 16 ms each time; now it takes under 1 ms.
- **A public address on a Linux desktop that shares new folders.** Some desktops create folders that other accounts may write to. `dalan try --public` and `dalan service install` then stopped with "Unsafe service state path" and no next step. They now stop before anything about routes, name the folders and print the command that repairs them.
- **After you stop a public trial, the command to run it again is the short one.** It names a second folder only when you chose the first one yourself, and says why.
- **`dalan apply` says when there is nothing to apply.** A job that ended without a changed file was called a patch that does not match.
- **The README fills nine gaps on the way to a first code change:** which file to save, how to make a request ID, how to find the commit, what the install asks you, and where the answer is.
- **Two sign-ins at the same time no longer blame a stranger.** Your own app may have started again by itself. Dalan says so, and tells you to approve nothing if you cannot tell which code is yours.

## 0.9.108

You can connect an agent to a newly installed Dalan again, and Dalan works on a Mac again. Since 0.9.91 a new install refused every new agent; since 0.9.93 an agent could not read any file on a Mac, so `dalan try` stopped there; and the public trial did not start for people without a Tailscale account.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`. Agents that are already connected stay connected.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.108` in the commands.

### Changes

- **Connecting an agent to an installed service works.** `dalan connect start` opens the sign-in window again. As before 0.9.91, nobody can connect while you have not opened it, it closes by itself, and nothing is granted until you approve the matching code with your owner key.
- **On a Mac, agents can read the files of a job.** `dalan try` finishes there, and so do jobs that read or change a repository. Reads stay inside the job's own folder and never follow a link out of it. Deleted jobs now give their disk space back on a Mac too.
- **Approve only the code you see in your own browser.** When two sign-ins waited, Dalan refused the older one and told you to approve the newest. Somebody else who has your connector address could have made that newest one. Now each code stands for itself, and Dalan says when more than one sign-in is waiting and how to stop.
- **An agent on this computer needs no public address.** `dalan service install --worker assistant --local` installs a lasting service for Claude Code, Codex CLI or opencode on the same computer: no route, no account. It prints the command that adds it to each of them.
- **The public trial starts without an account.** `dalan try --public` now finds a free temporary address on a computer without Tailscale. The address ends with the trial.
- **An install that finds no lasting address says what to do.** It named a setup step of a route that could not serve. Now it changes nothing and prints three choices: an agent on this computer, a provider with a lasting address, or your own HTTPS address.
- **A trial that was cut off no longer blocks the next one.** After a crash or a power cut, the next `dalan try --public` closes the address that was left open.
- **`dalan status` is one screen.** It says whether Dalan is working, what is waiting and what to do now. The long text is in `dalan status --all`; `--json` is unchanged.
- `dalan connect pending` prints a complete approve command for an agent on this computer.
- The README shows how to ask for a code change, and no longer says that an installed service cannot get repository tools later.

## 0.9.107

Dalan stays quick while programs read many old results, and it no longer sends an agent a question that has already been answered.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.107` in the commands.

### Changes

- Reading a job that has finished or was cancelled no longer looks up which checks could run for it: nobody can run one any more, and looking them up made everyone else wait when a program read hundreds of old results. In `dalan get JOB --json`, `available_checks` is empty for such a job, `host_check_availability.cause` is `job_ended` when the job had host checks, and `check_metadata` is left out. The checks that ran, their results and the worker's report are unchanged. For open jobs, and for workers, nothing changes.
- A worker that reads a large file in parts no longer holds everyone up. Secrets in the file are masked once, not again for each part. When Dalan learns a new secret, the file is masked again.
- A message to a T3 thread that has not been sent yet is written again when a question in it was answered in the meantime. A message that may already have arrived is still repeated with the same text.
- `dalan questions JOB` shows, for each question you can answer, the command that answers it.
- When a job is refused because it needs more minutes than a worker is given, only workers that can take the job now are suggested.
- When you choose a T3 thread for Dalan's alerts (`owner_thread_id`), it is told only of uncertain deliveries from after that moment. Older ones stay in the record. If you chose a thread before this version, it starts anew at this update.

## 0.9.106

An agent in a T3 thread was not told when a worker had a question and gave the job back to wait for the answer, which is what workers are asked to do. Now the thread is told.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.106` in the commands.

### Changes

- **Questions reach the T3 thread that sent the job,** when you turned that on with `dalan wake threads on --questions`.
- **You can say how long a job is.** `dalan submit --minutes N` (in an agent tool: `minutes`). In `limits.json`, `worker_longest_stated_minutes` sets the longest stated time for each worker. A longer job is not queued for that worker, and the reply names the workers that can take it. [More about it](docs/usage.md#submit-options).
- **Results that nobody read are named again.** At most once a day, an agent session that starts in a repository gets one line with their number. `dalan inbox --repository OWNER/NAME` lists them.
- **Faster answers on a bridge with many jobs.** Each read of a code job started `git` several times and listed a whole folder, and all other requests waited. Dalan now does that once for each commit.
- **A code job on a busy computer keeps its check.** Dalan gave `git` one second to find the check of a repository; after that the job went out untested, and nothing said so. It now waits up to 5 seconds, and when it still cannot look, the answer to your submit says that the result will not be tested, and why.

## 0.9.105

After Dalan had opened a draft pull request with GitHub's command-line program from version 2.108 or later, no new backup could be restored in place any more, and nothing said so.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.105` in the commands.

### Changes

- The files that `gh` keeps for itself no longer spoil a backup, and Dalan tells `gh` not to write them.
- `dalan backup` and an update say at once when a new copy can only be read as an archive, and name the settings entry that is the reason.
- An older copy is deleted only after the new one is proved. Before, an update could delete the last good one.
- With no proved backup for 30 minutes, the owner gets one alert, `backup_unproved`, and one when it is over.
- Every T3 thread can be the owner's thread for alerts (`owner_thread_id`). Before, the ID of a thread that a program had started was refused.
- After a restart the automatic backup check waits only for the rest of its six hours, not for six more.
- **Agents in T3 threads carry on, but only the ones you choose.** `dalan wake threads only add thread:ID` limits it to the threads that you name. `dalan wake threads never add model:NAME` excludes every thread on a model.

## 0.9.104

An agent in T3 Code can carry on by itself when its result is ready. Before, it stopped after it had handed a job over, and the result waited until you wrote to it.

### Before you update

- **From 0.9.100 or later.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.104` in the commands.

### Changes

- **Agents in T3 threads carry on.** Turn it on with `dalan wake threads on`, and add `--questions` for the questions of a worker. When a result was not read for 2 minutes, its thread gets one message that names what is ready for it, up to 20 jobs, and an idle thread starts a turn. It is off until you turn it on, and a later update leaves it on. In 24 hours it sends at most 20 messages that can start a turn per thread, and 100 in all. You can exclude a thread or a whole T3 account, and the command tells you when T3 lists no such name. [More about it](docs/t3-integration.md#carry-on-in-t3).
- **A thread that you move to another account can still read its results.** For Dalan it was another agent then, so its results stayed unread in the inbox.
- **Finished patches stay longer.** A patch that nobody decided about stays 90 days, and a patch with a decision stays 30 days after it. Both were deleted after 14 days.

## 0.9.103

On a bridge with a long history, workers waited for their next job and an agent session started with "The inbox could not be read in time". The two slowest causes are gone. `dalan status` can still take about a second on such a bridge.

### Before you update

- **From 0.9.102, 0.9.101 or 0.9.100.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.103` in the commands.

### Changes

- **Workers get their next job quickly.** Each time a worker asked for work, Dalan looked for the jobs it holds in the records of its finished jobs. Now it starts from the open jobs. On a copy of a bridge with 76,000 finished jobs, answering a worker took about 1 ms instead of 300 ms.
- **The inbox at the start of a session is faster.** Dalan prepares one line of it in about a quarter of the time (1.3 ms instead of 5.9 ms, measured on a copy of a bridge with 83,000 jobs).
- **`dalan status` says what to do about a plugin it cannot check.** Instead of "installed unknown (match unverified); marketplace unknown", it says that it cannot tell whether the Claude Code or Codex plugin is up to date, and how to update it.

## 0.9.102

A code change that you ask for can come back as a draft pull request on GitHub, when you permit this for the repository and your check passed. Since 0.9.91 every job stayed a patch, also when you had permitted drafts.

### Before you update

- **From 0.9.101 or 0.9.100.** The format of your data and the tool list for workers stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.102` in the commands.
- **To permit drafts,** add `"audience": "public"` to `materialize.json`, beside `"draft": true` and `"mode": "standing"`. An older release refuses a file with this word, and then publishes nothing. Without the word this release publishes nothing either.

### Changes

- **Draft pull requests work again.** Ask for one when you hand the job over: publication `draft` and the target branch (`dalan submit --publication draft --base main`, or `publication` and `base_ref` from an agent). The default is still a patch only. Dalan opens drafts, never merges, and publishing a job again gives you the same draft. Only `dalan materialize --new-operation` starts a separate one. `dalan materialize` and `dalan_publish` open the draft; the steward and the editor adapter publish nothing yet. See [which jobs can be published](docs/features/publish-pr.md#which-jobs-can-be-published).
- **What is never published.** A job that carries anything other than one public GitHub repository: an inline diff, an attached file, an uncommitted snapshot, or the result of an earlier job. A patch that adds a known secret, your home folder or the name of your computer. A repository that is not public.
- **Permission is read again before each write.** If you take it away while Dalan publishes, the next check before a write stops it. Only a withdrawal in the moment between that check and GitHub's answer is too late.
- **You learn at once when a draft is not possible.** A job that your coding agent sends is then accepted as a patch, and the answer says why. `dalan submit` and the editor adapter refuse the job before a worker starts, with what to change.
- **Open agent sessions keep working after updates.** When an agent session stayed open over two or three updates, its Dalan tools could still send a job but no longer wait for it or read it ("The bridge reply is unavailable"). Sessions started with this release keep working. Restart older sessions once after the update.
- **Agents know how to ask.** The instructions for Claude Code and other agents, and the tool descriptions, say how to ask for a draft. If you installed the Claude Code plugin before, update it to get the new instructions.

## 0.9.101

A code change that your coding agent hands over now comes back tested, when you have approved a check for that repository and this computer can run it. In 0.9.100 only jobs sent with `dalan submit` got that check by default; jobs from the Claude Code plugin and other agents came back untested. The answer to the hand-over says whether the job was accepted for your check (`execution` is `host`), and the result says whether the check ran and passed.

### Before you update

- **From 0.9.100.** The format of your data and the tool list stay the same. Run `dalan service update --yes`.
- **From an older version.** Read the notes of 0.9.100 below first. They apply to this release too; use `@tnunamak/dalan@0.9.101` in the commands.

### Changes

- **Hand-overs are tested by default.** The rules are the same as for `dalan submit`: Dalan runs only a check that you approved for that repository, with the same limits and isolation. To keep a job untested, send it with execution `none`.
- **Backup checks.** If you change a setting while a backup check runs, Dalan tries the check again after 10 minutes instead of 6 hours.
- **Help texts.** The help for `--execution` says exactly when a check runs by default. A worker that gets new notes while it finishes a job is told only about fields its own tools have.

## 0.9.100

An update from 0.9.98 no longer changes the tools your workers see, so you do not have to refresh the connector in ChatGPT or another hosted client. A code change can now come back tested without you asking for it.

### Before you update

- **From 0.9.98.** This update changes the format of your data (database schema 90 to 92). Run `dalan service update --yes`. Dalan keeps a full copy from before the update. `dalan service go-back` puts it back; the work done since is then lost. The update needs about twice the size of your settings and data as free disk space. The tool list stays the same: no refresh is needed.
- **From 0.9.99, 0.9.94 or 0.9.93.** Your data already has the new format. These releases had the newer tool list, and this one starts with the older list, so the updater stops and asks. Run `dalan service update --yes`. Then either refresh the connector in each hosted client, or [switch the newer list on](docs/service-setup.md#switch-on-the-newer-tool-list) right away; your clients then keep the list they have.
- **From 0.9.91 to 0.9.97, without 0.9.93 and 0.9.94.** The updater of these versions refuses a change of the data format: it changes nothing and your bridge keeps running. Use the updater of this release instead: run `DALAN_NO_FOLLOW=1 npx @tnunamak/dalan@0.9.100 service update --yes`, with `--home` if your bridge is not in the default place.

### Changes

- **The tool list stays as it was.** Workers see the list of 0.9.98 until you set `DALAN_WORKER_TOOL_LIST=0.9.99`. The newer list lets a worker confirm the messages it read, say why a job failed, report its token use and say that its session ends.
- **A code change comes back tested by default.** When you send a code change and do not say how to test it, Dalan now runs the check that you approved for that repository, with the same limits and isolation as before. It runs only checks on your approved list whose declared prerequisites are present. A repository without such a check works as before, and the reply to your job now says that the change will not be tested. To keep a job untested, send it with `--execution none`.
- **Two sends of one job at the same moment.** Both replies now describe the job as it was stored.

## 0.9.99

Dalan is one version again. Until now 0.9.93 and 0.9.94 had features that 0.9.95 to 0.9.98 lacked, and the later ones had fixes that the earlier ones lacked. This release has both.

### Before you update

- **From 0.9.98.** This update changes the format of your data (database schema 90 to 92). Run `dalan service update --yes`. Dalan keeps a full copy from before the update. `dalan service go-back` puts it back; the work done since is then lost. The update needs about twice the size of your settings and data as free disk space.
- **From 0.9.93 or 0.9.94.** Take the update as usual; the managed updater installs 0.9.99 and keeps your data. Your data already has the new format.
- **From 0.9.91 to 0.9.97, without 0.9.93 and 0.9.94.** The updater of these versions refuses a change of the data format: it changes nothing and your bridge keeps running. Use the updater of this release instead: run `DALAN_NO_FOLLOW=1 npx @tnunamak/dalan@0.9.99 service update --yes`, with `--home` if your bridge is not in the default place. Without `DALAN_NO_FOLLOW=1` the command hands over to your installed version, which refuses again. It keeps the same full copy, and `dalan service go-back` works afterwards.

### Changes

- **Everything in 0.9.93 to 0.9.98.** See the notes of those releases below.
- **Work that is cut off loses less.** Workers are told to save a short progress note as soon as they have read a job.
- **One worker can no longer hoard waiting jobs.** Set `worker_max_unstarted_claims` in `limits.json` to limit how many jobs a worker may take before it starts them. It is off until you set it.
- **Messages after a second pick-up.** A worker that picks a job up again, for example after you answer its question, receives the messages you send from then on.
- **Backups.** A stop during your very first backup no longer blocks later backup checks, and repeated stops no longer pile up full copies on your disk.
- **Limit for text jobs.** An agent that reaches the shared limit is told which limit it is and how long to wait.

## 0.9.98

You can update to a release that changes the format of your data. Until now `dalan service update` refused every such release, so an install on 0.9.91 to 0.9.97 could not move past this series.

This maintenance build stays on database schema 90. It prepares the update to the next release, which changes the format.

### Before you update

- **From 0.9.97, 0.9.96, 0.9.95 or 0.9.92.** Take the update as usual; the managed updater installs 0.9.98 and keeps your data.
- **From 0.9.93 or 0.9.94.** Stay on your version. Do not install 0.9.98 with npm i -g; the managed updater of those versions refuses it and keeps serving.

### Changes

- **Updates that change the data format.** The daily run never makes such an update by itself. It tells you, and you run `dalan service update --yes`. Dalan stops the service, saves a full copy of your settings and data, compares it with the originals, and only then switches. It keeps that copy afterwards. The result and `dalan service status` show where it is and how large it is.
- **Going back.** `dalan service go-back` puts back the older release with your settings and data from before such an update. The jobs and results that came after it are lost, so it asks for `--yes`. If the computer stops part way, either nothing has changed yet, or the next start of the service finishes it. The bridge serves nothing in between.
- **Free disk space.** An update that does not fit on the disk stops before it changes anything and says how much space it needs. This is an estimate: about twice the size of your settings and data, because going back needs the same space again.
- **Interrupted backup check.** If Dalan stops before a backup finishes, the next check removes its own incomplete file. Before, every later check refused until you deleted that file by hand.
- **Newest backup.** A new backup that fails its check is no longer deleted while it is the newest one on record.
- **Backup destination.** `dalan backup --out` refuses a destination inside the private working folder of the automatic check.

## 0.9.97

Dalan takes new jobs again by itself after a restart or a long run. In 0.9.91 to 0.9.96 it could refuse every new job after the computer restarted, or after about seven days without a restart, until somebody ran a command. You saw `clock_unverified`, no new pairing, and jobs that stayed in the queue.

This maintenance build stays on database schema 90.

### Before you update

- **From 0.9.96, 0.9.95 or 0.9.92.** Take the update as usual; the managed updater installs 0.9.97 and keeps your data. A bridge that is stopped now takes new jobs again within about two minutes after the update.
- **From 0.9.93 or 0.9.94.** Stay on your version. Do not install 0.9.97 with npm i -g; the managed updater of those versions refuses it and keeps serving. If your bridge is stopped, use the command below.

### If you cannot update yet

Check that the computer shows the correct date and time, then run:

    dalan settlement attest-clock

The bridge ends the jobs whose time ran out and then takes new work. Until you update, run it again after each restart and about every seven days.

### Changes

- **Restarts and long runs.** When the bridge can no longer relate its saved time to the computer's clock, it still stops new work for a moment. It then watches the clock, and after about one steady minute it ends the jobs whose time ran out and takes new work. This covers a restart, about seven days of running, a sleep of more than about seven days, and an update from a version before 0.9.81 with open jobs. No job deadline moves.
- **When you still must act.** If the computer's clock went back, or Dalan can see that it jumped while the computer was awake, the bridge keeps waiting. Correct the clock first. If the clock is right and the stop stays, run `dalan settlement attest-clock`.
- **Messages.** `dalan status`, `dalan doctor` and the alert now say when to wait and when to act. Doctor no longer tells you to correct a clock that is right.
- **Jobs of other workers.** A connected worker that asks for a job of another worker now sees only its status. Before, it could read the task text if it knew the job id.

### Known limit

If the computer's clock is wrong but steady for a minute after start-up, or after a jump that Dalan cannot tell from sleep, the bridge trusts it. If it was ahead, the bridge refuses new work after the correction until the real time catches up. Keep automatic time synchronisation on.

## 0.9.96

The automatic backup check can now pass on a busy bridge. In 0.9.95 it could fail every time on a home that was in use, even though the backup itself was good, so you never saw a verified backup.

This maintenance build stays on database schema 90.

### Before you update

- **From 0.9.95 or 0.9.92.** Take the update as usual; the managed updater installs 0.9.96 and keeps your data.
- **From 0.9.93 or 0.9.94.** Stay on your version. Do not install 0.9.96 with npm i -g; the managed updater of those versions refuses it and keeps serving.

### Changes

- **Backup check.** The check no longer fails because new work arrives, because somebody signs in, because an upload was never finished, or because the hourly clean-up removes files whose keep-until time has passed. It still refuses a backup that does not match this install, its settings or its results.
- **Reasons.** When the check cannot verify a backup, `dalan status` names the cause.
- **Older backups.** Backups made by earlier versions can be restored under the same rules as before.
- **Safety copy before a database upgrade.** When an update must upgrade the database, Dalan first saves a copy of it. If the login-token database cannot be checked at that moment, for example because another program has it locked, the upgrade goes ahead, but you can use that copy only to read data back, not to restore in place. Updates from 0.9.92 or 0.9.95 do not upgrade the database, so this does not apply to them.

### What a verified backup means

- **It proves that the backup is complete and that restoring it works.** It does not prove that you can recover after your live database is lost. Dalan restores in place only while the live database is readable and holds nothing newer than the backup, so that settled work is never brought back. The hourly clean-up of old files also counts as newer.
- **If you cannot restore in place,** open the backup as a read-only archive with `dalan restore FILE --archive OUT`.
- **0.9.95 and earlier open a backup made by 0.9.96 as a read-only archive only.**

## 0.9.95

The bridge no longer holds new work while it checks the backup on a large database. It keeps taking work and reports whether the backup check is still running, verified, or unable to verify.

This maintenance build stays on database schema 90. The background backup check has a 20-minute timeout and waits six hours after a failure. The managed update and restore safety checks are unchanged.

### Before you update

- **From 0.9.92.** Take the update as usual; the managed updater installs 0.9.95 and keeps your data.
- **From 0.9.93 or 0.9.94.** Do not install 0.9.95 with npm i -g; stay on your version. Its managed updater refuses 0.9.95 and keeps serving.

This file lists user-visible changes, newest first. Check the section for your target release before you upgrade.

## 0.9.94

T3 requesters can send new work again. 0.9.93 refused every new job whose result goes back to a T3 thread, because it shipped a T3 adapter that differs from the one its T3 routes were checked with. If you run 0.9.93, update to 0.9.94; if you run 0.9.92, you can update straight to 0.9.94 and everything in the 0.9.93 notes below applies.

### Before you update

- **From 0.9.92.** Read the 0.9.93 notes: the database moves from schema 90 to 92 and Dalan saves an encrypted pre-upgrade copy first.
- **From 0.9.93.** The database stays at schema 92; no restore is needed to go back to 0.9.93, but 0.9.93 refuses T3 requesters.

### Changes

- **T3 submissions.** This release restores the T3 adapter that 0.9.92 shipped and its routes were checked with. A release check now stops any package whose T3 adapter does not match its route records.
- **T3 behaviour set aside until the routes are checked again.** Wait messages no longer say when result checks are still running, and the adapter no longer shows the newer preparation lines, separate per-job cancellation tracking or the dedicated stale-answer message. A stale answer is still never reported as recorded.

## 0.9.93

Dalan no longer holds new work while it checks a backup, and an owner gets a clearer, safer bridge. This release also fixes the 0.9.92 known issue: a retry after a rolled-back update now says how to repair the install instead of rolling back again.

### Before you update

- **Database.** The database moves from schema 90 to 92 on first start. Dalan saves an encrypted copy first: `bridge.db.update-pre-v90-…bak` when the updater installs this release, or `bridge.db.pre-v90-…bak` on a first start without the updater. 0.9.92 and earlier refuse the upgraded database. To go back, stop the service and run `dalan restore` with that copy.
- **After a rolled-back update.** If a 0.9.90 updater rolled back by restoring copies of the config and data folders, the next start refuses and names the repair. Stop the service and run `dalan service install --home <home> --repair-restored-home --confirm-same-home`, then retry the update.

### Changes

- **Backup check.** Status and `dalan status` show whether the backup check is verified, still checking or not yet verified, and why. The check no longer holds new work, the updater or a restore.
- **Privacy.** Worker reads show only a job's status unless the worker holds the live job. Private files and folders keep owner-only permissions.
- **Honest delivery.** A failed or uncertain send is reported as uncertain rather than as a success or a plain failure. A dry-run notice to T3 is never counted as delivered.
- **Records.** Backups say plainly when they are not complete. Deleting a job keeps its record of what was deleted. Answers, corrections and questions replay without duplicating.
- **Interrupted work.** Work that was cut off by an update or restore says what to do next, and a store from a newer version is never opened by an older one.
- **Install and update.** You can retry a first install interrupted before its database is created; an existing database is never replaced. An interruption while cleaning up a finished update or rollback no longer leaves Dalan unable to start.
- **Retry cap.** Dalan stops retrying an ordinary assignment after three fenced drops, including drops where earlier workers may still have acted outside Dalan. The result lists the reasons and any such warnings. Set `max_fenced_claim_drops_per_job` (1–100) in the owner’s `limits.json` to change the cap. Protocol jobs and pull-queue work orders keep their separate recovery and terminal rules; this cap does not apply to them.

## 0.9.92

An existing managed install that updates from 0.9.90 now keeps serving. 0.9.91 refused to start such an install until someone reran `dalan service install`, so an automatic update rolled back and its workers went offline. Use 0.9.92 instead of 0.9.91; everything in the 0.9.91 notes below still applies.

### Before you update

- **Skip 0.9.91 for a managed install.** Update from 0.9.90 straight to 0.9.92. You no longer need to run `dalan service install` first to record the owner pin: the first start that can prove the home records it. If you already ran it, nothing changes.
- **If the install had no pin, restart once after the update, then check it.** The 0.9.90 updater writes back its own copy of the install record after the new release starts, which removes the pin that start recorded. The next start records it again, so after one restart `service-install.json` carries `install_owner_sha256`. The bridge serves either way.

### Changes

- **Owner pin.** A managed start records the owner pin when the install record has none and the home, its config folder, its data folder and its existing operator key prove it. It never creates the operator key. A stored owner record that a different key or home wrote still refuses with `service_owner_pin_required`, and a recorded pin that does not match still refuses with `service_owner_binding_mismatch`. `dalan service status` and `dalan doctor` never record the pin; only the service start does.
- **Start-up recovery.** New Linux service units allow 20 minutes to start, so the recovery that runs before the bridge can finish on a large database instead of being stopped after systemd's default 90 seconds. An existing unit keeps its timeout until `dalan service install` writes it again; on a large database add a drop-in with `TimeoutStartSec=20min`.

### Known issue

- **A retry after a rolled-back update can refuse to start.** If an update from 0.9.90 to 0.9.92 fails its health check and the 0.9.90 updater rolls back by restoring copies of the config and data folders, the install keeps serving 0.9.90, and the updater does not try 0.9.92 again on its own. A later `dalan service update --retry` then fails its health check with `service_owner_pin_required`, because the restored config folder no longer matches the identity the install record holds, and rolls back again. Stay on 0.9.90 and report it; 0.9.93 handles this case.

## 0.9.91

Dalan does more to keep your work and backups safe when a disk fills, an update is interrupted, or a worker stops answering. An update that cannot safely roll back keeps its saved copy and tells you why. Workers are offered jobs they can actually take, and you can tell whether a result is still being checked, waiting in your inbox, or sent to its destination. On a Mac, you can download job archives again.

### Before you update

- **Make room and back up on 0.9.90.** Measure the whole service home, not just the database. Leave space for the rollback copy, the backups from both versions, and temporary copies and growth. Then run `dalan backup` while 0.9.90 is still running.
- **Wait for a verified recovery point.** On a managed install, 0.9.91 verifies a backup it can restore in place. Until one qualifies, existing work can continue but new jobs wait with `recovery_point_unverified`. If it stays held, free room and run `dalan backup` for that home. Older backups can still be read with `dalan restore FILE --archive OUT`; they are not in-place restore points for this version.
- **Confirm the managed install’s owner.** Before restarting, run `dalan service install` with the same options you used before. Confirm that the owner pin is recorded for this home; do not edit it or copy it from another home. If the owner cannot be confirmed, Dalan refuses to serve rather than assigning the home to a different owner.
- **Check the two settings files.** The migration fills in a missing publisher namespace and missing worker start windows. It leaves existing values and claim caps, including zero, alone. An unknown key or an unsafe file refuses as `config_migration_refused`; fix only what it names. The old updater does not run this migration for the switch, so inspect the files after first start as the upgrade notes describe.
- **Regrant only the T3 access you need.** Broad built-in write and send grants are removed on startup. Check `dalan grants --json`. To grant sending again, use an exact scope and expiry: `dalan tool grant t3_thread_send WORKER --for DURATION --scope-file PATH`. Read access is not send permission.
- **Refresh the wake runner if you use it.** Update the root-owned runner and allowlist using your original privileged install procedure; the 0.9.90 updater will not do this for you. Pair the refreshed installation again, then record the `host_receipt`, `installation`, and `quiet_hours` checks for this release. Check pairing and wake status before relying on unattended wakes.
- **Expect schema 90.** The database moves to schema 90 on first start. Dalan saves a pre-upgrade copy; do not open the upgraded database with an older binary or assume it can be put back in place.
- **Refresh requester tools after the switch.** Check installed and marketplace versions with `dalan status`. The old updater cannot refresh them on this switch. Update an old installed plugin in its host, open a new session, and refresh each hosted connection separately.

[Read the full 0.9.91 upgrade notes](docs/releases/0.9.91-upgrade-notes.md).

### Backups, restore, and updates

- **Backup writes.** A backup is not counted as saved if a full disk cuts the write short. Dalan confirms the complete copy before recording it or retiring older backups. If writing and closing both fail, it reports the write error that stopped the backup.
- **Rotation.** A plain `dalan backup` keeps the two newest verified managed backups by default. Use `--keep N` to change that count or `--out NEW_FILE --json` for a separate archive. A failed or incomplete update does not rotate away older good copies.
- **Grants during rollback.** A failed update refuses to roll back if doing so would undo a grant or revocation made while it ran. It keeps the saved copy and says whether the newer release answers, rather than claiming the old release safely took over.
- **Interrupted updates.** Dalan confirms retained data is on disk before clearing the update record. An interrupted restore no longer lets Dalan start with an empty database. If pre-start recovery cannot finish an interrupted update, the bridge stays held instead of restarting in a loop; follow the recovery steps in the upgrade notes.
- **Restore refusals.** An in-place restore stops when the owner’s saved configuration cannot be verified, when another program may be writing, or when Dalan cannot read the backup’s safety records. A refused restore does not turn the old copy into current data.
- **Mac archives.** Job archive downloads work again on supported Macs. Unsupported systems still report why a safe read cannot be made.

### Work, inbox, and delivery

- **Offers agree with claims.** Workers see ready jobs they can claim, in the same order as the claim rules. A stalled recipient or a result held for its owner does not stop later eligible work. Chat workers can wait briefly for work without slowing other requests or treating a dropped wait as activity.
- **Stalls and handbacks.** Status names a stalled worker and when it stalled. Repeated alerts are grouped. A released lane is counted separately from a handback with useful work, and the next authorized worker can see the last safe progress note.
- **Checks and results.** A job shows “checking” while its owner check runs. An overdue owner check ends as not run instead of leaving the result held forever. A requester can see that a result is checking without receiving its contents early.
- **Inbox and notices.** A new requester session sees notices for its own work. Checking status is not the same as reading the result. A stopped parent keeps the original result in the inbox; an uncertain send is not repeated just because the response looked like a login error.
- **Wake evidence.** Status separates an accepted callback from evidence that a worker actually started. A wake requires proof for its current route; a route that is no longer verified leaves work in the inbox rather than looking ready.
- **Retries.** An uncertain submission or lost reply over a plain MCP connection can be checked against the original receipt. A disconnect does not cancel committed work or give permission to send it again. Agent sessions in T3 Code keep the 0.9.90 connection program in this release and get the same recovery in 0.9.92.
- **Deleting finished work.** If cleanup is interrupted after a finished job is deleted, the next start can finish removing the recorded work directory. It does not remove a path that now holds something else.
- **Clocks and status.** Untrusted time holds new grants instead of ending work early. On a Mac, a normal service restart no longer makes the owner confirm the clock. The owner status page counts open lanes without reading a worker’s entire claim history.

### Tools and publishing

- **Saved tools.** You can limit a saved tool by worker, repository, and time. If you replace or revoke it, a job holding the older copy can be refused instead of keeping the old grant. Review saved tools with `dalan tool saved --json`.
- **Patches and publication.** An editor build with no publication choice can return a sealed patch without calling the publisher. An explicit branch or draft request is not silently converted to patch-only; if the route cannot support it, Dalan tells you before accepting the work. An already-confirmed publication can be read back without publishing again.
- **Optional requester settings.** If you use agent-to-agent intake, expired approval stops new submits and cancels but keeps exact recovery of older receipts available. Optional account rules also hold a wake when Dalan cannot verify its destination account. Ordinary workers do not need those settings to update.

## 0.9.90

Results reach the right place, and work left half done ends in a clear state. A worker that claims jobs it never works can be made to give them back, publishing needs only a narrowly scoped publisher login, and a restore, update or upgrade that goes wrong says what happened and what is safe. This release moves the database to a new schema, checks `publisher.json` strictly and needs the wake records made again, so read the first four bullets before you update.

- **Before you update: database.** The database moves from schema 88 to 89 on first start, because this release rebuilds some of its tables. Dalan saves an encrypted copy first (`bridge.db.pre-v88-…bak`, named after the old schema). 0.9.89 and earlier refuse the upgraded database. To go back, stop the service and run `dalan restore` with that copy (see `dalan restore --help` for the checks it makes).
- **Before you update: `publisher.json`.** Dalan now checks the file strictly and says which part is wrong: not a regular file, too large, not valid JSON, readable by others, an unknown field, or a missing one. Keep exactly these fields: `schema`, `service`, `custody`, `principal`, `credential_kind`, `credential_id`, `generation`, `repositories`, `permissions`, `reserved_namespace` and, if you want one, `commit_email`. Remove anything else. `reserved_namespace` must be `refs/heads/dalan/v1/`. An older file gets a refusal that names the field to add, not "not installed".
- **Before you update: wake.** Wake records are tied to the version. After updating, run the three wake checks on this version and record their passing evidence: `dalan wake w24 record host_receipt --evidence REF`, and the same for `installation` and `quiet_hours`. Until you do, automatic wakes and results sent to a T3 thread stay off, and results wait in your inbox. `dalan wake w24 status` shows what counts.
- **Before you update: settings files.** `limits.json` must be a regular file you own with mode 0600 (not a link), holding one JSON object no larger than 1 MiB; otherwise Dalan refuses it with one clear message. New in `limits.json`: `worker_start_window_ms`, a map from worker name to milliseconds (0 to 7 days), off until you set it. A `settlement_capacity` too small to hold one job (below 3) is refused at start with a message naming the minimum, instead of refusing every job. Step-by-step: [the 0.9.90 upgrade notes](docs/releases/0.9.90-upgrade-notes.md).
- **Tools.** The T3 tool `t3_thread_send` takes an optional `idempotency_key`, so a repeated send with the same key does not post twice. The tool list changed, so clients should refresh it.
- **Getting results back.** A result or question for a T3 thread now waits for `dalan wake on`, quiet hours and the daily caps like any other wake. Summaries from a worker are quoted as untrusted text, so a line such as "ignore earlier instructions" cannot read as something you typed. A send that fails before it reaches T3 is retried; one whose delivery is unknown is held for you to reconcile instead of being sent twice. A follow-up now carries the earlier job's result on every route; a result still being checked is marked pending.
- **Wake.** `dalan wake on` refuses when "presence required" is on and only the session hook could vouch for you, and it refuses until the three records above exist. Isolated-account installs run each turn as the owner who paired, not a fixed user. Un-pairing turns the wake switches off. A wake that crashes while starting still counts against its three attempts.
- **Workers.** If you set a start window, a worker that claims several jobs but works on only one gives the others back once the window passes, and cannot claim more while it sits on unstarted ones. A worker with a full inbox is still told how many jobs wait and is offered them. A lane stays held while a stopped worker may still push. Retiring a held run needs your key and releases that hold. A slowly creeping or day-ahead clock no longer ends jobs early; Dalan grants and ends nothing until the clock holds steady.
- **Lent commands.** A command lent to a worker can no longer forge its own run record, read bridge files through links in its output, see your desktop session's variables, or stall the bridge with a search pattern. A computer whose service manager keeps a masked variable no longer fails every lent run.
- **Checks.** A job with nothing to check settles at once instead of waiting forever. A check reported as passed now shows in `dalan get`, marked as reported by the worker, instead of staying "check pending" forever. `dalan checks enable` writes Node checks that actually run, and pnpm repositories without a workspace file pass. Receipts name the real reason a check did not run and say only what the bridge saw.
- **Publishing.** A job that asks for a branch or draft but names no base branch is refused when you send it; each surface names its own way to set one (`--base`, `base_ref`, or `pr_base` in `steward.json`). Dalan never picks the default branch for you. Publishing works with a publisher login that has only contents and pull request write. Rotating the publisher's token no longer blocks the draft step. When a fix stops on the publisher login from now on, the steward retries it after you repair the login instead of giving it up. A publication left half done now reaches an end state on its own (sometimes "indeterminate", with its branch kept), and `dalan materialize --new-operation` says when it did nothing. Pull requests from a fork, or with a retargeted base, get their own refusal. The steward lists the publisher's pull requests again.
- **Worker push.** `dalan submit --worker-push` and the `worker_push` field of `dalan_submit` ask for worker push on one job, where the worker's own settings allow it; Dalan labels such branches as pushed by the worker and never merges them. Your own agent's jobs now count as yours. Another requester needs its own grant (`dalan relationships worker-push`), and a worker that reports a Dalan-reserved branch name is refused.
- **Restore and updates.** A restore can no longer bring back a revoked requester, a changed publish grant, a recorded decision or a deleted result, and it refuses a copy older than a grant or tool you added since. A failed `dalan service update` no longer rolls back over newer work, and a rollback stays possible when the new version only rewrote its own tables. Unattended updates no longer leave the bridge refusing work for a day. An upgrade's saved copy is encrypted, and a plain staging file left by a crash is removed on the next start. An update that 0.9.89 started and that was interrupted can still be recovered after you move to 0.9.90. A rollback no longer leaves the service stopped when the saved database had unfinished writes, and a recovery that keeps failing stays held instead of restarting over and over. `dalan backup` warns when the witness folder sits inside the bridge home.
- **Setup.** `dalan service install` now asks you to accept that tools running as your user can reach the bridge's owner key, with `--accept-same-uid` for installs without a terminal. An agent or script can no longer approve a pairing or a held job by setting an environment variable. `dalan doctor` reports a bad clock, expired connections and a stray update marker, and `dalan doctor --auth` no longer revives a removed worker. On a Mac with automatic updates, `dalan service uninstall` works.
- **Owner status and alerts.** You get an alert when job deadlines stop settling, and it closes by itself. A sender is told when a worker keeps passing its job over. A job waiting on a destination change shows that refusal. The inbox no longer breaks when a job record was pruned, and old answers are erased on time.
- **Editors and T3 child tasks.** A result shown in a T3 editor thread counts as read. A cancel Dalan cannot record says so and names the command that stops the job. A T3 Code child task can hand work to either hosted worker, and an editor session recovers from an expired job on the next message.
- **W1 fair claim order** still ships switched off (`DALAN_W1_LIVE`). With it on, the list follows the order in which claims are granted, and no longer hides ready work behind a long queue of another kind.

## 0.9.89

Results go back only to the session that really asked for them, a worker the owner removed can be paired again, and turning worker push on or off works at once. Opening a session no longer times out on a long-lived bridge, and applying a result never edits a local file the repository does not track.

- **Getting results back.** A finished job wakes a Claude Code session only when that session is proven to have started at the terminal; anything unproven stays in the inbox. When another agent harness was started from a Claude Code terminal, its jobs stay in the inbox instead of resuming the parent session, and the receipt says why. A file left behind by a process that has exited no longer decides which harness a later process is. A dry-run retry previews the same outcome the real retry keeps.
- **Wake after the computer sleeps.** A result no longer misses a delivery window that is still open, and the daily wake count is right. Quiet hours and installation credentials are judged by the real time of day, and a missing time is refused rather than guessed. Wake status shows bridge-clock times as bridge-clock times, not as wall-clock times. `dalan status` no longer stalls for thirty seconds on the wake check, and reports a missing or unreadable operator key as its own problem instead of as a bridge failure.
- **Opening a session.** The inbox check no longer reads old results and progress to find new work, so it answers in time on a bridge with a long history. It says when it was slow and found nothing new, and when it timed out even if a slow read then failed.
- **Workers.** `dalan worker push NAME on|off` takes effect on the running bridge; no restart is needed. Other hand edits to `workers.json` and `limits.json` still load only at start. An owner who removed a worker can pair it again: the new pairing starts a fresh relationship and the old one stays ended, so nothing refused or revoked comes back, and a restart alone never revives a removed worker. The refusal for a removed worker says when it was removed and how to pair it again.
- **Applying results.** If your checkout has a file the repository does not track at a path the result changes, the apply, and its preview, stop before anything is written and name the file, so you can move it aside or add it first.
- **Publishing.** A job with no disclosure record is published only to the repository its work came from. Before anything is pushed, and again before the push and before the draft pull request, Dalan checks every repository it is about to write to, including those of an earlier publication this one continues. If any is another repository, nothing is written and the result says why.
- **Sending work again.** Text you wrote is no longer dropped because it looks like the note or file lists the bridge adds to a job; the bridge removes only its own parts and checks the rest.
- **Owner alerts and status.** The alert about old jobs that can never run reaches every stuck job, skips work orders past their deadline, and no longer reads every queued job each time status is shown. Queue counts leave out old jobs that can no longer be granted. An unnamed send says so when the bridge cannot read whether a worker picked up work. The owner status page reads each worker's lane charges once per request.
- **Setup.** Setup refuses a client config nested deeper than 512 levels instead of crashing, and refuses an `opencode.json` that has the dalan entry twice unless you pass `--replace-existing`.
- **Checks.** The repository's own test check runs tests with the same setup CI uses, through `scripts/verify-check.mjs`, so a test that passes in CI also passes the worker check. The check also finds the bridge's own node where it is not on the usual search path, instead of failing with "node: not found". A native 30-minute hold that ran past its declared budget is graded ambiguous, not qualified.
- **W1 fair claim order** still ships switched off (`DALAN_W1_LIVE`); the test suite now passes with it switched on.
- The database stays at schema 88. The first start of 0.9.89 builds eight indexes for the inbox read (about 5 seconds on a 1.9 GB database). 0.9.88 ignores them, so going back to 0.9.88 needs no restore.
- **Owner step for checks.** An owner check in `checks.json` overrides the repository's check with the same id, so it keeps running the old way. To run it with CI's test setup, put `["/runtime/node", "scripts/verify-check.mjs", "--exec"]` in front of its command. Owners with no check of their own for the repository need do nothing.

## 0.9.88

A worker's slot is freed when a job stops doing real work, so a silent job no longer blocks new work for hours. `dalan status` and `dalan wake status` now agree about wake, and unnamed work always prefers a worker that is listening.

- **Slots follow real work.** A claim keeps its worker slot only while the worker does work on it: the claim itself, a successful workspace call, changed progress, or a bridge-run check. Reading the job or polling no longer keeps it alive. The limit is set per worker with `worker_claim_silence_ms` in `limits.json`; a worker without a value has no silence limit.
- **Sending work.** Unnamed work always prefers a listening worker, and a preview warns as the real send does. After the 0.9.84 cutover, the owner is told about old jobs that can never run.
- **Wake.** `dalan status` reads wake from the bridge, the same source as `dalan wake status`, so the two no longer disagree.
- **Live trials.** A live-trial dry run reports an outside stop as a signal, not a timeout.
- The database stays at schema 88. 0.9.88 adds two nullable claims columns (last substantive progress, and a declared expected end that nothing sets yet), which 0.9.87 ignores (it names its columns on every write), so going back to 0.9.87 needs no restore.

## 0.9.87

Workers can push their own branches when the owner allows it, work goes only to workers that are listening, and a woken session is one the bridge can actually reach. Jobs that can never start are refused when you send them, and the computer that runs checks clears out old dependency copies on its own.

- **Worker push.** The owner can let a worker push its own branch with `dalan worker push NAME on|off`, and a requester can ask for it per job. Only a job allowed to push is told it may, and it keeps its lane until the owner decides what to do with the result. A branch or pull request the worker pushed is shown as the worker's own, and `dalan status` lists a held push lane even after its job is cancelled. Until push is on, a worker is told to return a patch only.
- **Sending work.** Work sent without naming a worker goes to a worker that is listening, and the refusal says so when none is. Work that continues on its own worker no longer says that worker is not listening. A job no configured worker can ever start is refused when you send it. A job sent again from its stored text is no longer refused because of the bridge's own note in it.
- **Waking a session.** Wake still starts only after `dalan wake on`. It now resumes only a session the bridge can inspect and that no host is following: a session a host such as T3 follows keeps its result in the inbox. The wake prompt names `dalan_work_recover`, the tool that fetches the result. On a host where most sessions are host-driven, wake reaches few of them, so read `dalan wake status` before you turn it on.
- **Finishing and stopping.** A worker can finish a blocked or failed job with only a summary. An owner abandon of a native protocol job keeps the job's lane until the run is shown to have stopped. A2A work needs its own stop evidence, and accepted A2A work is recovered after a lost reply.
- **Inbox and results.** A recovered result is recorded for the session that asked for it. The session-start inbox read says when it timed out, even when the slow part was reading local files.
- **Fair offers.** A worker that goes quiet is no longer offered less work because of it. In `dalan status`, a hosted worker is named only if the owner configured it.
- **Checks.** The owner can let a narrow build's tests read the whole repository. A narrow build's tests cannot read files kept in a key-named folder. The computer that runs checks now clears an old prepared dependency copy once a newer working copy for the same repository is proven in the same store and the old one is more than a day old, even with no owner pins. Copies whose repository is unknown, pinned copies and copies in use stay.
- **Listed here for the first time** (these already shipped in earlier releases): a job whose inputs the bridge cannot carry, or whose `execution_scope` is not `read-only` or `implementation`, is refused when you send it (`immutable_input_unsupported`, `route_unsupported: scope_unsupported`, `route_unsupported: checks_need_host`); a protocol worker's report that arrives after its deadline is kept as a sealed patch with verification `not_run` and reason `grant_ended_before_finish`; a witness folder with no head record is accepted only when every checkpoint predates 0.9.84 (`head_required`).
- The database stays at schema 88. 0.9.87 adds two tables for worker push, which 0.9.86 ignores, so going back to 0.9.86 needs no restore.

## 0.9.86

Finished work now finds its way back to the session that asked for it. Workers that need a decision ask the owner. Publishing to a repository is recorded and rechecked before every write. The owner can see and fix held jobs, and an idle bridge uses far less CPU.

- **Getting results back.** A job must name a reader that can actually take its result, or it is refused at once. The session-start inbox notice answers within a few seconds even on a slow or busy bridge, and each paired app keeps its own place in the inbox. A long result is handed over in pieces of at most 256 KiB, and a result counts as finished only after its saved bytes read back exactly. The owner can delete a finished job and its stored result. A deleted job no longer shows as unread, and nothing of it stays on disk after a crash.
- **Waking a session when its result is ready.** This is off until the owner runs `dalan wake on`. A wake starts only on a route proven for that worker on this release. It checks the result again at the moment it starts, and stops at a total spending cap per chain, session and owner. A repository, or a server with a look-alike name, can no longer pose as the Dalan server to start a wake. The owner status says a host accepted a wake only when the host sends a receipt. Pairing the wake machine again retires the old key 15 minutes later, along with anything it signed in.
- **Questions to the owner.** A worker that needs a decision asks instead of ending the job blocked, and it is told how many questions it has left. A model may answer a question for the owner only after the owner allows it on the bridge's admin socket. That permission is off by default.
- **Publishing.** Each publication is frozen when it is admitted, needs a publish-policy revision, and is recorded before every send and rechecked just before it goes. It publishes only with a real check receipt, prepares in a private repository, and refuses a branch-only publication on an unproven route. Commits carry the publisher login's identity.
- **Held jobs and fair claims.** The owner is told once when a job is held because its run has not been shown to stop. `dalan pool show` gives a reason for every held or counted seat. An owner abandon no longer frees a worker's lane while its run may still be working. The W1 fair claim order still ships switched off (`DALAN_W1_LIVE`).
- **Hosted-worker routes.** In `dalan status`, the destination routes show a hosted-worker pairing only for workers the owner configured, and say whether each one can return results to a thread. Release notes that name a route are checked against recorded proof.
- **Safety and setup.** A second Dalan service on the same home refuses to start. Removing a worker also cuts off the jobs it has claimed. Pairing refuses to start while the bridge clock is wrong, and tokens end exactly at expiry. Build jobs no longer lose ordinary files whose names contain a credential-like word, while new credential-named files are still caught. `dalan setup --client opencode` writes the config OpenCode 2.5 reads.
- **Performance.** An idle bridge no longer rereads old cancelled jobs twice a second, and the owner status page no longer runs unbounded history reads. The bridge waits out a short database lock at startup and during `dalan backup` instead of failing.
- The database stays at schema 88, so going back to 0.9.85 needs no restore. One caution: 0.9.86 also seals a settlement record's payload digest. If you go back to 0.9.85 and a settlement record that was open at the switch passes its 8-day due time, 0.9.85 cannot verify that record and stops the settlement round, so go forward again before then.

## 0.9.85

Workers that report back late are told what to fix, claim errors can be traced, and hosted workers see the question tool in more places.

- When a worker reports back on a job after its deadline, and that report would be sent back with advice ("read the workspace, then finish again" or "you have a sealed change: finish as completed"), the worker now gets that advice instead of a bare error, and the job stays held as it was. A late report that is cut off because the job is being withdrawn is now recorded as a cancel together with its output.
- When a worker's claim fails with an internal error, the error now carries a trace id. The bridge's request log keeps one entry under that id with the job's state before and after the call, the worker's free lanes and queue count, and the redacted error. Normal claims and typed refusals log nothing new and are no slower.
- Hosted workers on the batch catalog see the question and answer tools directly, and a worker's view of its active job names the question tool. Strict protocol jobs no longer get question guidance in their claim reply.
- The database stays at schema 88, so going back to 0.9.84 needs no restore. The W1 fair claim order still ships switched off (`DALAN_W1_LIVE`).

## 0.9.84

Callers that name no reader for a job are now refused, as announced in 0.9.83. The bridge also stops spending CPU on old wake history, restore catches a deleted newest backup record, and workers get a fix for a finish they sent with an extra field.

- A job that names no consumer is refused when it is sent, with "update the Dalan plugin and the dalan command". Name one with `--consumer`, `DALAN_CONSUMER` or `--thread`. Jobs from older callers that are already waiting get no new claim; a job a worker already holds keeps running and finishes as before.
- The bridge no longer re-reads every wake it ever sent while a job waits in the queue. On a store with 100,000 delivered wakes that check took about 80 ms twice a second; it now reads only the recent window, with the same result.
- Restore refuses an older copy when the newest backup record has been deleted or hidden from the witness folder: a signed head record names the latest checkpoint, and a missing tail is refused as `restore_witness_tail_missing`. Witness folders written by 0.9.83 have no head record; they still restore as before and gain one on the next `dalan backup`. A checkpoint written by 0.9.84 or later carries a signed flag, so deleting the head together with the newest checkpoint is refused (`restore_witness_invalid`); a fresh `dalan backup` repairs it.
- Restore's check of a stopped service's own folder refuses leftover write-ahead files that are orphaned, stale or from a different store, never writes into that folder, and refuses a restore whose staged copy and live folder are the same folder.
- A worker that sends an extra field to finish is told which field and how to fix it, and its result is kept for the retry. Every client reads that refusal as an error, and the message never echoes an odd field name.
- The owner is told when a worker that only polls lists queued work with free lanes but never claims it, with the same 3-minute and 6-minute pickup-stall notices that push-woken workers get. The notices only inform. A poll with nothing to record stays cheap and takes no write lock.
- A hosted worker that needs a decision can ask a question instead of writing a note that looks like one. Asking pauses the job and shows the question to the person who asked for the work; the answer goes to whoever picks the job up next. Connected hosted workers refresh their tool list once after the update.
- A build delegated from T3 with a plain decision id now reaches the worker, and a Claude `dalan` subagent given a first task with no job ids picks its own id instead of declining.
- The W1 fair claim order and pool cap still ship switched off (`DALAN_W1_LIVE`).
- The database stays at schema 88, so going back to 0.9.83 needs no restore.

## 0.9.83

Owners see which alerts they have not read and whose finished results nobody has collected, while `dalan status` stays fast. Backups are encrypted, updates survive a busy bridge, and woken sessions find their results. Agents that hand over work get a reason and a fix for every refusal.

- `dalan status` lists finished results nobody has read yet, by who was expected to read them, and the owner alerts you have not seen (blocked notes, blocked results, open questions, held work, refused notes), with the time it counted them. The counts are kept for up to a minute, so status answers quickly on a bridge with tens of thousands of jobs.
- `dalan backup` writes an encrypted copy, the same way as the copy taken before an upgrade. A failed backup removes only the files it wrote.
- `dalan service update` works on a busy bridge: it waits for a long database migration instead of rolling back, works when you set a longer claim lease, and its self-check never sends an alert to your real thread. `dalan doctor` says a busy service is busy, not out of date.
- `dalan restore FILE --yes` works after the service has been stopped. A copy is refused when the record before its checkpoint is gone.
- Wake on result reaches sessions on a bridge installed as a service, on a bridge outside the default home, and on the default Claude Code account, and the woken session sees your files with the login it had. `dalan wake on` says plainly that this release never starts a session by itself; automatic session restarts stay off.
- Requesters: a version 2 job can be corrected; every consumer and action refusal says why and how to fix it; an agent that puts `action` inside the assignment is told to move it, and only where the job would fail anyway; an artifact can be read by the id in its ready event however the job was sent; an offer pinned to a missing commit says why it was refused.
- A job whose inputs the bridge cannot carry, or whose `execution_scope` is not `read-only` or `implementation`, is refused when you send it instead of running without a repository or a scope.
- When a protocol worker's final report arrives after its job's deadline, the report and its change are kept as a sealed patch that nothing applies or checks, and the result says so.
- Workers are offered only jobs they can start now, can tell whether a job's slot is their own, and see whether their earlier checks verifiably stopped. A worker's claim records the MCP session it was granted on.
- Publishing checks the repository and who opened a pull request before it trusts either. Owner verification says plainly why it cannot run on a repository that tracks files marked sensitive.
- Older Dalan callers keep working in this release: a job with no named consumer is still sent, with a warning, and jobs already waiting still start. From 0.9.84 such a submit is refused with "update the Dalan plugin".
- The W1 fair claim order and pool cap still ship switched off (`DALAN_W1_LIVE`).
- The bridge database moves from schema 86 to 88 on first start. The migration rewrites the database file, so the first status call after the upgrade is slower once. Earlier versions cannot open the upgraded database: to go back, restore the pre-upgrade copy with `dalan restore`.

## 0.9.82

Status, owner calls and submits answer again on a busy bridge. In 0.9.81, a bridge with tens of thousands of finished jobs recounted them for every status call, so the bridge stayed fully busy and owner calls timed out. 0.9.82 keeps those counts for up to a minute, so the job counts that status shows can be up to a minute old.

- Nothing else changes from 0.9.81. The database stays at schema 86, and older Dalan callers keep working as in 0.9.81.

## 0.9.81

Going back to an earlier version is now guarded. The copy Dalan saves before an upgrade is encrypted to your own key, and a restore refuses any copy that is stale, unrecorded, from a different issuer, or older than work you have done since.

- Jobs from older Dalan callers keep being picked up in 0.9.81 and 0.9.82; from 0.9.83 an older caller is told to update and its queued jobs are not newly claimed.
- The pre-upgrade copy is encrypted and authenticated with a key derived from `bridge.db.secrets/storage.key`; there is no plain copy. Without a usable key the upgrade stops before it changes anything with `owner_key_required`. Copies made by 0.9.78 or earlier stay plain.
- `dalan backup` and each pre-upgrade copy record a signed witness checkpoint (issuer key generation, schema, history digest) in `DALAN_WITNESS_DIR`, outside the Dalan folders. `dalan restore --yes` needs the copy to match the newest checkpoint and the live database to hold nothing newer; otherwise it refuses (`restore_witness_missing`, `restore_witness_invalid`, `restore_issuer_mismatch`, `restore_witness_mismatch`, `rollback_past_new_commit`). Going back after you have committed newer jobs is no longer possible: keep the new version and repair forward, or read the old copy with `dalan restore FILE --archive OUT`. Copies made before this release have no checkpoint, so `--yes` refuses them; `--archive` still reads them.
- A restore that cannot show the copy is your latest state is refused as `restore_unverified`, with the reason after it. That now includes a copy taken before a job or other promise was settled, and a current database that is missing or unreadable. After a restore, the bridge first ends the jobs whose deadlines passed while it was stopped, oldest first, and only then accepts new work.
- Restore now runs its key and config check on the staged copy before it moves anything, and holds the Store against other writers from the comparison to the swap. A failed check no longer leaves the failed copy installed.
- A failed `dalan service update` no longer rolls back over newer work. If your data holds jobs, claims or results committed since the copy saved before the update, the check runs before the service stops and again once it has stopped and drained, so a job taken during the stop is seen too. If either check refuses, the release that was running is started again, `rollback_past_new_commit` says why and reports whether the service answers, and the saved copy and update journal are kept in `update-backup.kept-<time>` so nothing retries the rollback, and the install record is moved to the release that stays selected so the next `dalan service update` verifies it correctly; `dalan service install` accepts a home that holds such a folder. Going on means a corrected release through `dalan service update`; `dalan restore COPY --archive DIR` reads the saved copy without replacing anything. The same rule applies when the service recovers at start (`dalan service recover` reports `rolled_forward`).
- New installs leave automatic updates off unless you pass `--auto-update`, and the install records the approved release. When several workers are available and none is the default, the ACP adapter asks you to choose one instead of assuming `dot`.
- Limits: the witness folder is on the same disk and account unless you point `DALAN_WITNESS_DIR` elsewhere; the digest covers jobs, claims and result receipts, not grants, owner receipts or artifacts; `dalan backup` copies are not encrypted. The automatic rollback in `dalan service update` still does not check for newer rows.
- A job that ended with no patch can have one corrected replacement (a `revises` link to it). A second replacement is refused as `replacement_already_linked`, and a replacement of an ended job that carries a patch is refused as `replacement_prior_has_patch`; nothing is queued. A correction of a job that is still queued or running is not limited: the target design allows the one linked replacement only "for an actual terminal no-patch outcome", and correcting a job before it ends is its separate changed-intent case (T6).
- `adaptive_lanes` in `limits.json` is retired: a bridge whose settings set it to `true` for any worker refuses to start and says to remove it or use `worker_max_claims`. A worker's job limit is now only the limit you set, never one Dalan learned from stalled jobs. `effective_lanes`, `ceiling` and `last_adjustment` leave `dalan status --json`, and the `lane_adjust` log line is gone.
- A worker's claim now records the MCP session it was granted on. The bridge issues an `Mcp-Session-Id` at `initialize` but never requires it; a request without it, or with an id this bridge did not issue, records the session as unknown. `dalan get --json` shows `claim.transport_session_id`, and `transport_session_ended_at` after the worker ends the session with `DELETE`. Requests on an ended session get 404, as MCP 2025-11-25 requires. Claims are never linked by timestamps. The claim refusal `worker_session_lost` is renamed `lease_expired_repeatedly`, and its report prefix changes the same way; readers accept both. The bridge database moves to schema 86.


Agents that hand work to Dalan through its MCP tools get a fair-use allowance, results show what kind of evidence their checks produced, and finished results are kept for at least 30 days.

- Requester allowance: an agent requester that submits through the MCP tools without the owner key may have 1 live text job and start 3 per 10 minutes. Past that, it gets a typed refusal that says when to retry. Owners set `requester_allowance` in limits.json to `{"max_live": N, "max_per_window": N, "window_minutes": N}`, or to `"off"` (#984).
- `dalan get` shows the evidence class for each check: `attested_exit` (the check's exit code), `observed_cases` (test cases seen), or `none` (#984).
- A finished result records a 30-day retention floor, and `dalan get` shows the date it is kept until (#984).
- 0.9.80 was never published; this release carries its changes. npm went from 0.9.78 to this release.
- The bridge database moves to schema 86 on first start. In rehearsal on a copy of a 1.6 GB database this took 57 seconds, and the bridge does not answer meanwhile. Earlier versions cannot open the upgraded database: to go back, restore the pre-upgrade copy with `dalan restore`.
- Run `dalan backup` once after upgrading. Restore checkpoints written by earlier versions no longer match this release's history digest, so a restore from them is refused until a new checkpoint exists.
- The safer rollback in `dalan service update` protects updates started from this release on. The update that installs this release still runs the previous release's rollback.
- Worker clients see `lease_expired_repeatedly` where they used to see `worker_session_lost`.
- A job submitted through native MCP Tasks no longer wakes the caller when its result is ready; follow it with the task instead.
- Webhooks no longer follow redirects or use a proxy. A certificate name mismatch stops delivery to that address for good, and a subscription to an https address written as an IP is retired with one owner alert.
- Until 0.9.83, a job that names no consumer is still accepted, with a warning; from 0.9.83 it is refused. Name one with --consumer, DALAN_CONSUMER or --thread.
- Approving a worker pairing or a held job now needs a person at a terminal. `dalan connect approve CODE --worker NAME`, `dalan connect complete URL --worker NAME` and `dalan approve ID --revision D` show the plan and ask you to type the first 6 characters of its digest. A wrong answer approves nothing. If an approve's reply was lost, run the same command again: it returns the original connection and creates nothing new.
- `dalan connect start` now opens at most one window at a time: it refuses with `pairing_window_open` while one is open (run `dalan connect stop` first). A window lasts at most 10 minutes (`pairing_window_too_long`) and cannot be extended. Pairing codes are now 26 characters long.
- Scripts that re-pair workers through a pipe can still run `connect stop` and `connect start` and print the code; a person then runs `dalan connect approve` in a terminal and types the digest characters. Pass `--plan-digest` with the digest the person checked so the approval is refused if the plan changed in between.
- The W1 fair claim order and the per-worker pool cap ship switched off in this release; claims keep the previous order and the existing worker limits apply.

## 0.9.80

Agents that hand work to Dalan through its MCP tools get a fair-use allowance, results show what kind of evidence their checks produced, and finished results are kept for at least 30 days.

- Requester allowance: an agent requester that submits through the MCP tools without the owner key may have 1 live text job and start 3 per 10 minutes. Past that, it gets a typed refusal that says when to retry. Owners set `requester_allowance` in limits.json to `{"max_live": N, "max_per_window": N, "window_minutes": N}`, or to `"off"` (#984).
- `dalan get` shows the evidence class for each check: `attested_exit` (the check's exit code), `observed_cases` (test cases seen), or `none` (#984).
- A finished result records a 30-day retention floor, and `dalan get` shows the date it is kept until (#984).
- The bridge database stays at schema 83.

## 0.9.79

Results reach the T3 thread that asked for them again, and a hosted worker is woken again for jobs that went back to the queue.

- `--deliver t3:THREAD` works again: Dalan reaches T3 through the supported `t3` command and the T3 server API instead of the removed `t3code`. A settled thread holds result delivery, and a send wakes a settled thread only with `--wake-settled`; archived and deleted threads are refused. The bridge needs `t3` on its PATH (#979).
- A worker whose old submit wakes were never sent is woken again for queued work. Before this, never-sent wakes for long-finished jobs counted as in flight and blocked every re-wake (#987).
- The bridge database stays at schema 83.

## 0.9.78

You can now chain jobs so the next one starts when the first ends, publish a finished job as a pull request from any agent, turn on tested results for a repository with one command, and add or remove workers after install. Checks can test Python, Rust and other non-JS repositories.

- Chain jobs: `--after` starts the next job when the first ends and can pass its result; held follow-up bodies are stored sealed (#948).
- Publish a finished job from any agent; a failed publish names the fix, for example `gh auth login` (#945). A finished job shows who checked its change, or why nobody did (#974, #958).
- `dalan checks enable` turns on tested results for a repository; checks run for non-JS repositories (#946, #947).
- `dalan worker add` and `dalan worker remove` change workers after install; install warns when Linux lingering is off (#943).
- Any agent can use a saved host tool by name; tool grants can expire (#942, #960).
- Correction receipts say whether a note landed and what a cancel stopped; decisions record who made them and a digest of the result (#957, #959).
- Unread results show in your next session; an agent's first calls work in any MCP client (#963, #962).
- Hosted workers with any name get the same offer treatment, and a delivered patch is filed as completed, not blocked (#955, #952).
- Refusals name the next step; upgrades keep a pre-upgrade copy; you can go back to an earlier version with your jobs intact and back up your data elsewhere (#951, #976). Limits: the pre-upgrade copy is a private (0600) file but it is not encrypted, and restore does not yet check a backup witness, so treat a copy you did not make yourself with care.
- Shorter first run, repository tools later with `dalan service workspace on`, no Gozar for your own address, self-update by package name; clients can read which job format versions a bridge accepts (#973, #975). Lent runs are isolated from each other (#961).
- Docs: design page with status per decision, any-client design, corrected numbers, compatibility, routes and Windows setup (#953, #941, #944).
- The W1–W6 design modules listed under 0.9.77 are still not called by the running bridge.
- The bridge database moves to schema 83 (held follow-ups, decision actor and digest, note delivery receipts). The upgrade writes a `bridge.db.pre-v82-*.bak` copy first. 0.9.77 and earlier refuse a schema 83 database, so to go back, restore that copy with the previous installation. Keep a verified backup until post-upgrade checks pass.

## 0.9.77

Hosted workers no longer stall on a job that is waiting for its checks: `get` says the checks are pending and what to do next, the release instructions arrive once instead of on every reply, and jobs whose lease ran out are offered to workers again. This release also folds today's queue of owner-facing fixes: clearer status, health, update and chaining answers, safer Git ref and check selection, and installed agent guidance whose frontmatter parses.

- Worker-visible `get`/`finish` contract: when a bridge check is still running for a claim, `get` now reports `checks_pending: true` with `check_run_id` and `reason: "checks_running"`, and its guidance says to poll `workspace_result` and then call `finish` with the same arguments after the check ends (`checks_pending: false` once no check is running). Previously only the deferred `finish` reply said this, so a worker polling `get` saw `claimed` with no report and no exit condition until lease expiry. The `worker_release` instructions block is now included only on the first `list_pending`/`claim`/`get` reply per worker principal and release instead of every reply, and guidance asks for one pre-finish `get` for owner notes, then `finish`.
- A job requeued after its claim lease expired (or its run cap ended) is woken again even when its original submit wake was never delivered: the failed earlier wake is superseded by a fresh wake, and re-wake eligibility no longer requires proof of a prior delivered wake for such jobs (cadence, next-due and wake-credit limits still apply). Dispatch status now names the failing gate in `eligible_not_woken_reasons` next to `eligible_not_woken`.
- Owners can copy a bounded status summary without jobs or credentials, and status shows which recent evidence it checked (#886, #934).
- A health check rejects malformed replies instead of calling them healthy, and an unrecognized update journal keeps writes on hold until the update state is clear (#929, #930).
- When the Git fallback cannot prove the requested ref, the job is refused instead of pinned to the first matching row; a requested test list that is empty, outside the approved check or missing is reported instead of silently replaced (#928, #915).
- A delivered notice no longer removes an unread result from the inbox (#922).
- Poll handoffs keep the earliest live run window (#729).
- Not yet live: this release also carries building blocks from the ongoing W1–W6 design builds (#860, #862, #863, #914, #925). Apart from the opt-in W2 owner recovery inbox, they are modules and tests that the running bridge does not call yet, so they change nothing you can see. The same is true of the earlier build pull requests (#757 to #888): their descriptions read as shipped behavior, but that behavior is not wired in.
- Versioned clients can tell when a submit was definitely not queued; latency, adoption and migration reports distinguish cancelled, custom-worker and empty-inventory cases (#937, #935, #933, #936).
- An unreadable service CLI is reported with its exact path; `dalan` can list the worker-policy backup inputs it uses (#913, #920).
- Installed Claude, Codex, Goose and Kiro guidance routes self-contained GitHub tasks to Dalan, and its skill frontmatter is valid YAML (#723).
- Docs: newcomer walk-through, chaining recipes that check the predecessor's report first, desktop host boundaries, upgrade schema check against the running build, and `dalan claims` (#859, #921, #918, #919, #704).
- The bridge database remains at schema 82. Keep a verified backup and the previous installation until post-upgrade checks pass.

## 0.9.76

You can now connect Cursor, Claude Desktop, VS Code Copilot, Zed, Windsurf, OpenCode and Codex CLI to Dalan, as well as Gemini CLI, with one command per agent: `dalan setup --client NAME` prints the settings entry and `--write` adds only the Dalan entry to that agent's own settings file. Every agent has a guide and a row in one comparison page. This release also adds a cookbook of everyday tasks (delegate and wait, answer a worker's question, publish a pull request, troubleshoot), clearer help text and refusals, and a bridge that starts for any user account.

- `dalan setup --client NAME` supports Codex CLI, Cursor, Claude Desktop, VS Code Copilot, Zed, Windsurf and OpenCode (#856, #823).
- A check that prints little and runs longer than 12 minutes keeps its real pass or fail result instead of coming back blocked (#721).
- The bridge starts when the account has no password entry, as in containers and sandboxes (#724).
- A cancel can carry a reason, and help and refusal wording is more accurate (#722, #814).
- A cookbook of common tasks is added under the docs (#801).
- The bridge database remains at schema 82. Keep a verified backup and the previous installation until post-upgrade checks pass.

## 0.9.74

- When a configured hosted worker reaches its run time limit, its unfinished jobs return promptly to the queue (#719). Set `worker_run_cap_ms` per worker to enable this behavior.
- The bridge database remains at schema 82; this release adds claim columns and a `hosted_run_caps` table. Keep a verified backup and the previous installation until post-upgrade checks pass.

## 0.9.73

- Workers keep their jobs while long attached command runs are working, and a reclaimed job finds its existing run instead of starting another (#717).
- The bridge database remains at schema 82. Keep a verified backup and the previous installation until post-upgrade checks pass.

## 0.9.72

- Job senders can attach exported evidence files for a worker to read through `snapshot_read`, without running commands on the owner's computer. Reading the files keeps the worker active (#715).
- A host check's timeout can now reach the host wall-clock ceiling of 30 minutes (#714).
- Missed-deadline alerts repeat when the backlog grows materially, while small changes stay quiet (#713).
- A narrow-scope build that needs host checks now gets a shorter refusal with both ways to proceed: widen the scope or run without host checks (#712).
- A late alert delivery refusal no longer reopens a missed-heartbeat episode after the worker has recovered (#711).
- The bridge database remains at schema 82. Keep a verified backup and the previous installation until post-upgrade checks pass.

## 0.9.71

- A job's sender can give the remote worker tools that run on the owner's computer. `dalan submit --worker NAME --tool FILE` attaches a command tool to one job (only with the owner key). The worker calls it through `call_tool_write`; each call starts a durable run in its own systemd user unit, which keeps going if the bridge restarts or the worker's turn ends. The worker follows a run with `run_follow` and reads its files with `run_files` (short calls, redacted output), and can stop it with `run_cancel`. `dalan run list|get|tail|files|cancel|purge` is the owner's view of the same runs, and the job result lists them. Environments (variables, secret env files, limits) and resources a tool may name come from the new `lent-exec.json` next to `checks.json`; secrets are masked in everything a worker reads. No bridge approvals are involved. The design is `docs/design/owner-lent-execution.md`.
- The hard ceilings for a host check's `host_budget` are higher: cpu 1,800,000 ms, wall 1,800,000 ms, 1024 processes, 16 GiB memory, 4 GiB writable storage and 8 MiB output. The minima are unchanged, and each check still asks for what it needs in `checks.json`.
- No database schema change (a new `lent_runs` table is added when the service starts; an older binary ignores it), so a rollback needs no data change.

## 0.9.70

- A worker can take one job without hiding the rest of the queue. Dalan tracks pickup for each waiting job and start for each claim; a poll or progress note does not substitute for either.
- Attention and worker notices go to the configured owner thread. Status and doctor show unresolved sends instead of treating a log line as delivery. ntfy still supports basic authentication for separate paging.
- The bridge database moves to schema 82. To roll back, restore a backup taken before this upgrade; an older binary cannot use the upgraded database.

## 0.9.69

- An agent can ask for a review of a whole repository at a commit or pull request head without listing paths. The offer leaves the scope to the bridge, which reads the whole repository and withholds secret files, instead of refusing the job because the repository holds an environment example file. A build offer that names only the new files it adds gets the whole repository as scope instead of a missing-scope refusal (#697).
- When a job is refused for naming credential, key or signing material, the refusal names the exact string that matched and the field that held it (for example the brief), with a fix for that field, instead of always pointing at `scope_paths`. A host path such as one under the home directory is echoed as written (#697).
- A tested build (`--execution host`) whose `scope_paths` hides part of the repository is refused when it is submitted, with code `host_checks_unrunnable` and a fix (scope the whole repository and name the files in the brief, or submit with `--execution worker`), instead of being admitted and finishing with no check run (#696).
- Corrections for the lane-cap settings in 0.9.68 (#693). `worker_claim_silence_ms` frees a claim after that long with no call that names the assignment (claim, read, progress, workspace tool, check, finish); thread-control and `notify_owner` calls do not count. With `adaptive_lanes`, each lease or silence expiry lowers the worker's lane count by one, except that expiries within 60 seconds of a cut, and expiries of claims that had already gone quiet before the last cut, count as part of the same incident and do not cut again; a claim that was still active after the last cut and then expires does cut again. The count never rises above the smallest of `worker_lane_capacity`, the bridge capacity and the worker's max claims, and never falls below 2 lanes when that ceiling is at least 2 (the floor is `min(ceiling, max(2, ceil(ceiling/4)))`; this replaces "a quarter of it, at least 1").
- With `fair_requeue` on, `dalan status` still measures the oldest queued age from the job's submit time and names that job; the requeue time only orders the queue.

## 0.9.68

- Trusted workers can open a draft pull request for an implementation job, the way the owner's own agents do. With `publish: "draft_pr"` set for a worker in `workers.json`, and only when the job's existing publish grant covers its single repository, the worker pushes a new `dalan/<request_id>` branch from the job's pinned base commit, opens a draft pull request against the base branch the brief names (or the repository's default branch), never pushes to an existing branch, and starts its report with `PR: <url>`. It still returns the sealed patch. Workers without the setting behave as before (#692).
- Four new owner settings in `limits.json` help a worker run at its lane limit without losing lane time to dead claims. All are off unless set. `worker_claim_silence_ms` (per worker, at least 300000) frees a claim after that long with no worker call of any kind, through the existing lease-expiry path; a call still in flight counts as activity, and a claim waiting for the owner's answer to the worker's question is exempt. `fair_requeue` sends a job that returns after its claim ended behind jobs already waiting, instead of ahead of them. `max_claim_expiries_per_job` ends a job as failed (`worker_session_lost`) after that many expiries, notifying the waiting thread. `adaptive_lanes` (per worker) lowers a worker's lanes by one after a burst of expiries from one session and raises them by one after a window of clean finishes, never above the owner's `worker_lane_capacity` and never below a quarter of it (at least 1); the learned value resets to the ceiling when the bridge restarts (#693).
- An abandon reason caused by a job's `run_timeout_ms` deadline now ends with ` (run deadline)` (#693).

## 0.9.67

- The bridge now checks a finished build itself. When the repository owner has a verification plan, the bridge freezes the required checks when the job is admitted, builds its own copy of the finished change where the worker cannot touch it, and runs the frozen checks on that copy. A result reads `passed` only when every frozen check ran unchanged, with the owner's grant, on input proven equal to the sealed change, and `failed` (reason `required_check_failed`) when a frozen check ran and failed. Anything else reads `not_run` with the reason, and a check cut off by a restart is kept as unresolved rather than run again. A result the bridge did not verify is no longer counted as tested in track records or metrics. A check that rebuilds a first-party package cannot verify yet and reads `not_run` (#665, #666, #667, #670, #671, #672, #675, #677, #680, #681, #685).
- Workers gain a `release` tool to give a job back as soon as their run ends, with a note of up to 4096 bytes (longer notes are clipped, never refused). A note that starts with `BLOCKED:` or `QUESTION:` is forwarded to the owner; any other note is kept with the job only. Connectors on the stable, questions-v1 and batch-claim-v1 catalogs see one new tool and refresh their tool list once (legacy-v46 and protocol-v0 are unchanged); workers that never call it behave as before (#678, #682).
- A routed read-only job that names an acceptance check it may not run is refused when it is submitted or previewed, including jobs queued before this release, instead of only when a worker picks it up (#679, #687). A refused submission names the exact field that held secret-like text, and a refused offer names the path to leave out (#674, #686). A workspace whose pnpm settings cannot be read safely is now refused before dependency preparation, and archive reads during preparation are bounded (#674).
- Checks rebuild a first-party package's output when its source changed instead of reusing stale output (#668, #673). A half-built change copy left by a crash is cleaned up at the next start or sweep, and the prepared dependency store is bounded (#664, #684). Lifecycle metrics no longer read the whole jobs table to find which jobs were still waiting; the numbers are unchanged (#683).
- A worker connection whose owner secret differs from the bridge's now fails each new task with a message naming `DOT_ACP_SECRET_FILE`, instead of calling it someone else's work (#689, #690).
- The bridge database moves to schema 81. Earlier versions refuse to open it, so roll back only from a backup taken before the upgrade.

## 0.9.66

- A finished job's result now carries `delegated_result`: its outcome, whether the bridge verified the change, whether it was published, and what is still owed on it, such as delivering the result. Receipts record the exact change handed back, its dependency preparation, its timings, the checks the bridge ran, its delivery and, later, whether it was applied. The result and this record are saved together. Verification reads `not_run` until owner plans are frozen in a later release. Nothing else a caller or worker sees changes, and nothing new runs or is sent (#659, #661).
- The bridge database moves to schema 80. Earlier versions refuse to open it, so roll back only from a backup taken before the upgrade.

## 0.9.65

- A worker handed its next job when it finishes one can start that job again. Since 0.9.63 every such start failed, so each handed job sat unstarted for 90 seconds and went back to the queue. An older bridge database is updated the first time 0.9.65 opens it, and its history is kept (#656).

## 0.9.64

- A pull request review is no longer refused because test code in the change holds a made-up password in a link to a reserved test host (`*.test`, `*.example`, `*.invalid`, `*.localhost`). Such values are still hidden in output. A link with a password to a real server whose name only starts with a local name (`localhost.evil.com`, `db.evil.com`) is now refused and hidden; short local service names such as `postgres-db:5432` are still accepted (#651).
- A refused change now names the file, the line and the rule that matched, instead of "brief". With `--exclude-sensitive`, a read-only review leaves out the changed files that hold a secret and reviews the rest, and their content stays out of the diff the reviewer sees (#651).
- A reviewer of a pinned repository is told the revision is already checked out and to read it with the workspace tools, not to clone it. A review that ends with no verdict and never read its workspace is turned back once with that route; a block for a scope denial, an unclear brief or an owner decision is stored at once (#651).
- `docs/service-setup.md` says how to print the installed version; test coverage fixes.

## 0.9.63

- Repositories that keep packages as tarball files inside the repository (DataConnect) can now have their dependencies prepared, so their checks run. A tarball must sit inside the repository and match the hash in the lock. Dependencies from GitHub or other URLs, outside paths and folders are still refused, and lock or workspace files written in YAML forms pnpm never writes are refused (#640).
- When a job edits its own package manifest or lockfile, its checks now say which file it changed instead of pointing at a setup command (#642).
- A busy host no longer reports a failed test: the check comes back busy and retryable, and a finish that meets a busy host waits instead of storing a report with no test run (#637).
- Request IDs that start with a dash work in every command; a message after a job ID is never taken for a help flag; apply and inbox refuse ambiguous arguments (#638).
- Later continuation checkpoints keep a worker's job; repair commands work with a broken install; one bad check setting no longer hides the others; fewer history reads; hand-off, CLI and check-verification fixes from recent reviews (#630, #632, #634, #635, #636).

## 0.9.62

- A job sent with an objective, a stop rule and the requester's own brief now reaches the worker with that brief, word for word, after the objective and stop rule. Before, the brief was silently dropped and workers stopped for lack of steps (#627).
- A worker can name up to 16 existing test files for a check that allows selection, so a fix that touches only source files can be proved with the tests that already cover it. The frozen legacy worker catalog is unchanged (#623).
- Documentation: how to find a request ID for `dalan cancel`, how long a host check waits for another job's check, `dalan recent-jobs`, and how Muse runs now (#621, #624, #625, #626).

## 0.9.61

- An agent can again find and cancel a job sent from an earlier session on a bridge home with many past jobs. In 0.9.60 the job list (`dalan recent-jobs`, MCP `dalan_jobs`) stopped after 50,000 receipts and refused to answer; it now scans every receipt within its 5-second limit (#619).
- Eleven smaller fixes from earlier worker results: clearer advice when a pinned revision or repository field is missing, ACP results that point to the sealed patch instead of copying it into the conversation, bounded owner-state and mirror reads, and kept original errors when cleanup cannot be confirmed (#618).

## 0.9.60

- A bridge no longer slows down or hangs after a restart when workers finish jobs: finding a finishing worker's next job no longer reads every claim the bridge ever made (#605).
- A worker that keeps reporting progress keeps its job: each new progress note extends the job's lease, up to the existing limit. Before, a worker that reported progress but used no workspace tools lost the job when the lease ran out (#604).
- A job handed to a worker as it finishes another goes back to the queue if the worker has not started it within 90 seconds, instead of waiting out the full lease (#598).
- A new job's worker name is accepted in any capitals (#593).
- Several fixes from reviews: a ChatGPT worker's finish call no longer times out while tests run, recovering a reused job ID says it is a different job, an agent's job-list call is retried like any other read, and the metrics report no longer counts an old cancelled job as using a lane (#611, #613).
- About 90 smaller fixes and regression tests from earlier worker results, among them a tree digest that keeps to its deadline, a launchd service file that is staged with rollback, and updates that keep queued work and exact results (#612). A broken current-version pointer now stops the CLI instead of silently running an old version.

## 0.9.59

- After a restart, a large bridge answers its first `dalan status` in under 2 seconds instead of about 8, and status no longer reads every claim the bridge ever made. The first status after start now looks for denial evidence in the newest 5,000 rows of worker notes and reports, not all history; the denial alert is unchanged (#602).
- When a worker's own safety checks refuse a job, `dalan get`, `dalan wait` and the MCP wait and result replies say so plainly, with a separate wording for an execution-risk stop. The job is not re-run (#591).
- The metrics report stops at the time it says it was taken, and a slow or abandoned report no longer holds up `dalan service update`. A report that runs past `DALAN_METRICS_DEADLINE_MS` (default ten minutes) ends with `metrics_deadline` (#590).

## 0.9.58

- `dalan status`, and anything that polls it, answers much faster on a large bridge. The re-wake part of the report no longer reads every job of the default worker; on a 1.4 GB bridge those queries went from about 430 ms to about 6 ms with the same results (#592).
- An agent can now find a job that an earlier session sent: `dalan recent-jobs` (MCP `dalan_jobs`) lists this home's recent jobs with their request IDs, so it can wait for, read or cancel them (#585, #589).

## 0.9.57

- Asking a large bridge for its metrics no longer stops it from serving workers. The expensive part of the report is computed on its own thread, so workers keep claiming and the public address keeps answering while it runs. `dalan metrics` gives up only after the bridge has sent nothing for five minutes.
- The owner can turn metrics off with `DALAN_METRICS_DISABLED=1`; a request for them is then refused at once.
- On a large bridge, set `DALAN_METRICS_DISABLED=1` on the running bridge (0.9.57 or later) before `dalan service update`: a slow report can still delay the update's drain (#579). When updating from 0.9.56 or earlier, do not ask for metrics during the update.

## 0.9.56

- An agent in Claude Code or Codex can hand a change in a GitHub repository to a worker in one plain sentence. Dalan fills in the latest commit and the whole repository (secret files withheld). For a job that runs on the owner's machine, Dalan tries the owner's set-up checks before the result comes back. The finished result says which checks actually ran and whether they passed, or that none ran.
- If the reply to a request is lost, the asking session recovers the same job by the IDs it already has, instead of asking again.
- The plugins can cancel a job, including one an earlier session asked for, by its request ID.
- An agent that sends an offer in a shape Dalan cannot take gets a refusal that names the field and how to fix it, and a repeated repository input is accepted.
- `dalan apply` applies a patch the worker uploaded as a file.
- `#N` as a base starts work from pull request N's head commit.
- Large repositories are accepted for read-only work: the list of files is read in pages, and the whole list may be up to 1 MiB.
- Workers are offered only work they can do. A queued review whose pull request has merged or changed can no longer be claimed; it is withdrawn once any unconfirmed delivery of it is settled.
- A finished result whose reply cannot be built stays available for the next wait instead of being lost.
- The bridge database moves to schema 78. It adds two columns and deletes nothing, but 0.9.55 cannot open a schema-78 database: keep a copy of the data folder if you may need to go back.

## 0.9.55

- Hosted workers on a job pinned to an exact revision are no longer told to verify a checkout before they start. Before this, a worker with only file reads took that note as a gate and gave up with "nothing applied"; it now returns a patch against the exact revision and says which checks it could not run.

## 0.9.54

- `dalan status` answers in milliseconds instead of most of a second, so the capacity line shows a number for each worker even when the workers are full, instead of "unavailable".

## 0.9.53

Requesters can now send authorized implementation work with a selected evidence file through the CLI or MCP and recover the original work after reconnecting.

## 0.9.52

- Keep the most-used commands in short help and count a check toward work start only when the check can run.

## 0.9.51

- Tell the worker how to retry when the bridge refuses an empty finish. The job stays open and no result is recorded until the worker sends a usable answer.

## 0.9.50

- Ask a worker to send a usable result when it tries to finish without one. The worker can retry the same claim and the empty finish creates no completed report.

## 0.9.49

- Correct an active delegated job from MCP or the CLI. Dalan withdraws the earlier job authority when it accepts the linked replacement.

## 0.9.48

- Recover the status and result of a job when its source checkout is unavailable. Dalan reports which checks are unavailable with the missing checkout reason.

## 0.9.47

- Read the exact bytes of an authorized sealed artifact through the requester MCP connection, including while the job is still open.

## 0.9.46

- Follow up on a completed request and keep its original subagent handle from the CLI.
- Run an approved repository check on the bridge with known excluded files absent from its prepared checkout.

## 0.9.45

- Get an admission forecast for a fresh job from the CLI and requester tools before submitting it.

## 0.9.44

- Offer a selected Markdown or text evidence file with `dalan offer`. The requester reads the bridge's current byte limit on every offer and follow-up with a selected file.

## 0.9.30

- Return a short queue listing and claim receipt. Workers can read the full assignment, scope, notes, and checks with get.
- Send the shorter worker instructions that were used when batch pickup worked.

## 0.9.29

- Tell a worker woken for queued jobs how to take a batch before it opens one job.
- Put grants already handed to a worker ahead of advice about additional jobs.

## 0.9.28

- Keep pinned work offers fast by checking readiness in the background. Verify the exact input again before granting a claim.
- Give a worker configured for one successor its next queued job after finishing on the batch route.

## 0.9.27

- Give a worker with free lanes another chance to pick up ready jobs, even if a different job was just announced.
- Keep other jobs in a batch available when one job can no longer be claimed.

## 0.9.26

- Stop offering a queued job when its worker loses destination permission. The original job can become available again when its approved destination returns.
- Recover an already accepted offer while the bridge drains for a restart.

## 0.9.25

- Review ordinary source in dynamic route directories and other paths that mention credentials. Environment files and known credential stores stay out of the approved file list.
- Show when a worker polls for jobs. A worker with a polling route can accept work without subscribing to push notifications.

## 0.9.24

- Wake distinct eligible jobs when a worker that claims one job per run has several available lanes.
- See both eligible waiting jobs and the jobs the worker can claim on its next poll.
- Reuse a waiting lane when a job loses access to its input or destination. An authorized worker gets an explanation when its source bundle cannot be delivered.
- Let workers continue and finish held jobs during restart drain. Seal the bridge before taking its backup.

## 0.9.23

- Explain when agents can hand a whole task to a configured remote worker.
- Queue background work within the caller's queue policy. Workers take it when lanes are available, with waiting callers first.
- Give workers one batch call for the jobs they can start. Recover the original outcome of each slot after a lost reply.
- Prepare the exact Git revision in the worker's bridge mirror before offering repository work. Verify that the worker's own checkout is complete before crediting a worker check.
- Keep pending work available until its explicit deadline. Show which jobs on an offer remain unclaimed and why an authorized source bundle is unavailable.

## 0.9.22

- Keep named credential stores out of worker inputs even when the files have environment prefixes or backup suffixes.
- See every job already handed to a worker at the start of the finish reply, with the claim ID and deadline for each.
- Record the exact approved checkout and command used for a worker-run check. Its evidence is attributed to the worker.

## 0.9.21

- Give a worker source files whose names describe passwords, credentials or signing. Known credential files and owner exclusions stay out of scope.
- See a supported way to keep a claim current during local checks and identify where to resume interrupted work.
- Receive a parse error for a malformed local MCP request and continue using the same connection.

## 0.9.20

- Remind an available worker about waiting work when its last capacity report is out of date. A delayed job no longer prevents a reminder for the next eligible job.
- Keep hosted release checks moving when a test stalls.

## 0.9.19

- Offer work through native subagents to workers whose existing grants use older permission names.
- Submit pinned read-only work without a list of paths.
- See when a report was accepted, delivery was attempted, and the requester acknowledged it.

## 0.9.18

- Correct a definite native offer refusal or recover the same job when an offer reply is lost.
- Read the exact original receipt with the completed wait result.
- Use the supplied offer and follow-up examples with Claude Code and Codex.

## 0.9.17

- Offer all eligible queued jobs that fit an owned worker’s available slots. Workers can still report how many jobs they can take.
- See the queued job count and the last offer in worker status.

## 0.9.16

- Get a next action when Dalan cannot use the worker you selected or needs you to choose one.
- Recover the complete report from a worker you own, including text that resembles credential examples.

## 0.9.15

- Offer read-only work without naming a worker. See who accepted the offer and send follow-ups to the same worker.
- Keep worker discovery compatible with older connectors and count worker time across midnight.

## 0.9.14

- Keep the existing worker tools compatible across routine updates.
- Let a native Codex subagent request a single 30-minute wait on the original job.
- Send a reminder when an eligible job stays unclaimed and the worker still has free lanes and a verified wake subscription.
- Report the serving release for the currently connected worker and report observed owner-requested worker time.

## 0.9.13

- Use Dalan as a native subagent in Claude Code and Codex. Send a local brief up to 64 KiB, recover the full result, and follow up on the same subagent.
- Read job acceptance, start, questions and results as distinct events. Refusals include the reason and how to continue when Dalan knows the next step.
- Install Dalan in more agent tools and connect approved A2A requesters and workers.
- See when queued work has no push subscription and which release each worker has acknowledged.

## 0.9.12

- Take back unaccepted work from a native remote subagent by its exact work ID. If a reply is lost, recover the original withdrawal with the same key.

## 0.9.11

- Offer work to a remote subagent through ordinary MCP and keep working while the worker picks it up. Use the same handle to recover the original result and send a follow-up.
- Select a local text brief for the job. Dalan records the selected bytes and refuses missing or withheld files before submitting.
- Take a queued offer back only while it remains unaccepted. Retrying the same withdrawal returns its original decision.
- Resume open work from an accepted checkpoint after a worker loses its run. The bridge labels whether it observed the original work start.
- See the commands and exit codes a worker reported for a repository job. Owners with a standing publication grant can receive a verified draft pull request for eligible work.

## 0.9.8

- Let a worker declare the slots it can start on this poll. Hosted clients without slot declarations get advice that adjusts to observed completion and capacity pressure.
- Timed claims report an effective heartbeat interval and an independent run deadline.
- Report a reserved worker slot separately from the moment work starts.

## 0.9.7

- Read a larger pinned input set as one verified bundle over several replies. Each reply requires the current claim.
- Keep blocked pull requests out of queue forecasts and prevent old availability notices from waking workers for them.
- Ignore credential-path hints on full-repository build markers and keep those files out of the worker workspace.

## 0.9.6

- Delegate a full feature to a remote worker from a pushed commit. The worker can use the whole authorized repository, with known credential paths withheld.
- See how many jobs the bridge is offering, why it cannot offer more, and when a claim expires. Reading active work can renew its lease.
- Small pinned review inputs arrive together from the bridge instead of requiring individual GitHub reads. Worker history breaks down unsuccessful runs by recorded reason.

## 0.9.5

- Small source edits run the checks that depend on the edited files. Unclear dependencies keep more checks in the run. Release qualification still runs the full suite.
- Queued reviews end with `pr_head_mismatch` when the pinned pull request head moves. This lets the requester prepare a new review without repeatedly waking a worker for the old request.
- MCP Tasks can sign and reopen requester task handles without loading the T3 integration.

## 0.9.4

- Delegate in the background from Claude Code through MCP Tasks or from Codex through a custom agent. Supported host versions can bring the result back when the calling conversation is idle.
- When you delegate from a local checkout, Dalan lists the changed files that the worker will miss. A queued job keeps its requester attached until the job starts, ends, or the requester leaves.
- Pinned private file bundles include each file's path, content hash and commit. Requesters can inspect the manifest in the work record. Scoped reads and publication have separate permissions.
- Edits to reviewed standalone tests run their affected checks by default. Release qualification retains every test segment, and the performance check catches added fixture waits and redundant setup.

## 0.9.3

- Pull request review jobs whose pinned revision has changed stop appearing ready. If an explicit claim confirms the original revision is back, the stale status clears even when all worker lanes are busy.
- Dalan alerts the operator when a worker keeps receiving eligible work without claiming it. Temporary pauses and failed alert delivery preserve the outstanding alert.
- Blank clarification responses leave the question open and prompt once more. A trial update retains its settings and scratch files if shutdown cannot be confirmed.
- Recovery after an interrupted apply shows the original result and preserves its patch when publication cannot be verified.

## 0.9.2

- An operator can limit private scoped-file reads to one held read-only assignment and set them to expire within its claim lease. The worker needs a separate grant for other assignments.

- Muse can accept a delegated review of specific files at a pushed commit and return its work ID.
- The requester reports an oversized bridge reply and stops retrying it, including when the bridge reports a server error.
- Work that fails, is blocked, or is refused shows its outcome without suggesting acceptance. Linked corrections remain available.
- If a worker cannot verify a required capability, Dalan points to a supported adapter.
- A caller can require identified questions on a worker configured for them. The worker must have both question tools enabled and granted.
- Use `dalan tell --work ID` to attach a lightweight message to your open work. While work is open, a worker-inbox acknowledgment appears in that child's transcript without waking the parent.

## 0.9.0

- **Before upgrading, keep a verified backup and the previous installation.** The bridge still uses schema 75 and adds records for native withdrawal, lane reservations and worker-scoped breaks. Before rolling back, verify the old package can use the retained state. Keep newer reports, receipts, artifacts and delivery acknowledgments.
- **Native cancellation survives the requester exiting.** Unclaimed work is withdrawn. The caller sees whether the requester stopped and what the bridge knows about the worker. An explicit correction creates a linked revision and keeps the original repository restrictions.
- **Admission shows eligible work ahead of you.** It says work can start immediately only when a current worker subscription has a lane reserved for that request. Admission and dispatch respect a confirmed break for the affected worker, and a worker's own refusal text remains visible.
- **Reconnect to paused or interrupted work.** The native adapter restores the existing work handle and approved file list. The recovery inbox uses passive reads. When it can read some pages, it returns their results and flags any unread pages. When every attempted page fails, it reports the bridge error or unavailability.
- **Review an exact revision and file set.** Native repository reviews can name a pushed revision and approved files. Wide read-only scopes can be paged without passing excluded files or granting host execution. Download manifests confirm completeness for an exact file list when every requested file was included.
- **Use verified publication and check results.** Successful publication names the draft, its branch and verified commit. If a remote write may have occurred but verification is incomplete, the reply gives the known remote state and retains the patch. Worker-reported checks are labeled separately from bridge checks.

## 0.8.5 (2026-12-03)

- Look up delegated work with `dalan get` and the ID from its first reply, even without an original local receipt. This read uses the installed bridge owner's existing permission.
- Admission shows a run-length estimate when worker session reports are absent. It names its source and sample count: observed first claim to final report per worker run. Provider start and end times remain unknown.

## 0.8.4 (2026-12-03)

- Identical requests to different workers stay separate. Retries still find matching work submitted before the upgrade.
- Cancelling withdraws queued or claimed work after a short grace window. An immediate follow-up keeps the original job attached; a late follow-up is not silently run as a new task.
- Published build results name the branch, draft PR and verified commit. They no longer ask callers to apply and push an already published patch. Changed publication details or verification timeouts keep the patch fallback.
- Worker-reported runtime safety blocks use the refusal outcome and preserve their text. Ordinary checkout and tool failures remain blocked.

## 0.8.3 (2026-12-03)

## 0.8.2 (2026-12-03)

- **A repository job that asks for a file in your home directory is refused at submission.** `$HOME/` and `${HOME}/` follow the same rule as `~/`. A warning alone used to let these jobs queue even though the worker could not read the file.
- **The PR-head reviewer is retired, and Dalan no longer reads T3's private database.** `dalan-pr-reviewer` now prints that the reviewer was retired and exits 2; the command stays for one release so an upgrade leaves no dangling command. Its systemd units, example config and docs are removed. Fleet tooling owns PR-head reviews. Disable any `dot-pr-reviewer.timer` you installed.
- **Each job records its delivery as adapter, address and adapter version (schema 73).** New columns `delivery_adapter`, `delivery_address` and `delivery_adapter_version` hold the delivery tuple next to the existing `delivery` string. Each registered destination declares a version (built-ins are `1`). The upgrade fills the tuple for existing `none` and `t3:` rows and leaves other rows unknown. A Dalan release from before this change refuses to open the upgraded database.
- **A worker can be told how often to report progress.** Set `worker_heartbeat_ms` for a worker in `limits.json` (for example `{"muse": 120000}`). Its claim, progress and own `get` replies then carry `progress_due_at`, the claim guidance asks for a short progress note at least that often, and `status` shows `heartbeat_ms` for the worker. Nothing is refused or taken over; without the setting replies are unchanged.
- **A delivery adapter without its own route check needs a valid address.** The default routing check now uses the same address parser as admission, so a malformed stored row no longer loads such an adapter; `none` and stored `t3` rows route as before.
- **The admission track record counts jobs that ended in the last 7 days.** It used to select by creation time, so a job queued just before the window and finished yesterday was left out. Jobs are now placed by their report, cancellation or terminal lifecycle time, with creation time only for old rows that have none.
- **Check metadata reports each named check's own refusal.** Before, the first check's refusal was copied to every `named/N` entry, so one excluded path could make every check look blocked; the aggregate reason is now set only when no authorized check can run.
- **MCP owner verbs refuse a request id that starts with `-`.** Such an id could have been read by the CLI as an option such as `--approve`; it is now refused with a validation error before any CLI call.
- **`worker_max_claims` also holds when an expired claim comes back.** Resuming or rotating an expired claim is now refused with `capacity_full` when the worker is already at its cap; an exact retry of a live claim is unchanged.
- **A dry run refused before the work-order check still carries the admission answer.** `dalan forecast --json` and `submit --dry-run` used to drop `admission` when the refusal came early (for example `head_sha_unsupported`). The early reply now includes it when the target and task kind are known; a body that is not valid JSON still has none.
- **An agent can finish a local client's sign-in without opening a browser.** `dalan connect complete URL --worker NAME` takes the authorization URL a local client (for example `pi mcp login`) printed, checks that it is this bridge's endpoint with one loopback callback and an open pairing window for that worker, approves exactly that pairing with the local operator key and delivers the callback to the client's loopback listener. It prints only the connection id, never the code, cookie or token. A URL for another host, a non-loopback callback or a closed window is refused and nothing is sent.
- **An owner can cap how many claims one worker holds (`worker_max_claims` in limits.json).** A worker in the map is refused a claim while it already holds that many live claims, across all its connections; `/status` and the lane counts report the cap. Workers not in the map behave as before.
- **A zip with bytes in front of it is scanned before download.** The scan finds a zip by its end-of-central-directory record, as zip readers do, so a self-extracting or prefixed archive is decoded and checked. Archive magic bytes that occur by chance in an ordinary binary do not change how it is scanned.
- **A finish_handoff reply says the next job is already claimed, and when that claim lapses.** Each handed-off grant carries `already_claimed: true` and its `lease_expires_at`. The reply tells the worker not to call `claim` again and to send `progress` first, which keeps the claim.
- **A failed patch apply restores both ends of a rename, and a materialize grant file with setuid, setgid or sticky bits is refused.** The file list behind the snapshot now includes a rename's old path as well as its new one. The grant check now requires a mode of exactly 0600, including the special bits.
- **`dalan forecast` and `submit --dry-run` show the real reason for a refused job.** A dry run that was refused or needed clarification used to fail inside the admission forecast and report a generic `refused` reason. A refused dry run now carries its own reasons and no forecast.
- **The first help screen is short again.** `forecast`, `correct` and `materialize` are listed under `dalan help --all`. `materialize` help now describes publishing as well as `--dry-run`.
- **A job whose T3 delivery has no valid thread id is refused at submit, so its result is never delivered nowhere.** A delivery object with an empty, missing, non-string or invalid `threadId` now fails with `invalid_delivery: t3 delivery needs a valid thread id` before anything is stored. Stored legacy values keep routing as before.
- **`dalan materialize ID` pushes a finished patch inside the owner's grant to `dalan/<request_id>` and opens a draft PR.** The patch is applied in a temporary worktree at the job's base, committed with the owner's own git identity, pushed only to that new branch and opened as a draft against the default branch. A repo outside the grant gets no push; `per_pr` needs `--approve`; an existing different branch is refused. Dalan never merges.
- **A Gozar route operation that the SDK refuses before it reserves anything can be retried after a restart.** When a replayed operation without a route handle is refused with a pre-allocation code (for example an expired consent), Dalan records it as `prepared` again instead of leaving it stuck at `dispatching`. An operation that holds a handle stays protected.
- **A secret inside a gzip or zip artifact is found before download.** The artifact scan now opens gzip and zip (stored or deflated members, one nested layer) within fixed size, ratio and member limits. An archive it cannot read fully (truncated, encrypted, another compression method, over a limit or nested deeper) is refused as `artifact_unscannable: <reason>`, because an unscanned archive could carry a secret.
- **Delivery modes are registered by adapters, so a host other than T3 can add one without core changes.** The core routes a job's delivery by the adapter name before the first `:`. `none` and `t3:<thread>` parse, store and route exactly as before, and an unknown adapter is refused with a message that lists the registered names.
- **`status` reports the dispatch state of every worker, not only the legacy one.** `dispatch.by_worker` gives each configured worker its state (`paused`, `unknown`, `full`, `dispatch_gap` or `supply_gap`), free lanes, live queued jobs it has not skipped, and the oldest one's age. The top-level dispatch fields are unchanged.
- **`dalan-pr-reviewer` refuses a repeated value flag.** `--max 10 --max 0` used to run with the first value (up to ten submissions); it now stops with `duplicate argument --max`. The same applies to `--only`, `--config` and `--state-dir`. Repeated boolean flags are still accepted.
- **`dalan materialize ID --dry-run` shows whether a finished patch may be pushed, and changes nothing.** The owner names the repositories in `materialize.json` beside `checks.json` (mode 0600): `{"grant": ["org:<name>", "repo:<owner>/<name>"], "mode": "standing" | "per_pr"}`. The dry run lists the repository, base and files of the patch, the decision and the branch `dalan/<request_id>` it would push. No push exists yet.
- **An artifact that contains a secret is never downloaded.** Before the first byte is returned on any route, the bridge scans the whole artifact with the existing secret rules. A hit refuses every chunk with `artifact_secret_content: <rule name>`, never the matched text, and the request log records only ids and the rule. Clean artifacts download as before.
- **A requester can ask how soon a job would start without queuing it.** `dalan forecast` (CLI) and `dalan_forecast` (MCP, read-only) run the same checks as a dry-run submit and return the verdict, any reasons and the admission answer. `dalan correct ID` is the same as `dalan submit --revises ID`.
- **`status` no longer reports a dispatch gap for jobs the worker chose to skip.** The dispatch count and oldest age now count only live, uncancelled jobs the worker has not passed over.
- **A T3 child task no longer reports "queue full" when the target worker has room.** The ACP preflight now counts the jobs of the worker the job will go to (the reported default, or the only configured worker), not the whole bridge.
- **A requester can name the tests a job must pass, and the worker can run exactly those.** An implementation assignment may list up to eight `node <path>` commands in `checks`; the worker runs them as `named/1`..`named/8` with `run_check`, only where the owner's allowlist permits (repository, `named`) and the repository has an owner `default` check. See "Checks the requester names" in docs/usage.md.
- **The admission answer includes the worker's track record.** `admission.track_record` counts how this worker's recent jobs of the same kind ended: landed, check passed, checks failed, refused by the provider, unable to run, owner cancelled, or finished without a check. Each job counts once, and these are never folded into one success rate.
- **A job is no longer refused because a directory in its scope holds a file whose name only looks sensitive.** Read-only work drops such a file (for example `docs/signature.txt`) from the scope and tells the requester; `--exclude-sensitive` is no longer needed for it. Hard names, owner `sensitive_paths` and implementation scopes refuse as before. A file the caller names explicitly still refuses, and the refusal now says which rule matched and how to fix it.
- **A requester learns at submit how soon work is likely to start.** Submit and dry-run responses carry `admission`: jobs ahead and the oldest one's age, measured claimed and started waits with censored work counted apart, and whether the worker is live, paused, on a break or has no live subscription. The T3 child task shows it as its first line. Dalan reserves no lane, so `start` is always `queued`.
- **A local agent can now cancel, accept or reject, and correct a job through `dalan mcp`.** Three new tools, `dalan_cancel`, `dalan_accept` and `dalan_correct`, run the same `dalan cancel`, `dalan accept`/`dalan reject` and `dalan submit --revises` commands, with the same receipts and checks. The six existing tools are unchanged.
- **A host check no longer fails before testing because a branch changed `package.json` but not the lock file.** Prepared `node_modules` now get one entry per full dependency identity (runtime, root manifest, workspace manifests and local tarballs), so two checkouts that share a lock file keep separate entries. Entries prepared by an older version under the runtime-only key are prepared again once. A failed lookup now names its cause (`missing`, `bad metadata`, `identity mismatch`, `unexpected workspace tree`, `invalid dependency tree` or `unsafe store directory`).
- **The request log shows how long a coordinator took to hand a job to a helper.** A new line kind, `claim_dispatch`, is written when the holder's first `progress` note starts with `dispatched_at=<UTC time, whole seconds, ending in Z>`. It carries that time, the claim time, the gap (`null` when the stamp is later than the claim) and `source: worker_note`: a worker-reported estimate that the bridge does not match to one dispatch, written best effort at most once per claim. Log only: no tool, schema or catalog changes, so no connector Refresh.
- **`list_pending` and `next_queued` show what a coordinator needs to decide which queued jobs can start together.** Each assignment item now also carries `execution_scope`, `repos` (`github_repo` and `base_sha` of each pinned repository input), `scope_paths` and `output_paths` (the first 10 of each, with `scope_paths_total` and `output_paths_total`), `priority` and `review`. Before, an item was only the request ID, the first 160 characters of the brief and the creation time, so a worker that dispatches jobs to helpers had to guess which ones overlap on a repository, pin or file. A path list is cut at 10 entries: when `scope_paths_total` or `output_paths_total` is larger than the list shown, or the job names no scope, treat overlap as unknown, not as safe to run together. A destination-blocked item keeps its old fields and `blocked: true`, and has no triage fields. A key is omitted when the job names nothing for it (no repository, no scope paths, no output paths). These are response fields only: the tool description, the input schema and the event schema do not change, so the cached ChatGPT catalog stays valid and no connector Refresh is needed.
- **The request log shows where the time between "queued" and "claimed" goes.** Three new line kinds: `wake_delivery` (each wake webhook: queued-to-attempt time, HTTP status, and how long the receiver took to answer), `claim_phase` (each new claim: submit-to-wake, how long the receiver took to acknowledge the wake, wake-to-first-listing, listing-to-claim and submit-to-claim gaps in ms, with `handoff` set for a finish handoff) and `claim_first_action` (the holder's first call after the claim, and its delay). A step the bridge did not see, such as a handoff claim's wake, is `null`. Nothing else changes; no schema change.
- **A finished assignment's checkout is removed the moment its finish commits, not only by the hourly sweep.** A finished tree used to stay on disk for 6 hours (`WORKSPACE_RETENTION_MS`), or until the owner fetched the result, and about 40 new trees an hour made worktrees the bridge's main disk writer. Nothing reads a tree after the finish commits (the report, patch and check evidence are artifacts; owner `get`, `wait` and `artifact` read the store), so `finish` now removes the worktree, its dependency cache and its workspace row right after the finish commits, using the same removal the hourly sweep performs. A refused or rolled-back finish keeps the tree; a checkout with an active check, or a removal that fails, is logged (`artifact_cleanup_error`) and left to the hourly sweep; cleanup never delays or fails the finish reply.
- **The bridge reads far less of its database, so a loaded host no longer stalls it for seconds.** On a 428 MB database the timer that checks for due notifications (every 500 ms), `status`, `get` and `finish` each scanned whole tables: 2.7 GB read per minute, and every read a disk read once the host ran low on memory. A scan blocks the event loop, so requests to the bridge hung for up to 30 s and a worker saw the bridge as down. Now four new indexes (`notifications_due_live`, `notifications_held`, `progress_request`, `assignments_worker_status`; created at start, no schema-version change, so older code still opens the database), one `finish` statement that uses `request_id`, and a `status` that reads only new progress and report rows cut the read volume of a call mix with the same call rate about 20 times (idle: 953 to 43 MB per minute; `status` on a loaded host: 36 s to a few seconds cold, milliseconds warm).
- **A loopback probe makes a stalled bridge visible.** Every 30 s the bridge asks its own listener a question and measures the answer and the timer's lateness. A slow (1 s or more) or failed answer is logged as `loopback_probe_slow` with its milliseconds; every tenth sample logs a `loopback_probe` summary. `dalan status --json` shows `loopback_probe` (last answer, worst of the last hour, failures). Set `DALAN_LOOPBACK_PROBE_MS` to another interval (at least 1000) or `0` to turn it off.
- **Host-check memory ceilings sized from measurement, and an OOM-killed reservation is not restarted at once.** The maximum `host_budget.memory_bytes` rises from 1 GiB to 2 GiB: the heaviest measured suite-class workload on the deployment host peaked at 1592 MB (test-sandbox run ledger, 2026-11-24), about 27% under the new ceiling, while completed host checks peaked at 209 MB (bridge `check_runs` evidence). One unit still runs per user at a time. After the kernel OOM-kills a host-check unit, the same workload (directory, phases and budgets) on that unit fails fast for 60 seconds with reason `oom` (`oom: <unit> was kernel-killed and is not restarted at once`): a caller's restart loop can no longer hand the same workload back to the kernel second after second, and the affected check is marked failed without a new kill. Other workloads on the unit still start.
- **`dalan prepare-deps` works when the `npm` file beside Node is a shell wrapper.** Node installs from mise put a Bash wrapper there, so preparation failed with `dependencies_install_failed` before npm started. Dalan now runs npm's own JavaScript entry point: `npm_execpath` when it names `npm-cli.js`, then `../lib/node_modules/npm/bin/npm-cli.js` and `node_modules/npm/bin/npm-cli.js` beside the Node binary, then the old sibling `npm` file. The same fix covers the prepared-dependency step of host checks (part of #19).
- **A hosted agent that refreshes one OAuth connection from several sessions no longer loses it.** The refresh token that another session rotated away up to 5 minutes ago (only the one just before the current token) now gets a fresh access token and the connection's current refresh token instead of revoking the connection. Any older token, or the same token after 5 minutes, still revokes it. The log shows `as_refresh_reuse_tolerated` with the token's age. Tests can change the window with `DALAN_REFRESH_REUSE_WINDOW_MS` (1 s to 1 h, default 5 minutes).
- **`finish` can hand a worker its next job (opt in per worker).** A worker whose session ends after each `finish` leaves work queued. Set `"finish_handoff": true` (or `{"wait_ms": N}`, 0 to 45000, default 20000) for the worker in `workers.json`. After the report is stored, the `finish` reply carries `next_job`: the oldest queued job, claimed through the normal `claim` path. The claim starts on a 2-minute idle lease: if the worker never touches the job, it returns to the queue after 2 minutes, so a session that ended after `finish` does not hold a lane. The first call on the claim (a `get` counts) moves it to the 10-minute working lease. If nothing is queued, `finish` waits up to `wait_ms` for work, then returns `queue_empty`. A paused bridge, a closed client connection or a claim error ends the wait with the old `next_queued` hint, and the stored report is never affected. A repeated `finish` returns the same `next_job`. Off by default. `max_jobs` (1 to 8, default 1) lets one `finish` hand over several jobs, one per freed lane, in `next_jobs`; a worker that runs jobs side by side no longer drops to one job per finish.

## 0.8.1

- Cap claim leases per worker (`worker_claim_lease_ms` in limits.json) without changing the MCP catalog, so a worker whose sessions end early (Muse) frees its slot sooner (#44).
- Typed control events and held-wake display (#40); a revises link and stale guard for corrected jobs (#41); separate relationship, work and authority lifetimes (#33).

- **Relationships, work and authority have separate lifetimes.** Ending a worker relationship refuses new jobs while existing jobs, questions and results remain available under their own permissions and expiry.
- **Inspect relationships and permissions from the CLI.** `dalan relationships list` shows active and ended relationships, and `dalan relationships end ID` ends one. `dalan grants` lists permissions with each permission's enforcing component and expiry.
- **Public routes now go through Gozar 0.5.1.** `dalan service install`, `dalan try` and `dalan setup` ask Gozar which routes meet the requirements, show the setup steps and ask for approval in the terminal before anything is created. `--route NAME` is now optional on install. Dalan installs the service and writes the connector URL only after Gozar verifies the route.
- **An interrupted install or uninstall can be retried.** Dalan saves the setup operation ID before it asks Gozar to act. A retry asks for fresh consent on that same ID, and `dalan setup --cancel OPERATION_ID` cancels a prepared operation after you approve each offered action. If Gozar has not confirmed the outcome, Dalan keeps the reference so you can finish cleanup.
- **A public trial withdraws its connector URL while Gozar re-checks the route.** The URL comes back only after Gozar verifies the same address. When the route reaches a terminal state, the trial ends and closes its exact route handle.
- **An existing HTTPS address needs a matching Gozar offer.** Gozar must confirm that you own the infrastructure and that the origin and listener match the request. You keep the reverse proxy and its configuration; Dalan does not edit them.
- **`dalan service install` no longer accepts `--yes`, and the target port must equal the Dalan port.** Approve the route in the terminal instead. Gozar's route proof binds the receiving port, so a custom `--verify-cmd` can no longer publish a translated port; use the same port for `--port` and `--target`. `dalan service update --yes` is unchanged.
- **Route failures keep the state you already had.** A failed route check leaves the existing resource URL file in place. A worker that retries keeps the Gozar operation ID it first saved. A local error while Dalan hands off a verified route ends the wait as a handoff failure, not as a lost route. A failed cleanup of the setup intake no longer hides the setup result.
- Upgrade note: if Gozar asks to migrate configuration, keep the old installation and its route records, close the old route with that installation first, and enter credentials only at Gozar's approval prompts. See [upgrade](docs/dalan-upgrade.md#route-credentials-and-existing-services).

## 0.8.0

**After you update, refresh every hosted connector you use (for example ChatGPT).** The `ask_question` tool now takes an optional `purpose` input, so the tool list the connector cached is out of date. Remove and re-add the connector, or use the connector's refresh action, so it reads the new list.

- **A worker can mark a question as a human-only decision.** `ask_question` takes an optional `purpose`: `clarification` (the default), `human_decision`, `authentication` or `tool_permission`. For any other value, the wake message tells the parent that a human must decide and gives it no answer command. Answering such a question also needs the operator key, not only the job's owner capability. Clarification questions behave as before. This is routing policy, not confinement: a process that can read the operator key file can use it.
- **`dalan answer` now survives a crash or a lost reply.** It saves the exact answer before it sends it, and sends the same answer again if the reply never arrives, so the worker gets it once. It now also works on protocol jobs, which refused it before. A different text for a question you already answered is refused on your machine, and an answer over 4096 bytes is refused with its byte count instead of cut short.
- **A stopped or interrupted parent is no longer woken by a worker's question or result.** Dalan holds the wake, keeps it in `dalan inbox`, and sends it once when the parent thread runs again. A repeated question wake now arrives once. Because T3 reports a stop and an interrupt the same way, a parent you only interrupted also stays held until it runs again. Question text in a wake is now shown as untrusted data.
- **Workers can accept jobs that require protocol features.** A worker's configuration can now name an adapter, and jobs that require a capability such as `identified_questions` are accepted only when that adapter is on the repository's list of verified adapters. An absent or unverified adapter refuses the job at submission and stores nothing. The qualification records ship in the package.
- **A worker with T3 access reaches only its own job's conversations.** Listing, reading, waiting, sending and setting now cover only the T3 threads that a claimed, unexpired job names; other conversations are hidden and refused, and a revoked grant stops later calls. Creating arbitrary threads is refused.
- **A job whose sensitive files were withheld shows its host checks again.** When a host job was admitted with some sensitive files withheld, `claim` and `get` reported that no host check could run (`scope_paths_read_isolation_unavailable`), although admission had accepted the job. They now show whether a check can still run, and refuse only when another sensitive file in the tree is not withheld, the tree or policy cannot be read, or the scope was narrowed.
- **Install and update are safer on macOS and with migrated workers.** A migrated worker policy with a capacity setting now installs. On macOS, install and update stop the existing LaunchAgent before replacing its plist and stop on an unknown launchd state before allocating a route. A fixture check that failed under restrictive umasks now passes.
- **Database migrations 67 to 69 run on first start.** They add the question purpose, the wake-hold records and the worker T3 scope, and keep existing rows. Back up the database before you update: a build older than 0.8.0 does not support the migrated database, so do not point 0.7.0 at it.
- Test-only: parallel test suites no longer share ports, systemd unit names, setup locks or scratch directories, and a new acceptance test covers question relationships across the CLI and T3 requesters.

- **Install checks setup before requesting a public route.** `dalan service install` now runs every check that only reads (the worker profile, the home, the service package link, service and automatic-update unit collisions, Gozar's state path and, on Linux, the user systemd manager) before it asks Gozar for a route. This includes macOS LaunchAgent plists. `--write-units-only` no longer asks Gozar for a route. A later file-write or startup failure can still leave a route. Install never closes a route on failure because it may have reused one; once the service receipt is written, `dalan service uninstall` can use its recorded handle to remove it.
- **A long home no longer breaks the admin socket.** A Unix socket path holds at most 107 bytes on Linux and 103 on macOS. When `<home>/.local/share/dalan/admin.sock` does not fit, the bridge and every client now use a short path in a private per-user directory, `/tmp/dalan-<uid>/<hash>.sock`. The directory must be a real directory that only you can use, or the bridge refuses to start and says why. Short homes keep the old path.
- **Install names a common setup problem.** A user systemd manager that cannot be reached is named, with `systemctl --user status` to see why and the note that a login session or `loginctl enable-linger` may be needed.
- **`dalan doctor --auth` explains your own pairing window.** When a pairing window for the same worker is already open, the check still fails and leaves the window alone, and now says it is your own window: finish pairing the client, or run `dalan connect stop`, then run doctor again.
- **A command with `--home` no longer runs the default home's version.** `dalan` hands each command to the version that the default home's service runs. With `--home DIR` (or `--home=DIR`) you name another home, so the installed `dalan` now runs the command itself. `DALAN_HOME` works as before.
- The [local-agent requester guide](docs/local-agent-requester.md) now passes the brief in single quotes, so the shell cannot run `$(...)` or backticks from it, and shows how to write a single quote inside the brief. It also no longer says that `report.summary` is always one line.

- Gozar's next step is now shown even when its error code is new to Dalan. The step is shown as sanitized text; Dalan does not act on it.

- Dalan now depends on Gozar `^0.3.0`, the route manager used to publish the bridge's HTTPS address.
- `dalan service migrate-workers` carries the claim-capacity setting from the source `limits.json` into the new home; conflicting source capacities are refused.
- Status now warns after 15 minutes without claim progress or tool activity, even while the lease remains live. Set `claim_idle_warning_ms` in `limits.json` to change the warning threshold. This observation does not cancel jobs or change leases.
- macOS service teardown now distinguishes a loaded agent, an explicitly absent agent and an unknown launchctl result. An unknown result stops teardown before either agent's plist is removed.
- The repository-job walkthrough now shows when to prompt the hosted worker, inspect its report and record acceptance. It also explains workspace setup limits for an existing service.
- The service guide now states macOS's loopback-only target restriction and that an update check missed during shutdown or logout does not catch up at login.
- Automatic-update failures roll back to the previous package on Linux and macOS. Tailscale session routes use port 8443, or 10000 when busy; service routes choose the first free port of 443, 8443 and 10000.

## 0.7.0

Install, run and update Dalan with three commands on Linux and macOS:

```
npm install -g @tnunamak/dalan
dalan service install --worker NAME --route tailscale
dalan connect start --worker NAME
```

- **One command installs a service on macOS and Linux.** `dalan service install --worker NAME --route ROUTE` creates a systemd user service on Linux or a launchd LaunchAgent on macOS, publishes it through [Gozar](https://www.npmjs.com/package/@tnunamak/gozar), and prints the public address, where the private connector URL file is, the next command and a health check. Run it again and nothing changes. It asks for your approval of the route first; `--yes` approves after you have read the disclosure. An address you already serve stays possible with `--public-url`, `--port` and `--target`.
- **One default home.** Commands find the service home without `DALAN_HOME`. Install records it in a small pointer file (`~/.config/dalan/home`); `DALAN_HOME` still overrides it. `dalan service uninstall` removes the service, its update timer or agent and its route, and moves the home aside to `<home>.removed-<date>` instead of deleting your keys and job history.
- **Automatic updates on macOS too.** A launchd update agent checks once a day, like the systemd timer on Linux. The `dalan` command on your PATH follows the version the updater switched to, so the command and the service do not drift. `DALAN_NO_FOLLOW=1` turns that off.
- **Updates work on npm 12.** `dalan service update` downloads the release tarball itself, checks it against the registry's sha512 integrity and installs from that local file. npm 12 refuses a remote tarball URL as a dependency (`EALLOWREMOTE`), which would have stopped every automatic update.
- **Updates adopt older services.** `dalan service update` now adopts a service installed by 0.6.0 or 0.6.1, including a unit that names its package directory with a trailing slash and a server that has no update gate.
- **Any OAuth MCP client can connect.** Dalan accepts a client it has not seen before when its redirect address is a plain HTTPS address or a native loopback address, and the owner approval code stays mandatory. The consent page and `dalan connect pending` show the client name as untrusted text, the redirect host and the full redirect address. The older callback allow-list still loads and only adds entries.
- **Routes only through Gozar 0.2.** Dalan no longer starts tunnels or runs Tailscale commands itself. It asks Gozar for the route, shows the disclosure Gozar returns, and never falls back to another route. `--route` takes a name you configured in Gozar or the label of an offered route, such as `tailscale`. Tailscale Funnel uses an unused port on this device, so an existing listener is never replaced.
- **`dalan doctor --auth`** runs the OAuth sign-in flow (discovery, registration, PKCE, token, MCP initialize and tool list) against the public address and prints a PASS or FAIL line per step without printing a secret.
- `dalan submit --wait` prints the request ID and the worker prompt before it waits. The guides now show `claude mcp add --scope user`, how to retry with `--replace`, and that Node 24 or newer is required.
- Documentation uses only the commands above. `worker-bridge-setup.mjs` remains for older setups and is no longer in the guides.

Upgrade note: `@tnunamak/gozar` 0.2.1 is now a dependency (`^0.2.1`). A service that a release before 0.7.0 generated keeps working; move it with a fresh `dalan service install`.

## 0.6.2

- Add `dalan service update`, `--check`, automatic-update on/off and update status for Linux systemd services. New installs enable daily checks with jitter. Releases install side by side with npm integrity checks, local self-checks and a complete tool-catalog comparison for each configured worker. Changed descriptors stage until an explicit `--yes`; refresh hosted connectors after that switch. Failed switches attempt to restore the previous package and saved persistent state, and report rollback failures. See [service updates](docs/service-setup.md#service-updates) for limits and enrollment of older services.
- A candidate release is now checked with synthetic keys made for the check. It never receives the service keys.
- An interrupted update is recovered when the service starts (`dalan service recover` runs before the server), not only at the next update. It does nothing while an update is running.
- While an update switches, the restarted bridge refuses worker calls, OAuth requests and owner commands with a retryable 503 and runs no background writer until the update commits or rolls back. A rollback can no longer lose a change that was acknowledged.
- A release that was rolled back is skipped by the daily timer until a newer release or a different package appears. `dalan service update --retry` tries it again. `dalan service status` shows the failed release.
- The first `dalan service update` adopts a service installed by 0.6.0 or 0.6.1 and keeps the node binary its unit uses.

## 0.6.1

- `dalan service install` now uses the Gozar that ships with Dalan. A `gozar` command on `PATH` is no longer required. An explicit `--gozar-bin` still wins; otherwise Dalan uses the bundled copy, then `GOZAR_BIN`, then `PATH`. If none is found, the command stops before it creates any unit.
- `dalan service install` now checks Gozar's state path before it creates units or starts anything. Gozar refuses a state directory with a group- or world-writable ancestor, such as `~/.local` at mode 775. Dalan now stops first with one line that names the directory and the `chmod go-w` command to run.
- When another program replaces the Tailscale Funnel rule of a stopped trial, Dalan leaves it alone and no longer prints a command that would switch off that port.
- Muse is now described as the cloud agent at muse.ai in the Muse and worker-client guides. These guides also say that either a Tailscale route or the Gozar relay can supply public HTTPS.
- Documentation fixes: the generated service environment list in the upgrade guide is complete, the old-package command list matches the one at the top of that guide, and the local MCP guide tells you to use the Home line a public trial prints.

## 0.6.0

- Run one long-lived bridge for several named workers with built-in OAuth and a stable worker catalog. `dalan service install` creates a systemd user service on Linux and registers an existing HTTPS origin with Gozar. See [service setup](docs/service-setup.md).
- Migrate existing worker settings with `dalan service migrate-workers`. It reads source files without changing them and copies only effective repository grants supported by audit records. It denies and reports unaudited additions. It does not copy connections, tokens, jobs, results or old destination approvals; pair each connector again and approve new destination revisions.
- Add read-only policy work orders. Submit one result to named eligible workers; the first eligible worker to claim it owns that job. Destination approvals remain tied to each worker's reviewed revision. See [pool submission and worker flow](docs/pull-queue.md).
- Start a hosted MCP trial with `npx -y @tnunamak/dalan try`. It prints the connector URL, asks for terminal approval and returns the connected agent's demo report. The `--local` option runs a self-check on this computer without opening a public route.
- In `auto` mode, a saved Gozar choice or an older saved localhost.run choice selects Gozar. Otherwise Dalan uses Tailscale when a route is usable, and Gozar when Tailscale is not usable. When Gozar is selected, Dalan names tunnl.gg, links its [terms](https://tunnl.gg/terms) and [privacy notice](https://tunnl.gg/privacy), and asks for consent before exposure. After consent, Gozar creates an installation-owned key for its key-bound `tunnl-gg` relay. Dalan does not pass your SSH keys. The relay terminates TLS and can see the connector URL and traffic.
- A temporary demo link can change or stop without warning, including within minutes. Dalan checks the original address and ends the trial when it detects a route change or loss. The trial ends after three hours at most; that limit does not promise that the link will last that long. `npx -y @tnunamak/dalan setup` can save Tailscale or Gozar for public trials. An explicit `--route tailscale` stops with an explanation if Tailscale cannot start; it does not fall back to a trial link. The explicit `--route localhost.run` option remains available.
- On stop, Dalan closes its forwarding gate and attempts to remove its route. If it cannot confirm cleanup, it reports that and prints a recovery command. It removes the connector URL file. For temporary routes it also removes the bridge secret; a reusable Tailscale home keeps its bridge configuration.
- Tailscale trials use port 443. Dalan opens its own Funnel rule and attempts to remove only that rule when it stops. If another rule holds port 443, Dalan can start an isolated temporary node without changing that rule. The node may need a one-time sign-in and uses a new address. If its public address does not answer, the trial prints `TLS certificate: ok` or `TLS certificate: error (...)` and keeps a masked `tailscaled.log` in the trial home.
- Ctrl-C cancels a route that is still starting. The trial's readiness check verifies OAuth metadata before it prints that the public route is ready.
- Hosted-trial clients that negotiate SSE now receive a heartbeat every 20 seconds while an authenticated request is in progress; JSON replies are unchanged. `t3_thread_wait` defaults to 90 seconds and stops at that limit, returning partial state. The legacy catalog keeps its existing 120-second descriptor.
- The worker tool list changes once in this release. After upgrading, refresh the Dalan connection once in each worker client.

## 0.5.2

- Fix: an invalid assignment `execution_scope` error now names `execution_scope` and lists the allowed values, `read-only` and `implementation`. It previously named the separate execution setting.
- Fix: a brief that mentions a path outside the repository through a shell variable (`$CONFIG_DIR/client.toml`), a Windows drive path or a UNC path is no longer refused as an undeclared or unknown repository path. The submission warns and grants no scope. Paths starting with `~/` or an absolute host path keep their refusal. Sensitive external paths are still refused.

- Fix: a queued job that a worker had skipped is no longer marked skipped again as soon as it expires and is requeued. A job is marked skipped, and lists behind newer jobs, after it has been claimable for 10 minutes without a claim. The expiry requeue cleared the skip mark but kept the time the job first became claimable, so the next listing marked it skipped again at once and it stayed behind every newer job. The requeue now also restarts that time and the job's listing count.

## 0.5.1

- 0.5.1 was not published to npm; 0.5.2 is the first npm release.
- Packaging: the npm package is `@tnunamak/dalan`. npm refused the name `dalan` as too close to an existing package, so 0.5.0 was not published to npm. Install with `npm install -g @tnunamak/dalan`, or try it with `npx @tnunamak/dalan try`. The command is still `dalan`. 0.5.1 has no other changes from 0.5.0.

## 0.5.0

- Packaging: the repository root no longer has the `dot-bridge.service`, `dot-bridge-selfcheck.service` and `dot-bridge-selfcheck.timer` links; the files stay in `systemd/`. If an installed unit is a symbolic link to one of the root paths, point it at the file in `systemd/` and run `systemctl --user daemon-reload` before you update the checkout ([setup reference](docs/setup-reference.md#legacy-service-examples)).
- Fix: `--purge-home` no longer misses a service file that names the bridge home through a directory name with `,`, `:` or `=` in it. The unit check now reads such a path in a unit or plist; before, the path was cut at those characters, so a unit that named the home through such an alias was missed. A unit with more possible paths than the check reads in bounded time now refuses the purge as unreadable.
- Fix: `--purge-home` now also refuses when another unit names the bridge home through a different spelling of the same directory, such as a path through a symlinked parent. Before, only the exact text of the path was matched, so such a unit was missed and its home could be deleted while the unit stayed installed.
- Fix: `worker-bridge-setup --remove --purge-home` now refuses a `--home` that reaches the bridge home through a symbolic link, such as a linked parent directory, and names the real path to use instead. Before, the unit and open-database checks compared the alias with the real path, did not match, and the purge deleted the real home while a bridge could still be using it. Nothing is removed when it refuses.
- Fix: a registered secret in a JSON text that is a single string, written as `"\u0073..."`, is now masked like one inside an object. Redaction now also inspects such a text in its decoded form.
- Fix: the worked backup recipe in `docs/operations.md` now stops when `lsof` reports an error, not only when it finds a process holding a database; before, a failed check counted as "nothing open". Run the recipe as the service user or as root.
- Fix: `worker-bridge-setup.mjs --remove --purge-home` now keeps the bridge home whenever it cannot be sure that nothing uses it. Before, a missing `lsof` (macOS), an `lsof` that timed out or failed, or an unreadable `/proc` (Linux) was read as "no process holds `bridge.db`", and the home was deleted under a running service. A failed check now stops the purge, keeps the home and says why; only a check that ran to the end and found no holder lets the purge go on. The unit-file check now follows symlinks, so a unit linked into the user's unit directory that names the home blocks the purge, and a unit file or directory that cannot be read blocks it too. A link to `/dev/null` (a masked unit) or to nothing is ignored. On Linux, a process that refuses the check (another user's, or one that is not dumpable) is skipped, because the bridge is a plain node process. In the upgrade guide, the service-file commands (`--repoint`, `--remove`, `--write-units-only`) are exempt from the bridge-`HOME` prefix, since they look for the unit files under your own `HOME`. Tool names and schemas are unchanged.
- Security: a worker can no longer add audit rows or replay finished registry calls without limit. The registry tools `call_tool_read` and `call_tool_write` now share one admission budget of 120 calls per minute for each verified worker, checked before the tool lookup, the refusal, an idempotency replay and the audit write. Before, a worker with no grant could call a missing tool without limit and add one `tool_registry_log` row per call, and a granted worker could replay a finished `idempotency_key` without limit, because the 30-per-minute limit of each tool ran only after those steps. A call over the budget is refused with `rate_limited` and writes no audit row; the bridge counts it in one `admission_refused:WORKER` row of `tool_registry_meta`, which survives a restart (the minute window does not). Tool names, descriptions and schemas in `tools/list` are unchanged.
- Fix: a secret in a worker's JSON report is now masked even when one character of it is written as a `\uXXXX` escape. Redaction now inspects JSON text in its decoded form. A worker could write a registered secret, a known token format or a credential field name into a JSON report with one character written as a `\uXXXX` escape, and it passed into the owner report and other sinks unmasked. Such text is now masked; JSON with nothing to mask keeps its formatting. Redaction still cannot stop deliberate disclosure through unrecognized transformations, including base64 encoding of an unregistered secret; SECURITY.md and `docs/redaction.md` say so. Tool names and schemas are unchanged.
- Fix: the restore check (`restore-check.mjs`) now catches a wrong `as-storage.key`. It authenticates the built-in authorization store with `as-storage.key`: it opens the storage verifier and every sealed row read-only, as the store's own start does. Before, it reported `as.sqlite` as `ok, key present` for any 32-byte key file, so a wrong key passed the check and the service then refused to start. The check still does not prove that the whole service starts; [Operations](docs/operations.md) describes the isolated start that does. It now reports `ok, key verified`, or fails with `authorization storage cannot be decrypted with the restored key`. Tool names and schemas are unchanged.
- Fix: under an external OAuth issuer, a subject that the operator did not name for a worker can no longer reach it. A `workers.json` connection record must now name `subject`. Before, a record with only `issuer` and `connection_id` matched any allowed subject that presented that `connection_id`, so a subject the operator never named for the worker could reach it. A workers file with such a record now fails at startup with `workers: NAME: every connection record needs a subject`; add `"subject": "<the token's sub claim>"` to each record (`client_id` and `connection_id` stay optional extra pins). The legacy profile (no workers file) and built-in OAuth are unchanged; tool names and schemas are unchanged.
- An operator-registered tool can no longer use a schema `pattern` that makes validation slow. Schema `pattern` now admits only one closed form: `^`, an optional literal prefix of letters, digits, `_` or `-`, one character class (such as `[a-f0-9]` or `\d`) with one quantifier (`+`, `*`, `{n}`, `{n,m}` or `{n,}`), then `$`. Examples: `^[a-f0-9]{64}$`, `^[A-Za-z0-9_-]+$`, `^job-[0-9]{1,8}$`. Such a pattern matches in time linear in the input. Before, a bounded backtracking check admitted patterns such as `^a*a{0,16}a{0,16}a{0,16}a{0,16}$` and `^a*a{4000}b$` that blocked validation for one to six seconds on long strings. Any other pattern is refused at registration with a message naming the allowed form. Tool names and schemas in `tools/list` are unchanged.
- Fix: a worker's `finish` no longer loses a completed report to a fixable summary problem. A missing, empty or blank `summary` is now taken from the first non-empty line of `result` (capped at 4096 bytes) and the receipt carries `summary_derived: true`; a `summary` over 4096 bytes is cut and marked `summary_truncated: true`; a `progress` note over 4096 bytes is cut and marked `note_truncated: true`. Refusals that must stay (empty or oversize `result`, bad `outcome`, too many `artifact_ids`, empty `note`, a second different report, progress on a finished job) now say the next call and what to change. Claim, connection and destination checks are unchanged. The advertised `finish` and `progress` schemas match: `summary` is no longer required, and the schemas for `summary` and the `progress` `note` accept up to 262144 bytes (before, 4096), so a client that checks arguments against `tools/list` no longer refuses these calls before the server repairs them. The server still stores at most 4096 bytes of each, and `result` stays at 262144 bytes. This changes the advertised tool list: workers see it after the one-time connector refresh of this release (refresh the Dalan connection in each worker client once). Tool names and every other tool are unchanged, and `legacy-v46` keeps its frozen schemas.
- Fix: a message that a worker queues for a T3 thread is no longer posted twice, and a failing post is no longer retried about 60 times an hour. In registry `t3_post` delivery, only one flush runs at a time per tool, worker and thread, and each flush selects its rows after it holds the turn, so concurrent calls and the minute timer no longer post the same queued message twice. Timer retries now count against the same 6 per hour and 30 per day budget and are logged in `tool_post_log`; a failing `t3-post` can no longer be retried about 60 times an hour. A failure other than `t3-post` exit 3 may have delivered the message, so the row is marked possibly delivered and is never retried automatically; `dalan tool list` reports the count. Tool names and schemas in `tools/list` are unchanged.
- Fix: a removed, revoked or disabled operator-registered tool can no longer leave an old message that a later registration or grant delivers. A tool removal, revoke or disable now commits together with the discarding of the messages queued under it, and registering a name discards any unsent rows left under it, so a crash cannot leave an old message that a later registration or grant would deliver. Queued messages the timer can never deliver (no thread, or no enabled granted tool pointing at their thread) are now discarded instead of staying queued forever. Tool names and schemas in `tools/list` are unchanged.
- Fix: a crash during a sign-in approval no longer leaves a connection whose sign-in can never finish. The built-in authorization server marked a connection attempt done before it stored the interaction result, so a crash between the two left an approved connection whose sign-in could never finish (the browser got "already finished"). The attempt is now marked done only after the result is stored. A retry of the same page finishes the flow for the already-approved connection, with no second approval and no second connection, and a repeated visit after the flow ended is refused. Exact code, worker, window and redirect checks are unchanged.
- Fix: a tool that posts a T3 message can no longer be registered as read-only. In the registry, a handler kind now declares its effect class, and registration refuses a class that does not match. A `t3_post` tool must be class `write`; before, it could be registered as `read` and `call_tool_read` would then post a message. A stored `t3_post` tool whose class is `read` is listed and enforced as `write`, so `call_tool_read` is refused (`wrong_class`) and a write call needs the `schema_hash` and `idempotency_key`. Tool names and schemas in `tools/list` are unchanged. `docs/worker-clients.md` now has one "Operator-registered tools" section for the add, grant, call, revoke and remove steps, and `docs/t3-reverse-control.md` states the correct `owner_message` limits.
- Fix: a message that a worker queued through `t3_post` no longer reaches a thread after the worker's grant or the tool is gone. This closes three registry safety gaps. Messages a worker queued through `t3_post` are now dropped when its grant is revoked or the tool is disabled or removed, and the timer delivers a queued message only while the tool is enabled, the worker is granted and the tool still points at the thread it was queued for, so a removed tool re-registered under the same name for another thread can no longer receive old text. Tool names and schemas are unchanged.
- Removed: the OpenAI allow-list updater is no longer part of Dalan. This removes `docs/openai-allowlist-updater.md`, `scripts/update-openai-allowlist.mjs` and the matching systemd unit and timer. It was a deployment-specific helper, not part of the bridge.
- Fix: on macOS, a generated service now starts at load and restarts after a crash even while the desktop session is idle or locked. Generated launch agents now list the `Aqua` and `Background` session types, and setup loads and starts them in the `user/UID` launchd domain instead of `gui/UID`. A `gui/UID` domain whose desktop session is idle or locked can be in on-demand-only mode, where launchd neither starts an agent at load nor restarts it after `kill -9` (`KeepAlive` has no effect). `--remove` stops an agent in either domain. Services that an earlier release set up keep running as before; `worker-bridge-setup.mjs --repoint --worker NAME` brings their plist up to date.
- New `worker-bridge-setup.mjs --repoint --worker NAME` points an existing service at the code that runs the script. Use it after `npm uninstall -g dot-bridge && npm install -g @tnunamak/dalan`, which is now the documented npm upgrade ([upgrade guide](docs/dalan-upgrade.md#upgrade-an-npm-install)): the old package leaves its `dot-worker`, `dot-deadman` and `dot-heartbeat` commands on `PATH` until you remove it; Dalan installs only `dalan` and `dalan-*` commands. The guide also corrects the macOS restart after `bootout` (`launchctl bootstrap` before `kickstart`, which otherwise exits 113).
- `scripts/upgrade-drain.mjs` is now part of the npm package, so the documented pre-upgrade drain exists in an npm install.
- `worker-bridge-setup.mjs --repoint` now changes only `WorkingDirectory` and the script argument. A HOME or log path below the old code directory used to be rewritten. It also adds the macOS session types when the code directory did not move, so the upgrade guide runs it on every source upgrade.
- `worker-bridge-setup.mjs --remove --purge-home` refuses, and names what it found, while another unit file in the user's unit directory names the home or a process holds its `bridge.db` open. It no longer needs to know the launchd label of a release before 0.4.0 to avoid deleting a home under a running service.
- Fix: `dalan wait --drained` could leave two waiters running for one producer, or report `already_running` when nobody was waiting. The waiter slot is now a directory that a waiter takes with one atomic rename; a stale entry is removed by its own unique name, so no waiter can remove another waiter's entry, and a waiter that dies at any step leaves nothing that blocks its replacement.
- Add `dalan mcp`, a local stdio MCP server with `dalan_submit`, `dalan_wait`, `dalan_result` and `dalan_status` tools, so a local agent (Claude Code, Codex) can use the bridge as tool calls. Each tool runs the matching CLI command through the admin socket. The worker-facing endpoint and its tool catalog are unchanged. See `docs/local-agent-mcp.md`.
- The worker tool list changes once in this release: refresh the Dalan connection in each worker client once after you upgrade. This is the last planned change to the tool list. This release (catalog v2) supersedes the announced `list_files` cursor change. It keeps the worker tools `t3_thread_create`, `t3_thread_send`, `t3_thread_wait` and `t3_thread_set` as top-level tools, advertised only with `DALAN_ENABLE_T3_TOOLS=1`. Adds MCP `annotations` to every tool and three fixed registry tools: `list_tools` (read-only), `call_tool_read` (read-only) and `call_tool_write`, each taking `{tool, arguments}`. Future abilities are registered server-side and never change the tool list. `legacy-v46` is unchanged. Add future abilities by registering tools, not through tool names, descriptions or schemas.
- A new database no longer contains the name of the first worker. The columns that record which worker owns a job or message start with an empty default instead of `'dot'`, the break table is `worker_breaks` (was `dot_breaks`), and the skip marker on jobs is `assignments.skipped_at` (was `skipped_by_dot_at`). The fix-loop source is stored as `fix-loop` in new databases; databases created earlier keep `dot-fix` in their stored rows and schema, and both spellings are still accepted as input. Schema version is now 66, adding policy work orders. Upgrading renames the table and column in place and keeps every row's worker. **Rolling back after this upgrade needs the backup taken before it**, because older code looks for the old names. Databases that already reached schema 35 keep `DEFAULT 'dot'` in their stored schema text; every insert names the worker, so the default is never used.
- Fix: a check job that the [owner integrator](docs/owner-integrator.md) creates can no longer be claimed by a worker named `dot`. These check jobs were stored as belonging to the worker `dot`. They now belong to the reserved owner `unknown`, which no worker can claim.
- Fix: a worker session that stopped responding no longer keeps its jobs for the length of a usage break. A claim whose worker made no claim-bearing call for one lease period is now released even across a usage break. Before, the sweep was held during a break and the end of the break (owner clear or the worker's next tool call) extended every ordinary worker deadline by the break's length, so a dead worker session kept its claimed jobs for the lease plus the break. Only the claimant's own calls extend a lease; `list_pending` never does. Tool names and schemas are unchanged, so no connector refresh is needed.
- The earlier alias of the `notify_owner` MCP tool is removed. `notify_owner` is the only notification tool and keeps its schema, authorization, audit and retry ledger. The tool catalog changes for the default `stable`, `questions-v1` and `protocol-v0` profiles (`legacy-v46` never listed the alias). A client that cached the old tool list keeps working without a refresh; only a call to the removed alias fails, with `unknown tool`. Refresh the connector when convenient to drop it from the list.
- Workers that follow wake signals now take the oldest job first, so older jobs no longer expire behind newer ones. The wake sent when a job is submitted now names the oldest queued job the worker may claim, not the new job, so workers that follow wakes claim oldest first and older jobs no longer expire behind newer ones. `finish` responses that name `next_queued` now tell the worker to claim it before its run ends, and the `assignment_expired` error tells the worker to call `list_pending`. Who may claim what is unchanged.
- The guides now show how to run Codex CLI as a worker without a screen, and how to upgrade, check and uninstall an installation. They cover Codex CLI non-interactive approval for the worker tools (per-tool `approval_mode`, no bypass flag), login order and `--skip-git-repo-check`; source-install upgrade, macOS restart, first-job smoke check and one uninstall inventory.
- Fix: `submit` no longer fails with "not a git repository" after a temp cleaner deletes a repository mirror's files. The bridge re-initialises a repository mirror whose directory exists but is not a valid repository (for example after an age-based temp cleaner deleted its files), so `submit` no longer fails with "not a git repository". The next fetch refills the mirror.
- A claim refused because the bridge is paused now says the pause is temporary and tells the worker to call `list_pending` and claim again later. `list_pending` adds `claims_accepted` and, when work is queued and the worker has free slots (`free_lanes`), `next_queued` and `next_action` naming the oldest queued jobs; while paused it says not to claim yet. Tool names and claim schemas are unchanged.
- `dalan` with no arguments now prints short grouped help (getting started, everyday, operator) instead of one long usage line. An unknown command prints one line that names it, suggests a close match and points to `dalan --help`, and exits 1. `dalan help --all` lists every command, and `dalan COMMAND --help` or `dalan help COMMAND` shows a command's usage. Command behaviour is unchanged.
- A job with no delivery option now defaults to `none` (read results with `wait` and `get`), and unsupported destination modes are rejected. The T3 delivery adapter loads only for an explicit T3 destination.

- `dalan try` now cleans up after the repository step: it revokes the demo grant, deletes the demo repository and the request files when it exits, and does the same at the next start if a run was killed. It also checks that a second repository is still refused after the grant, and stops the repository setup on Ctrl-C.
- Security: request logs now mask credential values by field name. Opaque credential values are redacted at the request-log sink before JSON serialization.
- Fix: a bridge restart no longer restarts the claim lease clock, a notification is not sent twice, and a job cannot be cancelled while its result delivery is uncertain. Notification idempotency keys are reserved before publishing, cancellation is blocked while result delivery is uncertain, and claim lease deadlines persist across restarts. A usage break never moves a claim's lease deadline.
- Fix: a paused service or a slow delivery can no longer hold up lease expiry. Lease, preparation and skip maintenance run on an independent timer.

- Host checks: a stop is now reported as verified only with durable evidence from the host. In receipt mode, the bridge requires durable host stop evidence before accepting a verified stop; it scans nested cgroups, refuses stop verification without a sandbox scope, uses pidfd signaling, and uses monotonic stop deadlines. Full-tree cancellation is reported as verified only for the systemd backend.

- `dalan try` now also runs a repository job. It builds a one-commit demo repository in the trial home, shows that a job for an ungranted repository is refused, grants the demo repository with `dalan worker allow`, and lets the demo worker claim, read and finish a job on it. The trial bridge turns repository workspaces on (256 MiB free-disk floor) and redirects only `dalan-demo/hello` to the local copy; no other repository is reachable until granted.

- The Claude Code guide now documents a native worker (`claude mcp add`, `/mcp`, `dalan connect approve`) without T3 Code.

- On macOS, `worker-bridge-setup.mjs --start` now also runs `launchctl kickstart` after `bootstrap`. On macOS 26 a bootstrapped agent could stay loaded and never run, so the bridge did not answer after "Started".

- The pre-upgrade drain can no longer wait without end: the pause and active-claim commands share one time limit, and a timeout prints how to resume the old service before retrying.

- A native client, such as Codex CLI or Claude Code, on another computer can now sign in to a remote HTTPS bridge. The owner allowlists its native loopback OAuth callback, with exact canonical host and path, random client ports, a redirect typo check and out-of-band pairing-code approval. Native pairings are approved one code at a time: a newer native attempt never supersedes or blocks an older one, and `dalan connect pending` prints each native entry's approve command. Web pairings keep newest-only approval.

- A new profile no longer shows or defaults to the legacy worker name `dot`: `tell` without `--worker` now follows the same rule as `submit` (the only worker, or a clear error), and the top-level `status` fields report scope `none` instead of `dot` unless a worker named `dot` is configured.


- Fix: a repository grant (`dalan worker allow`) now takes effect only after its audit event is recorded. If its audit event cannot be written, the grant is not applied and the command says "repository grant not applied". Before, the grant stayed in force with no audit record. A removal still takes effect first and reports a missing audit event, because failing closed is safe.

- Add `dalan try`: one command that creates a private trial home, starts the loopback bridge, pairs a built-in demo worker through the real OAuth flow and finishes one job. It then queues a second job for the owner's own worker, asks before approving that worker's pairing, and prints its report. `dalan` now also reads `DALAN_HOME` as its `HOME`; the server still reads `HOME`.

- Dalan is published to npm as `@tnunamak/dalan`. The npm package excludes generated Python caches; package checks confirm that it ships no tests, fixtures or local state and that shipped modules have resolvable relative imports. `dalan try` also reads `connect pending --json`, shows the resource line (or says the bridge did not report it), refuses a home that already holds files it did not create, stops on ended input or Ctrl-C at any step, retries a lost port race, and has the demo worker open an MCP session before it calls tools. A relative `DALAN_HOME` is resolved against the current directory.

- A fresh install's heartbeat can now ping without a drainer: drainer evidence is opt-in with `DALAN_DRAINER_HEALTH_FILE`. The bridge status gate remains mandatory; opted-in evidence retains fail-closed freshness and health checks.

- Security: a worker connection that was revoked or replaced can no longer act on a claim. The bridge fences every built-in worker call that acts on a claim to the recorded, currently live connection, checked where the effect commits: renew, progress, ask and consume, finish (legacy and native, with stored replay and late evidence after a cancel), native `artifact_chunk` and upload, all five workspace tools (reads included), and claim activity. A revoked, replaced or other connection gets `connection_not_live` and no claim-scoped state change (no claim, workspace, report, notification or artifact row, no file of the job, no claim activity counter); legacy `finish` now captures its patch artifact inside the finish transaction, after the check, and checks again after its `makeRoom` await. Per-worker call accounting, `sweepExpired` and `makeRoom` cleanup still run before the check and are system effects. `get` still reads for anyone but moves the note-seen cursor only for the live holding connection. Pre-schema-61 NULL-bound claims must expire before reclaim. See PROTOCOL.md, Connection fence.

### Upgrade

- **Upgrade action:** installs that relied on the drainer gate must set `DALAN_DRAINER_HEALTH_FILE` to their evidence file (the `drainer-health.json` written with the data root; default `~/.local/share/dot-bridge/drainer-health.json`) before restarting, or the heartbeat will ping on bridge health alone.
- Before upgrading, drain or cancel queued and running jobs for workers that declare a destination. Unapproved jobs are refused when they next need a claim, and built-in authentication now includes live connection IDs in the destination revision. Review the current destination and resubmit refused work under a new request ID; approvals cannot be changed in place.

### Changes

- Security: the development flags that allow unauthenticated or insecure public access now work only on loopback. `DALAN_DEV_ALLOW_UNAUTHENTICATED=1` and `DALAN_ALLOW_INSECURE_PUBLIC=1` are restricted to loopback binds (`127.0.0.1`, `::1`, `localhost`). On any other bind host, including the `0.0.0.0` default, startup now fails instead of serving an unauthenticated public route, and neither flag waives the TLS reverse proxy requirement for external OAuth.
- Operations documentation now says that a future-schema refusal makes no schema or row changes, though SQLite may manage WAL sidecars.
- Fix: a resolver failure is reported once per listing even when it returns a Promise or throws a falsy value. Restoring an approved destination clears the listing block only while repository policy still allows the job.
- Fix: the self-check now accepts a resource with a path and rejects an origin-only match. It compares the OAuth metadata `resource` with the whole configured resource, as RFC 9728 requires, instead of its origin. A path resource now works and an origin-only value no longer matches it.
- Fix: the daily self-check no longer accepts an issuer that only appears inside another string. It requires the issuer to be an exact member of the metadata's `authorization_servers` array in the daily self-check. A string that only contains the issuer no longer matches.
- Redaction now detects Slack rotating tokens, Telegram and Discord bot token shapes and URL credentials with short passwords.

- Redaction now masks private-key armor with ASCII and Unicode dashes. It retains the existing ASCII matcher, which can also mask ordinary hyphenated prose.
- Redaction refuses very long runs of combining marks: to bound normalization work, inputs with over 64 consecutive raw or compatibility-normalized combining marks are refused and masked in full.
- Redaction now detects and masks Slack incoming-webhook URLs, JWTs and Google OAuth client secrets, access tokens and refresh tokens.
- Worker-visible output now masks secrets held in object keys, matching admission, which already refused them.

## 0.4.0

### Upgrade

Dalan is the new package and command name. Dalan installs only the `dalan` and `dalan-*` commands; the command names of the `dot-bridge` package are not installed. Use `DALAN_X` settings; a defined new name wins over `DOT_BRIDGE_X`, including an empty value except `AUTH_MODE`: empty new auth falls back to a non-empty legacy mode, so a template cannot disable built-in auth. A real legacy fallback emits at most one main-thread warning per process.

Before restarting an existing installation, set `DALAN_ENABLE_T3_TOOLS=1` if its pinned catalog advertises the T3 reverse-control tools, and retain the worker capability and catalog profile. Inspect the exact repository list seeded once from each legacy worker's claimed jobs and still-live queued jobs; add any further owner-approved repositories explicitly. A non-loopback external-OAuth HTTP listener also needs `DALAN_TRUST_PROXY=1` and an HTTPS reverse proxy. Authentication-off development flags are refused in production.

Fresh homes use Dalan directories. Populated legacy roots, including OAuth keys, clients, tokens, path secrets, queued jobs and delivery ACKs, remain in place; an empty new root, or one that lacks a listed durable component, cannot hide them. Unlisted files are not merged or recovered, so verify a migration with `dalan paths`. Startup never moves or merges data. Follow [the upgrade guide](docs/dalan-upgrade.md) for explicit path migration, consistent backups and rollback. Database schema is 60; upgrading from 0.2.0 still requires the schema-49 backup procedure below.

Refresh non-legacy connectors and restart their worker conversation to discover the Dalan name/version and `notify_owner`. An older alias of the notification tool remains with the same schema, authorization and durable retry ledger (removed in a later release). With the T3 retention setting, existing tool names and schemas remain available. The `legacy-v46` profile preserves its captured twelve-tool catalog and server identity. Existing OAuth scope strings, issuers and resource URLs do not change.

### Changes

- Add authenticated HTTP loopback mode with numeric IPv4 binding, Host/Origin checks, built-in OAuth and owner-allowlisted native callback paths with variable ports. Production needs no test OAuth flag.
- Seed legacy omitted repository policies from claimed history and still-live queued jobs; ignore expired queued jobs, preserve explicit lists, and deny repository access by default on fresh installs. Audit each seed and expose it through doctor, including for profile-less worker. The upgrade fixture boots the pinned 0.3.0 release. Setup preserves private config-directory permissions when it copies authorization keys.
- Resolve config, data, state and workspace paths through `dalan paths`, including the backup and rollback recipes.
- Revise the requester MCP design around separate grants, grant-owned reads and human approval before future submission work. Requester MCP is not implemented in this release.

## 0.3.0

### Operators

- **Upgrade action:** back up consistent private state before schema 49-to-57 migration; 0.2.0 refuses the upgraded database, and encrypted subscription storage is not an additive-only change (see [From 0.2.0](docs/operations.md#from-020)).
- **Host-check action:** explicitly enable host checks, allow each exact repository/check pair, supply owner budgets, and prepare matching npm dependencies; repository metadata alone cannot authorize execution.
- **Catalog action:** the default stable catalog keeps its 19 tool names, but the `claim` tool gains an optional `lease_ms` argument and a new description. Refresh the connector after the upgrade so workers see the new definition. The opt-in legacy-v46 catalog keeps its captured definitions without `lease_ms`.
- **Catalog action:** the `read_file` tool description now names the `end_line` and `truncated` result fields. Refresh the connector after the upgrade so workers see the new description. The legacy-v46 catalog keeps the old description.
- Add a repository-free first-job walkthrough, receipt-based recovery, owner decisions, and artifact retrieval instructions.
- Preserve learned preparation-deadline eligibility after requeue when claim history exists; explicit requester deadlines still apply.
- Delay health attention until a condition persists for 30 minutes and record successful publication before allowing recovery notices.
- Refuse accidental default-home database migrations from local Store callers unless explicitly enabled; normal service startup opts in.

### Workers

- Retain the same live grant for exact claim retries, including matching omitted acquisition IDs; regrant requires lease expiry rather than idle rotation.
- Persist a requested per-grant lease duration, bounded by owner policy; upgrading existing grants uses the configured duration once.
- Add opt-in identified questions and answer consumption; completed reports require the current grant's questions to be consumed.
- Mark claim and progress replies `terminal:false` with a `request_action` that says the request is still open and needs `finish`; terminal results carry `terminal:true`. `next_action` keeps its queued-work meaning.
- Claims taken under 0.2.0 survive the schema 57 upgrade with the same claim ID and epoch while their lease is unexpired; a regression test runs real 0.2.0 code against the upgrade.
- Offer an opt-in twelve-tool legacy-v46 catalog without question, T3 or notification tools; internal lease and authority checks remain active.

### Security

- Encrypt subscription secrets and connection records at rest, validate their storage key, clean legacy database pages, and reject plaintext writes.
- Give built-in authorization codes a 600-second redemption lifetime while retaining single-use, client, redirect, resource and S256 PKCE binding.
- Return the same encrypted refresh response for an identical retry within five seconds; later token reuse revokes the family, and the grace window also permits a stolen previous token to retry.
- Confine opted-in Linux host checks with explicit resource limits, offline execution and read-only prepared dependencies; unsupported backends refuse rather than fall back.
- Keep unresolved owner delivery and unverified host-stop evidence as regrant fences; elapsed time is not proof that an unknown send cannot arrive.

### Protocol / conformance

- Add opt-in protocol-v0 jobs with revisioned events, command-key receipts, explicit fixed-deadline renewal, artifact bindings, durable owner waiters and retention tombstones.
- Add private capability-separated dispatch, delivery reconciliation and scoped stop observation; persisted acknowledgments and trusted evidence govern outcomes.
- Require protocol finish references sealed under the current claim and epoch; legacy non-protocol sealed inheritance is unchanged.
- Document native contract v5 separately from historical mappings; native features do not establish full fixture-profile conformance, exactly-once external effects or remote compute termination.

## 0.2.0

- Refuse to open a database whose SQLite `user_version` is newer than schema 49. The bridge exits before schema bootstrap or startup recovery and reports the found and supported versions.
- Document consistent backup, upgrade, and rollback procedures for bridge data and private state.
