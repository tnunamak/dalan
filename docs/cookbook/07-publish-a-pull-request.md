# Publish a finished result as a pull request

Use this when a repository job returned a sealed patch and you want to open a draft on GitHub without applying it to your checkout. Find the patch under `report.workspace_evidence.patch_artifact` in `dalan get REQUEST_ID --json`.

## Preview, check both grants, then publish

1. **Preview first.** From the repository clone, read the decision and file list:

   ```sh
   dalan materialize REQUEST_ID --dir /path/to/clone --dry-run
   ```

   The preview reads the job and patch but does not change your checkout, publish anything, or record a decision.

2. **Check the two grants.** The owner's `materialize.json` policy must cover this repository, and the active relationship attached to this job must independently have a publication grant for it. Stop on `no_standing_grant`, `no_work_grant`, or `relationship_ended`. See [publication setup and refusals](../features/publish-pr.md). `--approve` cannot supply or replace either grant.

3. **Approve this job if required.** If the preview says `per_pr_approval_required` and you want to publish this patch, run:

   ```sh
   dalan materialize REQUEST_ID --dir /path/to/clone --approve
   ```

   If the preview says `standing_grant`, the covering policy already allows publication without the per-job flag. To publish only under existing standing permission, use `--standing-only` instead. Recheck if anything changed after preview; Dalan checks the result and current authority again before publication.

Dalan commits at the pinned base in a temporary worktree, pushes a new `dalan/REQUEST_ID` branch, and opens a **draft**. It never replaces an existing branch, merges, or records a decision on the result. A branch alone does not prove the draft was opened.

## Apply locally or record a decision instead

```sh
dalan apply REQUEST_ID --dir /path/to/checkout
dalan decide REQUEST_ID accepted
```

Choose the command for what you want to do. `apply` changes the local checkout and records `applied` after the write is confirmed. `decide` records a review without changing files. Neither command publishes. If a local apply is interrupted before confirmation, check `dalan get REQUEST_ID --json` and rerun `apply` to reconcile the saved state.
