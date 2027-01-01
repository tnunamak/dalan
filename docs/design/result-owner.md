# Who answers for a result

> Since 0.9.152 one list and one bell carry results, questions and messages to the agent of rule 1 to 3: [How things reach your agent](reach-my-agent.md).

A job finishes, or its worker asks something, and the agent that sent it never hears of it. This page says why that happened, from the records of two weeks, and which rules end it. The rules are checked over every reachable state in `spec/tla/ResultOwner.tla` (`scripts/result-owner-model-test.mjs`), and on the real program (`scripts/result-owner-e2e.mjs`, `src/work-owner.test.mjs`).

## What went wrong (12 to 25 December 2026, one busy installation)

Eight results were lost, 170 were read late, and 26 of 65 questions ended without an answer. Nothing was lost in storage or on the way. Each time Dalan had the result and nobody answered for it any more.

| What happened | Cases | Rule |
| --- | --- | --- |
| A helper ended its turn before its result came. Nobody told the agent that had started it, which worked on, in three cases for about 890 more turns. Two of the results reported serious bugs. | 6 lost | 2 |
| The session that waited had ended. | 1 lost | 3 |
| The sender named another reader (`owner-digest`). Dalan did not keep who had sent the job, so it could not tell the sender, which worked on. | 1 lost, 158 late | 1 |
| The sender was idle for a day. | 4 late | 3 |
| The sender worked on, and nothing said for ten hours that its result was there. | 1 late | 1 |
| The sender had used up its message limit. It began 141 turns in the nine hours that it waited. | 7 late | 1 |
| The job said `queued`. The sender took it for one that no worker had begun, and cancelled it. The worker had asked a question. | 11 questions | 4 |
| The sender cancelled a group of jobs after one question, and did not know that the others had asked too. | 5 questions | 4 |
| Only a person may decide the question, and only an agent was told. None of these was answered. | 6 questions, 3 of them also in the row for `queued` | 3 |
| Dalan files a result that nobody decided for a week. In two places it then took its own filing for a decision, and the result was closed unread. | the first 3 of the first row | 5 |
| A message said "nobody has read this" about a result that was read: a report that names no patch left no record of the read. | 15 messages | 5 |

**Unknown, and what would settle it.** One late row (no transcript of the session); who cancelled one job with a question (Dalan stores "owner" only); 9 results of an editor client that keeps no log here; 6 results found only in another agent's transcript; 8 answers that came after an hour; about 2,300 old rows without a record of the read. Many agents read results straight from the database or from files, and no record can come from that. Six more questions were seen and cancelled on purpose; they are not losses.

## The cause behind the cases

Dalan holds a result for **one name** and then waits for that name to act. An agent is not a mailbox: it ends its turn and may never begin another one, it continues under another session, or it is a helper whose task is over. From outside, "slow" and "never again" look the same. So waiting for the name cannot be made safe by better detection. Somebody else has to answer after a time, and the last one in the line must be somebody who is always there.

## The rules

**The line.** Each job has a line: the agent that sent it, the agent that started that one as a helper, the person. Dalan keeps the session and the thread that sent each job, whoever is to read it. They travel in a header, because an older bridge would count a new field to the job's identity and could then take a recovered offer for another job. A thread counts as the same agent after a move to another account.

