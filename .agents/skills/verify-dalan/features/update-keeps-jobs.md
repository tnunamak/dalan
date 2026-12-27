# An update keeps the jobs

The last released version finishes one job and leaves another waiting. Then this checkout starts in the same home.

## Sub-features

- `before-…`: the released version returned the first job correctly.
- `finished-job-report`, `-patch`, `-listed-once`: after the update the same result is still there, once.
- `waiting-job-still-waits`: the other job is neither lost nor done.
- `waiting-job-report`, `-patch`, `-listed-once`: a worker connects again and finishes it.

## How to get to it (user POV)

Stop Dalan, install a newer version, and start it again with the same home.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py update-keeps-jobs --evidence-dir artifacts/verify-dalan
```

`DALAN_FROM` names another start, for example `DALAN_FROM=@tnunamak/dalan@0.9.130` or the path of a package.

## Gotchas

This proves that the newer version takes over the stored jobs. It doesn't drive `dalan service update`, which replaces an installed background service. After a trial stops, its worker's sign-in has ended, so the worker is approved again.
