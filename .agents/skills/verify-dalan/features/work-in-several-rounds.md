# Work in several rounds

Work on one matter goes on for days. A person sends a job, then a further wish, then a correction. They pause Dalan for a while, line up a job behind another one, take one back, make a backup and start Dalan again the next morning.

## Sub-features

- `--follows`: each round has its own report and patch, and its worker reads the result of the round before.
- `pause`: the screen says that it is paused, why, until when and how to go on. New jobs wait.
- `--after ... --pass-result`: a job that is held until another one has ended, and then reads its result.
- `cancel-if-queued --command-key`: a job that nobody began is taken back, and the same question gets the same answer.
- `backup` and `restore --archive`: a copy that an ordinary SQLite program can read, with every job.
- After a restart, every earlier round, the withdrawal, the waiting job and the job behind it are as they were.

## How to get to it (user POV)

`dalan submit --follows ID`, `dalan submit --after ID --pass-result`, `dalan pause`, `dalan resume`, `dalan cancel-if-queued`, `dalan backup`, `dalan restore`, `dalan get`, `dalan apply`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py work-in-several-rounds --evidence-dir artifacts/verify-dalan
```

## Gotchas and limits

- `restore --yes` needs a complete saved configuration, which a trial doesn't have. The automatic tests cover it.
- A paused trial doesn't start again before the pause ends, so the journey ends the pause first.
- A question from the worker and its answer need a worker that is connected over MCP. The stand-in is a plain program and can't ask.