1. **A turn that begins says what waits** (*new*), and so does a reply of the `dalan` command or an MCP tool, for a long turn and for agents without a prompt hook. An answer is listed until it is read, a patch until it is decided, a question until it is answered. There is no mark of what was shown, so compaction, a crash or a second session cannot use it up. It starts nobody, so no limit applies. The line is short: a number, the three oldest, and how to end it (`dalan inbox --mark-read ID` for a result that was used without `dalan get`; `dalan inbox --turn --all` names the rest). A reply names unread results and open questions that have waited ten minutes. A job that Dalan ended because no worker began it in time is told like a result.
2. **After 30 minutes it is also the next one's** (*new*): the agent above the sender hears of it at its turns, too. In the last three days 98.7 % of results were read within 18 minutes. From a read on, the time for a patch runs 48 times slower, so it is handed on after a day, and never handed back. Who answers is worked out from the line and the time at each look and is never stored. So there is always exactly one, also after a crash, an update or the way back.
3. **At the end stands the person** (*new*): after another 30 minutes; after the first 30 when nobody is above the sender, or T3 cannot say who; at once when only a person may decide or nobody knows who sent the job. The list is in `dalan status`, has no limit in days, and keeps each item until somebody closes it. When T3 names the agent above only later, the item goes back to that agent for its half hour. A patch that was read and not decided is a number of its own there. The line that a new session in the same repository gets once a day stays as it is, with its limits.
4. **A question is seen before a cancel, and named after it** (*new*). A job whose worker waits for an answer says so in the job lists, and rule 1 tells its sender. A cancel is never refused, because a person must always be able to stop a job. Its reply names the question that it ended, so the sender can send the work again with the answer.
5. **The reads of the line count, and nothing else does** (*new*). A read by one of the line leaves a record, also when the report names no patch. It counts from that reader's turn on: when the agent above looks early, the sender is still told and started, and the agent above is not told later of what it knows. The look of any other agent closes nothing, and neither does what Dalan files by itself. `--mark-read` closes for all, and only a result that is there: a mark on a job that still works would hide what comes later. When a correction is cancelled, the original counts again.
6. **One start at most** (*kept*). A message that can start an idle agent is stored first, in the one table that every version reads, and names each result once. A hand-on shows; it never starts a second agent. When the answer to a send is lost, it counts as sent. A thread that the owner excluded from messages hears of its own jobs and never of those of its helpers: the line skips it.
7. **The first word counts** (*kept*). A patch is applied behind its reservation. An agent that comes second is told who was first.
8. **What stays unread comes back once** (*0.9.142*). On its first day a result is named at each turn, afterwards at most once a day. After a day the sender's thread gets one more message with everything it has not read. After two days, or after one when no message can reach the sender, the result is named in a message to the person's thread, one message a day at most. A job sent with no delivery sends its sender nothing; after a day the person hears of it once, like a result that no message can bring back. For a job that expired in the queue, the sender's one reminder comes as soon as the two-minute wait ends. Nothing files it away and no age deletes its patch. `dalan status`, `dalan inbox` and the agent tools show one number, counted by rule 3. Every order of steps: `spec/tla/UnreadReturn.tla`, `scripts/unread-return-model-test.mjs`.

**What is promised.** Every finished result and every question is read, answered or decided, or it stands on the person's list within an hour and stays there. No result starts two turns, and no patch is applied twice. While one agent of the line begins turns or calls Dalan, an agent takes it and the person need not. An update and the way back to 0.9.130 lose nothing: the first look goes back seven days. On the installation above that puts about 90 old results before the person at once.

**What is not promised.**
- For a job that 0.9.130 sent, Dalan may not know the sender or the agent above it. Then the person comes earlier. While 0.9.130 runs, its own rules apply.
- Dalan knows that a result was handed over, not that it was understood. An agent that is killed directly after a named read of an *answer* leaves a closed result. A script without a named reader sees the result without closing it; name the reader with --consumer or mark it read when done. A patch stays open until it is decided.
- An agent that works for hours without a new turn, a Dalan command or a Dalan tool call can miss a lost bell. A tool reply also omits the reminder if the private socket does not answer in time.
- Two agents can both read one answer. A person who looks at no list and has no thread for the notes of workers sees nothing.
- An editor client names no sending agent, because a person sits in front of it. What it does not take stands before the person at once.
- An agent that has neither a session nor a thread name reads as a person at a terminal does, so from the person's turn on its read closes a result.
- A program that an agent starts inside its T3 thread has the same thread, so it counts as that agent. A follow-up that is held and never sent is not listed.
- A cancel ends the work that the worker had done until its question.

## What the model says

Each cause in the table is a scenario. With the rules of 0.9.130 it happens, with all rules every promise holds, and without its rule it happens again. Then everything happens in every order: rest, end, move, compaction, a full limit, a lost send, a cancel, a filing, a look by someone else, an early read, a job from an older version, a sender with nobody above it, an update and the way back. Marks and corrections are checked with looks, moves and ends. A look reads one day of reports and what was open before: about 20 to 30 ms on that installation, and 60 to 100 ms once after a start. `src/work-owner.test.mjs` compares it with a fresh look after random steps. The model assumes that time passes, and that an agent at work begins turns or calls Dalan. It assumes nothing about an idle agent, a new session or a start.

