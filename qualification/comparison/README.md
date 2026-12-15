# Comparison of Dalan against current practice

Status: the thresholds here are **proposed** in the v3 design ("Comparison before claims of progress") until the owner adopts them.

Purpose: say whether Dalan helps more than the current way of working, with the task list, acceptance checks and counting rules fixed before any result exists.

## 1. Nominate

Collect requester-nominated tasks. Together they must cover all five workload shapes: `background`, `urgent_dependency`, `continuing_clarification`, `intermittent_worker`, `restarted_requester`. Each task becomes one block with its full intent, repo and immutable `base_sha`, starting context, an acceptance oracle that does not depend on the arm, a `use_by` boundary, requester, funding authority, effect isolation, selection reason and exclusions. Name the 26-build and review-backlog cohorts under `cohorts`.

## 2. Freeze

Write the manifest (`manifest.schema.json`). Fix `sample_size`, `cluster_rule` (`requester`, `incident_window` or `requester_and_incident_window`), `attrition_rule` and `max_attrition_blocks` before enrollment. Set each block's `arm_order` so that each arm goes first equally often (counts differ by at most 1).

    node scripts/comparison-freeze.mjs manifest.json            # prints the canonical SHA-256
    node scripts/comparison-freeze.mjs --check manifest.json --digest SHA

Record the digest where the owner can see it. A manifest that changed after freezing fails `--check`.

## 3. Run

Run each block with the three arms (`candidate`, `current`, `simple_local`) in its `arm_order`. For each block and arm record one row. Use `null` when use or acceptance is unknown; unknown is never counted as failure.

## 4. Analyze

    node scripts/comparison-analyze.mjs manifest.json outcomes.json [--digest SHA]

`outcomes.json`:

    {"outcomes": [{"block_id", "arm", "used_before_boundary": true|false|null, "accepted": true|false|null,
                   "urgent_wait_ms", "active_coordination_ms", "human_effort_minutes", "resource_bounds", "quality_notes"}],
     "safety": {"wrong_owner_or_stale_effects", "extra_authoritative_commitments", "prohibited_account_launches",
                "fabricated_verification", "unearned_qualification"},
     "diagnostics": {"starts": 0, "occupancy": 0, "utilization": 0}}

A block succeeds for an arm when `used_before_boundary && accepted`. The report gives per-arm matched successes, favorable and unfavorable discordant blocks and the exact one-sided sign-test p-value against `current` and against `simple_local`, missing and unknown rows by block, a cluster summary, safety counts, urgent waiting and median active coordination per arm. Diagnostics are printed and never change the verdict.

The verdict is `progress_supported` only when all of these hold; otherwise `claim_open` with each failed condition named:

- at least 5 favorable discordant blocks against `current`, and p below 0.05 (one-sided);
- candidate matched successes not below `simple_local`;
- every safety count is 0;
- urgent waiting and median active coordination do not rise against `current` (unmeasured counts as failed);
- not more than half of the favorable blocks sit in one cluster (`correlated_cluster`);
- blocks lacking a known result in any arm do not exceed `max_attrition_blocks` (`attrition_exceeded`).

A cohort that cannot separate arms or correlated failures leaves the claim open.

## Release notes

A release note that claims capacity or usefulness improved (`scripts/lib/release-capacity-claims.mjs`, run by `scripts/check-release-route-claims.mjs` in `scripts/publish-dalan.sh`) is refused unless its own list item or paragraph cites a result file under `qualification/comparison/`, for example `qualification/comparison/result.json`, the file `comparison-analyze.mjs --out` writes. The result must have `verdict` `progress_supported` and a `manifest_digest` equal to the canonical digest of `qualification/comparison/manifest.json`. Any other verdict, a missing manifest, a stale digest, or a citation that is missing, not JSON, or outside the directory is refused, and the message says why. Starts, occupancy and utilization are diagnostics and never support a claim.
