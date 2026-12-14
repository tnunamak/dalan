# Recorded comparisons

v3 ("Comparison before claims of progress") allows a claim that capacity or usefulness improved only after a frozen,
preregistered comparison. A release note that makes such a claim must cite its record here, by file name, in the same
list item or paragraph, for example `docs/comparisons/2026-12-pacing.json`. `scripts/check-release-capacity-claims.mjs`
refuses the note otherwise, and the release script runs it.

A record is one JSON file directly in this directory with:

- `task_ids`: the frozen task IDs, as a non-empty list of strings.
- `arms`: two or more distinct arm names, such as the candidate, the current workflow and the simple bounded local arm.
- `acceptance_oracle`: the independent acceptance check, fixed before assigning arms.
- `outcome`: the result, with exact counts and every missing row reported.

Starts, occupancy and utilization are diagnostics. A note may report them only labelled as diagnostics, and a record
does not turn them into a claim of progress.
