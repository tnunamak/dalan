# Connect a worker

## Sub-features

- `no-active-connection` and `before-approval`: until the person says yes, nothing is connected and the job waits.
- `connection-listed`: after the yes there is exactly one connection of this worker.
- `connected`: the worker then finishes the job that was waiting.

## How to get to it (user POV)

`dalan try --local` in one terminal and `dalan worker run local -- COMMAND` in another. Both show a code. The person compares them and answers `y`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py connect-a-worker --evidence-dir artifacts/verify-dalan
```
