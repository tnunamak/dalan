# Let Dalan start your agent for each job

`dalan worker run` waits for jobs, and starts a command of yours for each one. You leave a terminal open. You do not type anything into the second agent, and it needs no connection to Dalan.

```sh
dalan worker run NAME -- COMMAND...
```

`NAME` is a worker of your Dalan, and the command runs on the same computer as the Dalan service. For Claude Code and for OpenCode, the two lines are below. Both lines let the agent run any command on this computer as you, without asking, so that it can run the project's tests.

```sh
dalan worker run NAME -- claude -p --allowedTools Bash --permission-mode acceptEdits
dalan worker run NAME -- opencode run --standalone --auto
```

**Did you start Claude Code before Dalan 0.9.149?** The line then had no `--allowedTools Bash`, and every test was refused, because nobody is there to answer. Nothing changes by itself: to let it test, stop the runner with Ctrl-C and start it with the line above. Leave `--allowedTools Bash` out if you do not want it to run commands; its changes then come back untested.

OpenCode 1.x does not know `--standalone`; leave it out there. **On a Mac, use opencode 2:** opencode 1 may not finish its job there, and can use many gigabytes of memory. `dalan try --local` prints the line for OpenCode or Claude Code, whichever it finds, and for OpenCode when it finds both; for OpenCode it prints one line for each version. OpenCode 1.x needs Dalan 0.9.112 or newer: with 0.9.111 it works in the folder where you started the runner and can change your files there. On OpenCode 2 keep `--standalone`: without it the work runs in OpenCode's background program, which the runner cannot stop.

