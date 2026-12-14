# Why Dalan chose this storage folder

Run `dalan paths --json` in the running service's HOME and environment.
The `config_dir`, `data_dir`, and `state_dir` values are the folders Dalan
selected. The command doesn't open their contents, move files, or change settings.

A `warnings` entry means Dalan set aside a populated alternate folder. Its
existing `chosen`, `passed_over`, and `missing` fields still identify the
selection and the known missing pieces. Use the new `reason` and `next_step`
fields to decide what to do:

- `incomplete_alternate_root`: the alternate folder doesn't have every
  required piece that Dalan found in the selected folder. Keep using the
  selected folder. If you intended to migrate, first verify a complete backup
  and then follow the [upgrade guide](dalan-upgrade.md#existing-homes-and-explicit-path-migration).
- `unknown`: the warning couldn't attribute the choice to a missing piece;
  for example, the folder might have changed during the inspection. Keep using
  the selected folder and run the same command again before changing files.

An empty scaffold doesn't trigger this warning. Different areas can
intentionally use different roots without a warning. The command doesn't
change how a linked root is selected. Plain output and single-root selectors
retain their existing warning text; use JSON for the new explanation.
