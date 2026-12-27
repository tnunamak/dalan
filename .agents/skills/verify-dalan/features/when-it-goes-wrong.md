# When it goes wrong

A person makes the usual mistakes, GitHub can't be read, and a worker's command fails.

## Sub-features

- `no-bridge`, `repository-…`, `commit-…`, `worker-…`, `no-id`, `no-brief`, `broken-file`, `command-…`, `job-…`, `id-…`: each refusal names the mistake. Where there is a remedy, it gives it.
- `github-cannot-be-read`: the answer comes within a minute and says that nothing was sent and that the job can be sent again.
- `nothing-was-queued`: no refused attempt left a job behind.
- `sent-in-the-end-…`, `sent-twice-is-one-job`, `same-id-other-words`: the same ID then works once.
- `failed-command-…`: a command that fails is told as a failure, not as a success.

## How to get to it (user POV)

`dalan submit` with a wrong job, a mistyped command, or no Dalan running.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py when-it-goes-wrong --evidence-dir artifacts/verify-dalan
```

## Gotchas

"GitHub can't be read" is a second repository for which this run has no GitHub sign-in. A connection that hangs isn't driven.
