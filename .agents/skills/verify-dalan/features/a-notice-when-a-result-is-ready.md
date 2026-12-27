# A notice when a result is ready

A person who closed their coding agent sees on their computer that results are waiting.

## Sub-features

- `one-notice-for-both`: two results that arrive together make one notice with their number. A result from before the notices were turned on, and one that was read already, don't count. Nothing is repeated.
- `results-stay-unread`: the notice doesn't mark anything as read.
- `off-is-silent`: after `dalan desktop-notices off` nothing appears.

## How to get to it (user POV)

`dalan desktop-notices on`, then a job that ends, then `dalan inbox`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py a-notice-when-a-result-is-ready --evidence-dir artifacts/verify-dalan
```

## Gotchas

A stand-in takes the place of `notify-send`, so no notice appears on your own screen. The walk waits on purpose for more than two minutes. macOS isn't driven.
