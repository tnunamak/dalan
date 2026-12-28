# The screens tell what matters

One real job runs to its end. Then `dalan status`, `dalan status --all`, `dalan inbox --all` and `dalan get` are read in a real terminal, first as they are, then in about fifty situations that take days to arise: a worker that is silent, a full disk, a job that waits for its owner, a result that can't be used.

## Sub-features

- `ordinary-…`: each screen with one finished job.
- `SITUATION/status`, `/status-all`, `/inbox`, `/get`: the screen names the situation and what to do. The list is in `scripts/situations.py`.
- `whole-words`: no screen shows a missing value, such as `undefined` or `NaN`.

## How to get to it (user POV)

Read the four screens in a terminal. An agent that calls the same commands without a terminal gets JSON instead.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py screens-tell-what-matters --evidence-dir artifacts/verify-dalan
```

## Gotchas

A relay stands between the command and the bridge. It passes on the bridge's real answer with one point changed, so this proves what the screens say about a situation. It doesn't prove that the bridge notices the situation. A situation whose words are already on the ordinary screen ends as `BLOCKED`, because it would prove nothing.

When you add something a person must notice, add its situation to `situations.py`, with the facts that the person needs and not the exact sentence.