An independent reader broke this design three times. First, in six places: patches that were read and forgotten, Dalan's own filing, jobs without a known line, jobs for the digest, long turns, and a row of the table with two cases that were none. Then, in six: any agent's look closed a result, a mark did nothing after a look, a read took a patch back from the person's list, an early look kept the sender from being started, the update skipped what was unread, and one query took a second. Those came from working out "closed" from events that were written for something else. It now has a record of its own (`work_reads`), written when somebody reads. Then, in two: a mark on a job that still worked hid its later result, and after the way back a recovered offer could be sent twice. Each has a test, and what is about the order of steps is in the model. The fourth reading found nothing that loses a result, uses it twice or breaks an update.

## What is kept, and what changes

- [Architecture v3](target-architecture-v3.md), W2: the inbox is the floor, one occurrence for each event, no second receiver inbox, no automatic start of another actor. All kept: a hand-on is a view of the same record. Amendment 16 (messages to a thread) stays as it is, with its limits and exclusions.
- Amendment 5 fails "if two sessions of one owner lose or duplicate an inbox item". Losing is what rules 1 to 3 end. Two agents may now *see* one item; one record closes it for both.
- [Result return](result-return.md), decision 16, "at most one notice per finished job", is replaced for the agents of the line. A notice that is shown once is gone with the context that saw it. It stays for everybody else: another session never hears of the result itself, only of a number.
- Since 0.9.116 the reply to a new job names older results of its sender, after three hours and under the same session name. It stays.
- An earlier try stored who answers in the table that 0.9.130 acts on, and one result could start two agents after a downgrade. Here only the line is stored, which never changes, in tables that 0.9.130 does not read.

## Compared with

| | What it does | What is taken |
| --- | --- | --- |
| SQS | A message that is not deleted in time appears again; after some tries it moves to a dead-letter queue. | The time decides, not a guess about health. The list needs a reader, as that queue does: hence the person. |
| Temporal | The result is an event in the caller's durable history. Any process can carry the caller on. | The result belongs to the work. An agent's context cannot be replayed, so Dalan can only show it again. |
| Actor supervision | The parent hears when a child ends. | The line. Agents often end without a sign, so rule 2 needs no sign. |
| Email | Stays unread until it is read, on every device; a message that cannot be delivered comes back. | Rule 1 has no mark of its own. |
| T3 `delegate_task` | A child's end wakes its parent, with a record of claimed and acknowledged results. | The wake, for direct children. A job that outlives the child's turn is outside it: that is the first row of the table. |

## Helpers that never touch Dalan

The same two weeks for helpers and messages inside T3 and Claude Code: 98 lost, 246 late, 89 unknown (a helper said that it still waited, and no later result was found). The cause is the same: each time something was handed to a run or an agent that did not go on, and the sender was told "delivered".

| What happened | Cases | Smallest change that ends it |
| --- | --- | --- |
| A message started a run that ended at a usage limit or was stopped before a model saw it. T3 holds back waiting messages when it knows of a limit, but the message of the run that finds the limit is used up. | 59 lost | T3: a run that ends before its model answered gives its message back to the queue |
| A helper ended its turn while it still waited for something. T3 gave that to its parent as the result, and the helper's next run died at a limit. | 17 lost | T3: a helper's later run that fails is reported to the parent, too |
| The parent was at its limit when its helpers ended. | 10 lost | T3: the same as the first row, and rule 2: then the thread above it |
| Helpers failed at a limit. The parent went on four days later and never named them again. | 6 lost | Claude Code: a session that goes on lists the helpers that ended |
| A session without a screen ended seconds after it had started helpers. | 3 lost | Claude Code: it waits for its helpers, or refuses to start them |
| A `dalan` helper gave back control while its job was open. | 3 lost, counted above | rule 2 |
| A message or a helper's end waited behind a long turn, or behind a question to the person. | 243 late | T3 shows the sender how long its message has waited |
| The parent was stopped, and read the results 38 hours later. | 2 late | T3: the same as the first row |
| A helper's end was in the parent's record, and no turn began for 65 minutes. | 1 late | unknown; T3's log of that hour would settle it |

**What holds without a change to either program.** A direct helper's final report reaches a parent that runs again: 6,197 of 6,356 were read, half of them within a second. Compaction lost none of 25 results that arrived shortly before it. The rules above hold for everything that is sent through Dalan.

**What cannot be promised without a change.** That a message, or a helper's end, is seen when the receiving run dies. Both programs hold the record, so a check from outside can list such cases for a person. It cannot deliver them safely: only the program knows whether a run will still answer.
