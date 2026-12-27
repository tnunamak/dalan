# Install and first job

## Sub-features

- `self-check`: the installed package starts a bridge, and its own check passes.
- `status`: `status` shows a running bridge with the worker `local`.
- `leaves-your-home-alone`: outside the trial folder, no file in the person's home is new, changed or missing since before packing and installing Dalan.

## How to get to it (user POV)

`dalan try --local`, then `dalan status`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py install-and-first-job --evidence-dir artifacts/verify-dalan
```

## Gotchas

The last claim takes its first picture after the harness creates its own fixture setup and before packing and installing Dalan; it looks at the home folder of this run, not at the whole disk. npm's cache and the folder for temporary files aren't counted.
