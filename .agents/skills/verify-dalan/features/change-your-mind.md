# Change your mind

Jobs are cancelled, corrected and decided, and messages are withdrawn, while another job waits and must not be touched.

## Sub-features

- `wait-…`: a wait ends in time and says that no worker is running.
- `cancelled`, `other-job-untouched`, `cancelled-stays-cancelled`: only the named job stops, for good.
- `message-…`, `note-too-late`: one message waits, a withdrawn one is gone, and a finished job takes no note.
- `inbox-…`, `decision-kept`: a decided result leaves the inbox and keeps the decision.
- `no-correction-over-a-finished-patch`, `correction-linked`: a correction can't replace a patch that waits for a decision. A cancelled job names its correction.
- `kept-job-…`, `correction-…`: both jobs finish with their own word.

## How to get to it (user POV)

`dalan cancel`, `dalan correct`, `dalan note`, `dalan tell`, `dalan untell`, `dalan inbox --mark-read` and `dalan decide`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py change-your-mind --evidence-dir artifacts/verify-dalan
```
