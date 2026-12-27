# From patch to pull request

A person lets Dalan open a draft pull request for each finished job in a repository, and look after it. They want one draft per job, a repair when its check fails, and a list that says what each draft waits for. Dalan never merges, and never pushes a repair by itself.

## Sub-features

- `steward tick --dry-run`: names what would be published and changes nothing.
- `steward tick`: opens one draft with only the job's patch, on the job's own commit. Its text is Dalan's own and holds nothing from the job or the report. The person's clone stays as it was. A second pass opens no second draft.
- `steward status`: a line for each draft, for example that its checks run, pass, or fail on the base branch too.
- A check that fails because of the patch: one repair job with the lines of the log. The finished repair is named and waits for the person.
- A repair that the bridge refuses: the line says that it wasn't sent, and why.
- A merge counts as a use of the job. Merged and closed drafts leave the list.

## How to get to it (user POV)

`steward.json`, `materialize.json` and the publisher's sign-in in Dalan's settings folder, `dalan relationships publish`, a job with `"publication": "draft"`, `dalan steward tick` (a timer does it), `dalan steward status`.

## Driving it with the harness

```sh
python3 .agents/skills/verify-dalan/scripts/verify.py from-patch-to-pull-request --evidence-dir artifacts/verify-dalan
```

`scripts/github.py` stands in for GitHub: a `gh` that answers from a file, and a `git` that sends github.com to a repository of this run. The branches, commits and pushes are real. `jq` must be installed.

## Gotchas and limits

- When Dalan starts to ask GitHub something new, the stand-in refuses and writes the question to `github.json.problems` in the run's folder. Teach it the answer that GitHub gives.
- Not covered: rules of protected branches, the owner's check on this computer before a draft (the journey trusts the worker instead), a draft that a hosted worker opens itself, and `dalan materialize` and `dalan apply --push` by hand.
