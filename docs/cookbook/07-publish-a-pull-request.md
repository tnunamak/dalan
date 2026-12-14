# Publish a finished result as a pull request

Use this when a repository job finished with a patch and you want it on GitHub as a pull request, without applying it by hand.

## Prerequisites

- The job is finished and carries a patch (check `workspace_evidence` and `patch_artifact` in `dalan get REQUEST_ID --json`).
- The owner's standing publication policy (`materialize.json`) and the relationship's publication grant must both cover the repository. Without them, `materialize` asks for approval, which `--approve` grants for this run.

## Preview, then publish

Preview the decision and the patch files without changing anything:

```sh
dalan materialize REQUEST_ID --dry-run
```

Then publish from a clone of the repository:

```sh
dalan materialize REQUEST_ID --dir /path/to/clone --approve
```

Dalan commits the patch at the job's base commit in a temporary worktree of that clone, pushes a new branch `dalan/REQUEST_ID` and opens a **draft** pull request. It never replaces an existing branch, never merges, and records no decision. For completed jobs that already have standing publication permission, `--standing-only` publishes without asking.

## Apply locally instead

To put the patch in a working directory without a pull request:

```sh
dalan apply REQUEST_ID --dir /path/to/checkout
```

`apply` writes the patch and records the decision `applied` for you. A failed write puts the files back and leaves the job not applied; if the process dies before the bridge confirms, `dalan get` shows the apply as uncertain and running `apply` again resolves it.

## What you see

`--dry-run` prints the publication decision and the list of patch files, changing nothing. The real run prints the pushed branch and the draft pull request URL. `dalan get REQUEST_ID --json` afterwards shows the decision you recorded (`applied`, if you used `dalan apply`).