# Publish a pull request

When a repository job finishes with a patch, Dalan can open it as a draft pull request. It commits the patch at the job's pinned commit, pushes a new branch `dalan/REQUEST_ID`, and opens a draft. It never merges, never replaces an existing branch, and never records your decision for you.

## What you need once

1. The GitHub CLI signed in on the bridge computer, as the same user the Dalan service runs as: `gh auth login`. Dalan publishes to github.com.
2. A local clone of the repository with a push remote for it.
3. Your publishing policy, in `materialize.json` in Dalan's config folder. `per_pr` asks you each time; `standing` publishes without asking.

   ```sh
   CONFIG="$(dalan paths --config-root)"
   (umask 077; printf '%s\n' '{"mode":"per_pr","grant":["repo:OWNER/REPO"]}' > "$CONFIG/materialize.json")
   ```

   The file must be yours and mode 0600. Use `org:OWNER` to cover every repository of an owner.
4. A publication grant on the worker's relationship. Find the worker's relationship ID, then grant the same repository:

   ```sh
   dalan relationships list
   dalan relationships publish RELATIONSHIP_ID --grant repo:OWNER/REPO
   ```

Both the policy file and the grant must cover the repository. To stop publishing, run `dalan relationships publish RELATIONSHIP_ID --revoke`.

## Publish one job

Preview first. The preview shows the repository, base commit, files and decision, and changes nothing:

```sh
dalan materialize REQUEST_ID --dir ~/code/REPO --dry-run
```

Then publish. With a `per_pr` policy, `--approve` is your approval for this one job:

```sh
dalan materialize REQUEST_ID --dir ~/code/REPO --approve
```

It prints the branch and the draft pull request URL.

## If it refuses

| Reason | What it means | Fix |
|---|---|---|
| `no_standing_grant` | `materialize.json` is missing or does not list the repository. | Step 3. |
| `no_work_grant` | The worker's relationship has no publication grant for the repository. | Step 4. |
| `relationship_ended` | The worker's relationship was ended. | Connect the worker again. |
| `materialize_grant_unsafe` | The policy file is not yours, not mode 0600, or is a link. | `chmod 600` the file. |

To apply the patch to your own checkout instead, run `dalan apply REQUEST_ID --dir PATH`.

More detail: [usage](../usage.md) and [relationships](../relationships.md).
