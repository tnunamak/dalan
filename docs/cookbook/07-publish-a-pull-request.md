# Publish a finished result as a pull request

Use this when a repository job returned a sealed patch and you want to open a draft on GitHub without applying it to your checkout. The job must have asked for it when it was sent: `dalan submit --publication draft --base BRANCH`. Find the patch under `report.workspace_evidence.patch_artifact` in `dalan get REQUEST_ID --json`.

## Preview, check both grants, then publish

1. **Preview first.** From the repository clone, read the decision and file list:

   ```sh
   dalan materialize REQUEST_ID --dir /path/to/clone --dry-run
   ```

   The preview reads the job and patch but does not change your checkout, publish anything, or record a decision.

2. **Check the two grants.** The owner's `materialize.json` policy must cover this repository, and the active relationship attached to this job must independently have a publication grant for it. Stop on `no_standing_grant`, `no_work_grant`, or `relationship_ended`. See [publication setup and refusals](../features/publish-pr.md). `--approve` cannot supply or replace either grant.

3. **Publish.** If the preview says `standing_grant`, run:

   ```sh
   dalan materialize REQUEST_ID --dir /path/to/clone
   ```

   Dalan checks the result and the current permission again before each write. With a `per_pr` policy nothing is published in this version, because Dalan cannot prove an approval of one job yet.

Dalan commits at the pinned base in a temporary worktree, pushes a new `dalan/v1/HASH` branch, and opens a **draft**. It never replaces an existing branch, merges, or records a decision on the result. A branch alone does not prove the draft was opened.

## From an agent with no terminal

An agent that reaches Dalan only through MCP can call `dalan_publish` with `request_id` and `dir` (the absolute path of the local clone). It runs the same code as `dalan materialize`. `dry_run` defaults to `true`, so a first call only previews. Set `dry_run` to `false` to publish. The call gives up after 90 seconds; a draft may still have been opened, so look for the `dalan/v1/…` branch or draft on GitHub before calling again. The tool publishes only when the standing grant in `materialize.json` covers the repository, and it returns the draft's URL. It never passes `--approve`. With a `per_pr` policy nothing is published in this version, because Dalan cannot prove an approval of one job yet.

## If publishing fails

Each failure names its fix:

- `gh_missing`: install the GitHub CLI (https://cli.github.com), then sign the publisher login in as below.
- `gh_not_signed_in`: run `GH_CONFIG_DIR=<publisher-gh folder> gh auth login --insecure-storage --with-token < TOKEN_FILE`. Your own GitHub login is not used.
- `no_push_remote`: the clone has no single GitHub push URL for the job's repository. The message lists the remotes it found and gives the command, for example `git -C /path/to/clone remote set-url --push origin git@github.com:OWNER/REPO.git`. An ssh host alias such as `git@work-gh:OWNER/REPO.git` is accepted when `ssh -G work-gh` resolves to github.com.
- `forge_unsupported`: the remote is on another host. Dalan publishes to GitHub only; run `dalan apply REQUEST_ID --dir /path/to/clone` and push the change yourself.
- `git_identity_missing`: `publisher.json` holds no usable commit identity. The commit is authored as the publisher login, not as your clone's git user; fix `principal` or the optional `commit_email` in `publisher.json`.

A failed `git` or `gh` step also carries the last part of its own error text, with secrets removed.

## Apply locally or record a decision instead

```sh
dalan apply REQUEST_ID --dir /path/to/checkout
dalan decide REQUEST_ID accepted
```

Choose the command for what you want to do. `apply` changes the local checkout and records `applied` after the write is confirmed. `decide` records a review without changing files. Neither command publishes. If a local apply is interrupted before confirmation, check `dalan get REQUEST_ID --json` and rerun `apply` to reconcile the saved state.
