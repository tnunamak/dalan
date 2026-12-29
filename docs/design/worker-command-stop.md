# Proving that a worker command has ended on Linux

A command can move a child into a sibling scope and hide its environment. The existing process scan can then miss it.
A new launcher must put the command in a private control group before it can fork, with the original arguments and descriptors.
Save the group identity and boot ID before launch. Use a name independent of the mark used to identify signal targets.
A populated private group holds the job. Empty nested groups must never prevent the next job.
A process that leaves the group needs separate evidence. A session number can be reused.
Check the session leader’s start time against the recorded start and account for an orphan after the leader exits.
An unrelated process can have the same owner and age. Neither fact gives permission to send a signal.
When identity cannot be proved, warn once and keep the existing stop decision. Preserve the launch path without delegation.
Before shipping, test a real delegated group, a move to a sibling scope, session reuse, a runner restart and an empty nested group.
Also verify that an unrelated program survives and the worker can still take its next job.
