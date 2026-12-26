# Correction receipts

## The problem

A user sends a running job a note or a correction. Today nothing tells them whether the worker read it. Of 7,734 claims, 8 ever saw an owner note, and a note is only "seen" as a side effect of a worker read. `dalan_correct` says it "cancels nothing". A cancel returns `compute_stopped:false` with no account of what did stop. A note sent after the job finished is accepted and then read by nobody. Failures F11 (correction before finish), F12 (finish before correction) and F13 (correction with a question open) in `failure-table.md` have no facility.

## Decision

Reuse the channel workers already read: owner notes, which the worker receives in its `claim`, `resume` and `get` responses (and in the deferred `finish` reply). Add a receipt to each note, for the sender. Add no new transport.

A note has one of three states:

- **queued**: stored, and no worker response has carried it yet.
- **delivered**: the first worker response that carried it (claim, resume, reclaim or `get` by the live holder) wrote a row in `note_deliveries` with the time, claim ID and claim epoch. The row key is the note ID, so the first write wins and later reads change nothing: delivered is recorded once.
- **superseded**: the job finished or was cancelled before any response carried the note. No worker will read it.

The receipt shows in `dalan_result` and `dalan get` as `owner_notes[].receipt`, and the `dalan_note` reply starts it as `queued`. A correction (`dalan_correct`) already adds a bridge note to the earlier job, so its receipt is the same field. The worker's own `get` strips receipts; it reads the note, not the sender's bookkeeping.

A note on a finished or cancelled job is refused with `job_ended: ... Nothing was sent. To change the work, submit a correction with dalan_correct`. This closes F12 for notes: the sender learns at once instead of never.

Cancel gets a `stop_report` in plain words:

- Queued and never claimed: nothing ran; it will not be picked up.
- Claimed: authority is withdrawn. Bridge side: host sandbox checks stopped and verified, none ran, or N not verified. Not stopped: the worker's own compute. A hosted agent may keep thinking until its next call; that call is refused, and anything it sends is kept only as audit evidence.
- Already cancelled: said so.

`compute_stopped` keeps its meaning (verified bridge-host stop only). The text states the part it cannot see.

## A protocol job's finish

A protocol job (a job under a work contract, with several rounds) could finish without its worker having read the owner's last note. Two answers were possible: turn its finish back with the note, as for an ordinary job, or refuse notes to such a job and name the correction instead. We turn the finish back. A correction withdraws the running job, so it is no substitute for a note that only adds something, and notes sent before the claim already work.

- The check stands where the ordinary one stands, in `finishOnce`, before anything is stored. The keyed command is rolled back whole: its key is not spent, the revision does not move and no event is written. The same command, sent again, is accepted, and from then on it gives its stored answer.
- It is turned back once per claim and newest note. The marker is a bridge note (`note_bridge_unseen_…`), like the other finishes that are turned back once. A newer note turns the finish back again.
- An ordinary finish is turned back until the worker calls `get`. A protocol worker cannot always do that: past its fixed deadline, or on a second claim, its `get` records no reading. So its next finish counts. The note then shows `superseded`, and the marker says that the reply carried its text.
- What stays: when the reply with the note is lost and the worker repeats its finish, the finish is stored without the note. The owner sees `superseded`.

## Prior art

Cursor's background-agent follow-up returns 202 when the message lands, and a retry can deliver it twice. Codex `turn/steer` and `interrupt_agent` separate steering from stopping. A2A message send returns a task state. We take the same shape (an accepted-and-state reply), and make delivery exactly-once by keying on the note ID.

## Expect it to work because:

The delivery points are the same code paths that build the responses carrying `owner_notes` (claim, `startNextEpoch`, `markNotesSeen` for `get`), so a receipt exists exactly when a worker response held the note. The key is the note ID, so a repeated read cannot record a second delivery. Superseded is derived from job status, so it cannot disagree with it. Tests in `scripts/correction-receipts-test.mjs` run the real bridge: queued, then delivered once across repeated reads, a later note queued separately, refusal after finish with the fix, superseded after cancel, and the three cancel texts. The likeliest wrong assumption is that a response was actually read. The bridge cannot know that; "delivered" means the response carrying the note was built for the live claim, which is what Cursor's 202 also means.

## Not built

- Worker read-acknowledgment (the worker saying "I applied it"); the receipt proves delivery, not use.
- Stopping a worker's own compute; a cancel refuses its next call but cannot interrupt a hosted agent.
- Correction-with-open-question ordering (F13), which depends on B3.
- A schema version bump: `note_deliveries` is created if missing, like the read indexes, so older code still opens the database.
