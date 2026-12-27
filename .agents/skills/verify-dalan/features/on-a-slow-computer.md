# On a slow computer

The bridge's own process is held for 35 seconds during its start. Later its answers come late.

## Sub-features

- `start-says-that-it-takes-long`, `start-succeeds`: a slow start says so and still succeeds.
- `message-goes-on`, `message-does-not-wait`: what Claude Code runs before each message doesn't make the person wait for Dalan.
- `status-waits-for-a-late-answer`: `dalan status` shows the ordinary screen when the answer takes three seconds.

## How to get to it (user POV)

Start Dalan while the computer is busy, or write to Claude Code with Dalan's plugin installed.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py on-a-slow-computer --evidence-dir artifacts/verify-dalan
```
