# Send a job and get the result

Two jobs run one after the other, each with its own random word. A result that belongs to the other job is noticed.

## Sub-features

Each exists for the `first` and the `second` job:

- `-report`: the finished report holds this job's word.
- `-patch`: `apply` changes one file in the person's clone, to this job's word.
- `-listed-once`: the job is in the list of finished jobs once.

- `recent-includes-just-sent`: the second job appears in recent jobs immediately after submission.
- `recent-newest-first`: that new job is first, followed by the first job.

## How to get to it (user POV)

`dalan worker allow`, `dalan submit`, `dalan wait`, `dalan get`, `dalan apply`, `dalan jobs` and `dalan recent-jobs`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py send-a-job-and-get-the-result --evidence-dir artifacts/verify-dalan
```

## Gotchas

The practice repository isn't on GitHub. This run's own Git settings send every GitHub address to a local copy, so a worker can't reach a real repository.
