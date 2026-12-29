# Proving a worker command has ended on Linux

A worker must keep its job while a program from that job may still run. It must never stop a stranger to make room for the next job.

## Two independent observations

Keep the process group and environment mark. They identify the programs the runner can ask to stop. A missing mark does not give permission to send a signal.

When the system manager has delegated a writable subtree to the runner, create one private child control group per start. Choose a random name independent of the mark used to identify signal targets. Save both with the boot ID before spawning. Move the launcher itself into the group before it executes the command, with the existing arguments, environment and open files. If that move fails, the command must not start. If the runner cannot create a group, keep the existing launch path.

Read the group's recursive `populated` flag in `cgroup.events` after the ordinary process check finds nothing. A populated group or an unreadable flag holds the job, also after a runner restart. A missing group or a changed boot means no program can still be in that group. Remove only the empty group of this start. Never signal a process just because it is listed in a control group.

Moving a process into a sibling scope can empty the private group. Linux still shows its session in `/proc/PID/stat` even when it hides the environment. The detached command starts a session whose number is its process ID. A hidden member of that session keeps the job on hold even outside the group. A reused number can cause a conservative hold, never a signal.

## Limits and checks

A hidden process can leave both the group and the session. Unless its owner or age rules it out, it also holds the job. An unrelated program that hides its environment can therefore delay the next job. A program that deliberately replaces the mark with an ordinary readable environment and leaves the group is outside this check. Stronger isolation would require preventing migration or tracking descendants independently, for example with a supervisor that adopts orphans as in the mirror fetcher.

Exercise the decisions with synthetic process lists and group files. A Linux integration run needs a delegated subtree, a command that spawns a detached child, a move to a sibling scope, a runner restart, and an unrelated process that survives the whole test. Keep the existing path on other platforms.
