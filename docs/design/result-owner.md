# Who answers for a result

A job finishes, or its worker asks something, and the agent that sent it never hears of it. This page says why that happened, from the records of two weeks, and which rules end it. The rules are checked over every reachable state in [ResultOwner.tla](../../spec/tla/ResultOwner.tla) (`scripts/result-owner-model-test.mjs`). Status: design. No rule below marked *new* is in a release.

## What went wrong (12 to 25 December 2026, one busy installation)

Eight results were lost, 173 were read late, and 26 of 65 questions ended without an answer. Nothing was lost in storage or on the way. Each time Dalan had the result and nobody answered for it any more.

| What happened | Cases | Rule |
| --- | --- | --- |
| A helper ended its turn before its result came. Nobody told the agent that had started it, which worked on, in three cases for about 890 more turns. Two of the results reported serious bugs. | 6 lost | 2 |
| The session that waited had ended. | 1 lost | 3 |
| The sender named no way back, and did not ask or asked hours later. | 1 lost, 158 late | 3 |
| The sender was idle for a day. | 4 late | 3 |
| The sender worked on and called Dalan up to 125 times. No reply said that its result was there. | 3 late | 1 |
| The sender had used up its message limit. It began 141 turns in the nine hours that it waited. | 7 late | 1 |
| The job said `queued`. The sender took it for one that no worker had begun, and cancelled it. The worker had asked a question. | 11 questions | 4 |
| The sender cancelled a group of jobs after one question, and did not know that the others had asked too. | 5 questions | 4 |
| Only a person may decide the question, and only an agent was told. None of these was answered. | 6 questions, 3 of them also in the row for `queued` | 3 |
| A message said "nobody has read this" about a result that was read: some reads left no record. | 15 messages | 5 |

One late row (a session without a transcript), the canceller of one question, and about 2,300 old rows without a record of the read stay unknown. A read record on every path (rule 5) makes the last kind measurable. Six more questions were seen and cancelled on purpose; they are not losses.

## The cause behind the cases

Dalan holds a result for **one name** and then waits for that name to act. An agent is not a mailbox: it ends its turn and may never begin another one, it continues under another session, or it is a helper whose task is over. From outside, "slow" and "never again" look the same. So waiting for the name cannot be made safe by better detection. Somebody else has to answer after a time, and the last one in the line must be somebody who is always there.

## The rules

**The line.** Each job has a line: the agent that sent it, the agent that started that one as a helper, the person. A thread counts as the same agent after a move to another account.

1. **A turn that begins says what waits** (*new*). At each turn Dalan's existing prompt hook lists the agent's finished, unread results and open questions, until they are read or answered. It keeps no mark of what was shown, so compaction, a crash or a second session cannot use it up. It starts nobody, so no limit applies.
2. **After 30 minutes it is also the next one's** (*new*). Then the agent above the sender hears of it at its turns, too. 99 of 100 results are read within 18 minutes. Who answers is worked out from the line and the time at each look and is never stored. So there is always exactly one, also after a crash, an update or the way back.
3. **At the end stands the person** (*new*). After another 30 minutes, or at once when only a person may decide or the job named no way back, it stands on one list: in `dalan status`, `dalan inbox` and the line that a new session in the same repository gets today, which now waits a day and leaves out questions.
4. **A question is not `queued`** (*new*). The status word is `waiting_for_answer`. Cancelling a job with a question that the sender was not shown is refused once, with the question in the refusal. Some senders read the database and not the reply; the refusal reaches them all.
5. **Every read counts** (*new*). Reading by anyone in the line, deciding and applying each leave a record, also when the report names no patch.
6. **One start at most** (*kept*). A message that can start an idle agent is stored first, in the one table that every version reads, and names each result once. A hand-on shows; it never starts a second agent. When the answer to a send is lost, it counts as sent.
7. **The first word counts** (*kept*). A patch is applied behind its reservation. An agent that comes second is told who was first.

**What is promised.** Every finished result and every question is read, answered or decided, or it stands on the person's list within an hour. No result starts two turns, and no patch is applied twice. While one agent of the line goes on working, an agent takes it and the person need not. All of it holds after an update and after going back to 0.9.130, whose own rules apply while it runs.

**What is not promised.** Dalan knows that a result was handed over, not that it was understood: an agent that is killed directly after it read an *answer* leaves a closed result (a patch stays open until it is decided). Two agents can both read one answer. A person who looks at no list sees nothing.

## What the model says

Each row of the table is a scenario. With the rules of 0.9.130 it fails, with all rules it holds, and without its rule it fails again. Then everything happens in every order: rest, end, move, compaction, a full limit, a lost send, a cancel, an update and the way back. The model assumes that time passes and that a *busy* agent goes on. It assumes nothing about an idle agent, a new session or a start.

## What is kept, and what changes

- [Architecture v3](target-architecture-v3.md), W2: the inbox is the floor, one occurrence for each event, no second receiver inbox, no automatic start of another actor. All kept: a hand-on is a view of the same record. Amendment 16 (messages to a thread) stays as it is, with its limits and exclusions.
- Amendment 5 fails "if two sessions of one owner lose or duplicate an inbox item". Losing is what rules 1 to 3 end. Two agents may now *see* one item; one record closes it for both.
- [Result return](result-return.md), decision 16, "at most one notice per finished job", is replaced for the agents of the line. A notice that is shown once is gone with the context that saw it. It stays for everybody else: another session never hears of the result itself, only of the number on the list.
- An earlier try stored who answers in the table that 0.9.130 acts on, and one result could start two agents after a downgrade. Here nothing new is stored but the line, which never changes.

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
| A message waited behind a long turn, or behind a question to the person. | 246 late | T3 shows the sender how long its message has waited |

**What holds without a change to either program.** A direct helper's final report reaches a parent that runs again: 6,197 of 6,356 were read, half of them within a second. Compaction lost none of 25 results that arrived shortly before it. Rules 1 to 7 hold for everything that is sent through Dalan.

**What cannot be promised without a change.** That a message, or a helper's end, is seen when the receiving run dies. Both programs hold the record, so a check from outside can list such cases for a person. It cannot deliver them safely: only the program knows whether a run will still answer.