Read this before you start it: **with an installed service, the command runs with your own rights, without a sandbox.** In a trial it is [kept in its job's folder](#in-a-trial-the-agent-is-kept-in-its-jobs-folder). The text of a job can come from outside, for example from a GitHub issue that your agent read. `opencode run --auto` approves every tool call that your OpenCode settings do not deny.

A repository can also carry settings for your agent, such as hooks, plugins and tool servers in `.claude/`, `.mcp.json` or `.opencode/`. Your agent may run them as soon as it starts, before it reads the job. So the runner does not start your command when the job's commit holds such files and is on no branch of the repository. That is what a pull request from a fork looks like. The job is `blocked` and its sender reads why. If you trust the commit, start the runner with `--allow-agent-settings` and send the job again. A commit on a branch is taken as it is: only somebody who may push to the repository can put one there. Changes that the sender sends along are checked for such files too. A change to a script that your own settings already call is not noticed, and settings that are reached through more than one link are not always noticed.

The check knows the settings of Claude Code, OpenCode, Codex, Gemini and Cursor only. Files such as `CLAUDE.md` and `AGENTS.md` are not checked: your agent reads them as instructions, also from a stranger's commit.

The code of a stranger's pull request can still do harm when your agent runs its tests. For such jobs, use a container or a separate account.

Leave about 1.5 GB of memory free for each OpenCode that runs at the same time. When the computer runs out of memory, the system kills the command, and the runner says so. Dalan [stops a job before that](#stop-limits-and-failures).

## In a trial, the agent is kept in its job's folder

Beside `dalan try`, the command cannot change your other files or read your home folder, so your SSH keys, cloud sign-ins and browser data are out of its reach. Linux does this with bubblewrap (`bwrap`), macOS with its own `sandbox-exec`; neither needs an administrator while it runs. Before the first job, Dalan tries it with a test file, and it goes on only if that file is out of reach.

**What the agent can write to:** the job's folder, and a home folder of its own that Dalan makes for each job and removes after it. Its settings, cache and temporary files go there. On Linux `/tmp` is a part of it; on a Mac it is a folder `/private/tmp/dalan-…`.

**What it can read:** these two, the programs and settings of the system (such as `/usr`, `/etc` and `/opt`), and, from your home folder, only the program of the agent, the one version of Node.js that runs Dalan, the usual tools for JavaScript and Git when they are installed there, and a file that you name in the command by its full path, such as a script. Python is the system's. npm's settings for everybody on the computer (`etc/npmrc`) are hidden, because they can hold a key. On a Mac, everything outside your home folder that is not another disk or a temporary folder can be read.

**Its sign-in.** It gets none of your settings, and only a few of your environment variables, such as `PATH`, the language and a proxy. The address of a proxy can hold a password; the agent then knows it. opencode uses its free model. Claude Code gets the short-lived pass of its own sign-in, which ends by itself after some hours, and never a lasting key, also not one in your terminal such as `ANTHROPIC_API_KEY`. Without such a pass, or with one that ends too soon for a job, Dalan says so and asks whether Claude Code may work without the protection; the default answer is no. Another agent starts without a sign-in, so one that needs it stops at once and Dalan says why that can be.

**After the agent,** Dalan reads the job's folder and makes the patch inside the same protection, there also without the network. It uses Git with a repository and settings of its own, never with those that the agent left, so nothing of the job starts then. Dalan remembers this for each folder: a kept folder is read in the same way after a restart, also when you start the runner with `--unconfined`. Where the protection does not work, Dalan does not read such a folder. It keeps it, says how to repair the protection, and reads the folder at the first start after the repair. The runner says so, and takes jobs after that. If the protection can never work on your computer, delete the folder when you do not need it.

In a folder that is kept, Git's settings and hooks get a new name with `.set-aside-by-dalan` at the end (`config`, `config.worktree` and `hooks`), so that Git starts nothing that they name. Nothing is deleted. This also happens to files of your project when they lie in a folder that looks like a Git repository, such as test data; Dalan names those. Look at such a file before you give it its old name back. On Linux you can then use Git in the folder, unless Dalan says that it could not rename them all. **On a Mac, do not use Git in a kept folder:** a program that the agent left can write such settings again, and Git would start what they name. Open the files, or copy those that you want.

**What is not closed:**

- The network. The agent can reach the internet, and also servers on your own computer and in your network that let anyone in, such as a development database without a password. What it reads in the job's folder it can send away.
- Servers on your computer that do things for whoever asks, such as a debugger or a Docker that listens on a port. They act with your rights, not with the agent's.
- Claude Code's pass. The agent can read it, and somebody who gets it can use your Claude account until it ends.
- The result. When you put the change into your project and run it or its tests, it runs with your rights. Read it first.
- On a Mac, a program that the agent started can go on after the job. It stays shut in, but it keeps the network and the pass. When Dalan itself was cut off, it gives the job out again only after such a program has ended, and names its process number until then.
- Names. On a Mac it can see that a file exists, and its size and date, but not what is in it.
- How much processor time and disk it uses. For memory there is only [the limit that protects your computer](#stop-limits-and-failures).
- Printing the list of processes: `ps` does not run in there on a Mac, and `mktemp` needs a file name there, because macOS gives it a folder that is closed.
- A fault in the system's own protection. On Linux, with bubblewrap 0.8 or newer, the agent can also make no user namespace of its own, which leaves it less of the system's kernel to try. A sandbox that the agent or a browser brings along then does not start in there.

**When your computer cannot do it,** for example because bubblewrap is missing or AppArmor refuses it, Dalan starts nothing. It says that the agent could read and change all your files, says what to repair, and asks whether to go on without the protection. The default answer is no. `--unconfined` before the two dashes answers yes beforehand, also for an agent that needs your own settings or sign-in.

## First start

The first start for a worker asks you to type six characters, as every sign-in of a worker does. It is not asked again while the sign-in lasts.

Beside `dalan try --local`, the trial prints the whole line for a second terminal, with its `DALAN_HOME`. Answer `y` in the trial's terminal if it shows the code that the runner printed. With a service of your own, no `DALAN_HOME` is needed.

A repository must be allowed for the worker: `dalan worker allow NAME OWNER/REPO`. To change code, the worker also needs repository tools. With an installed service: `dalan service workspace on`. A trial has them. Run it again after you add a worker. Without them the runner says so and does not start your command for a job that changes code.

## What happens for each job

1. Dalan makes a new folder with the exact commit of the job. A private repository needs the GitHub CLI (`gh`), signed in on this computer with `gh auth login`. An SSH key alone is not enough. Files that Dalan withholds are not in the folder.
2. It starts the command in that folder, with the job as its last argument. You see the time and the job's title, and on a terminal one line that says that it still runs and for how long. When the command has said nothing for a minute, that line says so too. Nothing is stopped for that. What the command prints is not shown; `--show-output` shows all of it, and then neither of those two lines comes. When a command succeeds and its error output has a line that reads like a warning, you see the last such line; the sender does not get it. The command gets your environment without Dalan's own settings, and without the programs, libraries and Python environment of the project you started the runner in (the Git repository around that folder, or else the folder itself): they would run your copy of the code in place of the job's. A Python environment or `PATH` entry outside the project stays, and so does everything when you start the runner in your home folder.
3. It sends back the changes and what the command said, removes the folder when nothing in it would be lost, and waits for the next job. A very long answer keeps its start and its end, and says that the middle was cut.

The result line says `done` or `blocked`. Below it are the names of the changed files (at most five, then how many more) and the command that shows the full text, `dalan get ID`. When the command did not deliver, its last lines are there too. `tests not reported by the agent` means that the command reported no test run that Dalan could read, and Dalan checked nothing itself; `the worker says: tests passed` is what the command printed, not a check by Dalan.

## When nothing can be seen of the work

Silence does not show that an agent is stuck: Claude Code prints nothing before it is done, and one answer of a model can take minutes. So Dalan never ends a job because of silence. A minute after the start it looks for a sign of work: something printed, a changed file, a tool that the agent started, an answer in Claude Code's transcript for the job's folder, or an answer in OpenCode's log. When there is none, whoever sent the job reads that no work is visible yet and that the job goes on, and a `dalan wait` ends with that message. They can wait again or cancel.

A usage limit is different, because the agent says it. OpenCode 1 then waits for as long as its provider asks and prints nothing, so the runner has OpenCode write its log to the error output too, and reads there whether the limit is reached. The runner takes the lines of that log out of what it shows and sends. The same words in a job, a file or another program's log do not count. A few seconds after such a message, if the agent does not go on, the runner stops the command, and the job ends as described below for a command at its limit. In a trial the runner also shows the command for another agent that it finds on this computer. That agent is kept in its job's folder too. When the limit is the one of OpenCode's free models, the runner also says that everyone behind the same internet address shares it. It never starts one by itself: that agent may use your own plan.

## When the command does not deliver

A job is `blocked` when its command stopped with an error after 30 s or more, reached the time limit, ended without saying anything, or changed no file for a job that should change code. The report names the worker, says which of these happened and gives the command's last lines. A program cannot tell a used-up allowance from another error, so **Dalan does not give such a job to another worker by itself**. Send it again, to the same worker or to another allowed one, if you want that.

## When the job passes to another worker

A job that you sent without naming a worker can pass to another worker that you had allowed for its repository when you sent it. That happens after 30 minutes without a sign of work (the computer sleeps, or the runner was killed or stopped). It also happens when the runner cannot give its command a text that long, or when repository tools are off for its worker and the job changes code, but then only if another worker is free; otherwise the job ends for the sender. For a job that changes code, the other worker needs repository tools: `dalan service workspace on` gives them to workers that you added. Whoever sent the job reads one sentence, such as `w1 went quiet, so Dalan gave the job to w2.`

A runner that comes back after that stops its command, says `Dalan took this job back`, keeps the folder if anything in it did not arrive, and waits for the next job. What it sends late changes nothing for the job, unless the command's own words refuse it for safety. A command that ends at once with an error is different: the job stays with its worker.

## When the folder stays

**A job's folder is deleted only when Dalan has everything in it that differs from the start, or nothing differs.** There are two exceptions: a job that you cancelled, and a folder that holds nothing but ignored files after its result arrived (see below). When a job that you cancelled had changes in its folder, they are removed with it, and the runner says which they were. Only your own cancel removes a folder. When Dalan stops a job (a refusal, a used-up allowance, an ended approval or a time limit), when a correction replaces it, or when the runner cannot tell who cancelled, the folder is kept like any other. In every other case (a finished job, a job that Dalan stopped, an error, Ctrl-C, a runner that was killed, a result that Dalan would not take) the runner keeps the folder and says where it is and what was not sent:

- changed or new files that could not be sent, for example a symbolic link, a file that is too large, more than 200 new files, or a repository inside the repository;
- commits on another branch, commits before one that put a file back as it was at the start, and a stash. Of several commits on the same file you get the last state; the steps before it do not keep the folder;
- files that the repository ignores, such as `node_modules/` or a report written to an ignored folder;
- files that the command wrote beside the working folder;
- a change that Dalan does not hand out, because it holds something that looks like a password or token;
- anything, when the folder can no longer be read with git.

The job's result, or its progress when the job went back to the queue, says the same. After a job that did deliver its result, a folder that holds nothing but ignored files stays only until a later job leaves such files, so that they cannot fill the disk. When you have changed one of its other files by then, it stays. The other kept folders stay until you delete them; they are under `worker-run/NAME/jobs` in Dalan's data folder.

After a result that Dalan would not take, the runner also stops. When it takes that job again, it starts from the beginning: what the earlier try already sent is set aside and is not part of the result. While Dalan does not answer, the runner tries again, and after a minute it says what it waits for.

## Inside a job

The agent that the command starts is the worker, so it cannot hand the work on. Its Dalan plugin refuses to send jobs, and the `dalan` command only reads: `submit`, `correct`, `cancel`, `materialize` (publishing), `worker allow` and `deny`, `checks enable`, `connect` and every other command that sends work or changes a setting answer `You are the worker; do this work yourself.`

This stops mistakes, not a hostile agent. Outside a trial the command runs with your own rights, so a program that means to can get around it.

## Stop, limits and failures

- **Ctrl-C** stops the command and puts the job back in the queue. A second Ctrl-C does not wait for the command. When Dalan does not answer, the runner says that Dalan still holds the job; start it again to settle that.
- **A job you cancel** is stopped within a few seconds, and the next one is taken. On an installation made before 0.9.110, the next one may wait until the cancelled job's time is up.
- **`--max 60m`** is the longest one job may take; `90s` and `2h` work too. Time in which the computer sleeps does not count.
- **`--allow-agent-settings`** also takes a commit from outside the repository, or changes sent with the job, that hold settings for your agent (see the top of this page).
- **`--unconfined`** lets the agent of a trial work with your own rights (see above). With an installed service it changes nothing.
- **`--show-output`** passes everything that the command prints to your terminal as it comes. No line then says that the command still runs or has said nothing for a minute. **`--quiet`** shows none of it, also not its last lines or the line that says it still runs. What Dalan sends back to the sender is the same in all three cases.
- **A command that ends at once with an error** (a used-up allowance, a missing sign-in), or that meets its usage limit in the first 30 s (a known message of Claude Code, Codex or OpenCode is all that it prints, or the last line before it ends with an error, or OpenCode's log says so), gives the job back, and the runner stops with what the command said. It takes no job until you start it again. The job stays with this worker, and whoever sent it is told at once what the command said, which other workers are free and how to use one. After a refusal of the job, that message gives no command. Changes the command made before it stopped are kept and are not sent; the next start names the folder again.
- **Three jobs in a row that fail within 30 s** also stop the runner.
- **A runner that was killed** stops what its command left running when you start it again, then puts that job back if it is still its own. If it cannot prove that the command has stopped, it says so and takes no job. On Linux that includes a program that may be the command's but does not show it, such as a key agent that the command started: the message gives its process number.

**Too much memory.** Dalan stops a job in two cases: the agent and everything it started hold more than half of the computer's memory while the computer is running out (on Linux: less than a tenth of it and less than 4 GB left; on a Mac: the system calls it critical), or they hold more than the computer has. The sender then reads how much it was. A big build or test run on a computer with room goes on. This holds for every agent, also outside a trial.

## Not covered

- One job at a time for each worker name.
- Changes go back as one patch: no symbolic links, no new submodules, and no file whose own part of the patch is over 256 KB.
- A command cannot ask you a question while it works, and reads no notes: a note you send then is not given to it, and the job's result says so.
- The runner does not start by itself after a restart of the computer.
- macOS does not show whether one of its own programs (such as `sleep`) came from the command. One that outlives the command's first process keeps the next start from taking jobs until you stop it; one that also leaves the command's process group is not found.
- On Linux, a process that leaves the group and also replaces its environment is not found. Neither is one that runs as another user.
- A job that should only answer is reported `done` when its command exits successfully and printed an answer; without one it is `blocked`. Dalan knows the usage-limit messages of Claude Code, Codex and OpenCode when they are all that the command printed. Another short text that looks like one is sent as the answer, with a sentence that says so.

A worker on another computer cannot use `worker run`. [Waking a worker](pull-workers.md) shows the other ways.
