# W3-PUBLISH-ANY-REPO independent review

By job dalan-design-w3-review-muse-1213. Review of the matching draft.

Independent design review: W3 publish-any-repo (docs/design/drafts/w3-publish-any-repo-dot.md)
Pin bc3e2babdd25770a8c08ada3dcdceccbb4a5a257 (tnunamak/dalan), read-only. Also read
docs/design/target-architecture-v3.md (P1/P3/P7), docs/design/delegated-builds-amendment.md
(E5/E6/E8 + review record), sibling drafts w1/w2/w4/w5/w6 headings/seams, and spot-checked
cited code: src/patch-apply.mjs:116-190,195-320; src/projects.mjs:99-108;
src/publish-plan.mjs:14,105-135. Citations checked agree: standingOnly blocked refusal
(report_not_completed before artifact inspection), show-toplevel requirement (bare fails),
exactly-one matching GitHub push URL, default-branch target via gh repo view, reuse by
parent/tree match, uncertain draft fallback without durable fence, planner github.com-only
40-hex, job input repo+SHA with no branch. No tests run (design review; draft's own 19/19
planner evidence is planner-only, as it states).

What is sound: separate outcome/verification/publication/use receipts; job-recorded target
branch never inferred from SHA/HEAD/default; no silent rebase/retarget; blocked-but-sealed
publishable only after independent E5 verification + explicit owner rule, outcome unchanged;
durable intent+fence before dispatch; create-only branch; unknown stays unknown, no blind
retry; unsupported adapter returns patch with typed shortfall before any write. This is
consistent with v3 P1/P3/P7 and E5/E6/E8 in intent.

P1 findings

P1-1. The headline route cannot qualify under its own rules (W3:9,34-35 vs E6 review record).
E6 removed draft PRs because no forge demonstrated lifetime head immutability or synchronous
invalidation. W3 reintroduces drafts but requires "exactly one attributable creation or
definitive resolution", fixed head over the draft's verified life, and an exact base-freshness
guarantee, else branch-only/patch-only. GitHub (the only named first adapter) offers no
idempotency key for PR create, no head-ref lock the writer controls (rulesets restrict pushes
but owner/admin bypass and protection can be removed), and a PR base is a moving branch, not
a SHA. So on GitHub the design as written either never publishes a verified draft (the
common case the owner wants) or quietly waives its own bar. It never says which. Base drift
is also conflated with unverified: a candidate verified against base SHA X whose target
branch later advances is normal PR operation; merge-time checks, not publication, are the
freshness gate. Corrected design: split "verified candidate" (tree vs pinned base, immutable
fact) from "draft currently points at it" (observation, rechecked on read, invalidated
visibly if head/base identity changes). Qualify GitHub explicitly: branch = create-only push
(--force-with-lease=<ref>:, already in patch-apply) into the reserved namespace; draft =
create, and on lost ack reconcile by the forge's own uniqueness (one open PR per head+base)
plus exact head OID/base/draft readback — attributable because only the writer creates that
reserved head. State plainly that head movement after creation downgrades the receipt to
observed/drifted, never that it was never verified. If that is unacceptable, say GitHub is
branch-only and drafts wait for a locking forge; do not promise "any supported forge" drafts.

P1-2. Forks / head-repo != base-repo are unmodelled (W3:19,26,33-35). The binding holds one
repository ID and one selected remote. The ordinary any-repo case — contributor fork, push
head to fork, draft PR against upstream base branch — needs two repo identities, two remotes/
endpoints, cross-repo head naming (owner:branch), and grants on both. Existing-PR receipt
mention does not cover new jobs from a fork checkout. Either model head and base repositories
separately throughout (binding, writer key, adapter minimum, tests) or explicitly scope W3
to same-repository publication and name fork publication as a later workstream. As written
"any repository" is not delivered.

P1-3. "One serialized writer per repository" has no fencing across machines/instances
(W3:32). Keeper state is durable but its location/sharing is unspecified. An owner with two
hosts (or CLI + service + a second Dalan) can run two writers that each believe they are
serialized: branch create-only saves the branch, but draft creates, lineage reservations and
grant-revocation serialization diverge, and revocation on one host does not stop dispatch on
the other. Crash/host loss of the keeper also has no takeover rule. Corrected design: writer
authority is a lease with a monotonic fencing epoch stored in the same durable store as
intent; every dispatch carries the epoch and a writer that cannot prove current epoch does
not dispatch; takeover after expiry increments epoch and first reconciles all
dispatch-uncertain intents. If the store is single-host by design, state that as a deployment
invariant and refuse a second writer loudly rather than assuming it.

P1-4. Owner checkout config is trusted where it is attacker-/repo-controlled (W3:26-27).
Identity is resolved "including repo/worktree-level settings" and the selected remote's
effective URLs are read from the checkout, with a "sanitized publisher invocation" left
undefined. Repo-local git config can set user.name/email (impersonation), credential.helper,
core.sshCommand, protocol.ext.allow, url.insteadOf rewrites, core.fsmonitor/hooksPath —
several execute code during fetch/push. A shared or freshly cloned checkout is not owner
authority. Corrected design: enumerate an allowlist of config keys read from the checkout
(remote URL only, still identity-verified against the binding); author/committer/signing/
credential helper come only from owner-global/trusted publisher config; invoke git with
config isolation that neutralizes credential.helper, sshCommand, insteadOf, fsmonitor and
hooks (not just hooksPath=/dev/null as today), and test with a hostile-config fixture.

P2 findings

P2-1. Unknown can deadlock a lineage forever (W3:32-34). A new candidate cannot open beside
an unresolved draft, and absence/404 never releases the fence — correct for safety, but no
owner resolution/abandonment path is defined for a permanently unknown stage (only for legacy
drafts). Add an explicit owner resolution receipt (accept-observed / abandon-with-tombstone,
recording the residual duplicate risk the owner accepts) or lineages brick on first lost ack
to a provider that cannot prove nonapplication.

P2-2. Admission binding has no producer for non-checkout requesters (W3:19,22). A poll-only
worker is fine (publication is owner-side), but a requester harness that knows only repo+SHA,
or admission while the forge is unreachable, produces a job with no branch binding that can
never publish — with no stated admission-time refusal or later owner binding flow except the
legacy backfill path. Specify: binding resolution is an admission obligation with typed
failure (job admitted patch-only, visibly, per W4 admission truth), and an owner can attach
a binding before finish through the same distinct-authority route as legacy. Cross-check W6
onboarding: who selects the branch for a first-time user with a detached HEAD is unspecified.

P2-3. Disclosure/visibility is not rechecked at effect time (W3:21,28). Grants and candidate
are rechecked, but repository visibility/transfer and draft body content are not: a repo made
public, transferred, or a patch/summary containing secrets would publish under stale
disclosure assumptions. Add visibility + namespace to the per-effect recheck and a defined
draft-body construction (what worker text, if any, is included) — current code embeds the
worker summary (patch-apply.mjs description building).

P2-4. Candidate edge cases missing (W3:27-28): empty/no-op patch (tree == base tree; forge
rejects empty draft), submodule/LFS pointer changes, symlink/mode-only changes, and
.gitattributes clean/smudge/filter drivers during patch application producing a tree
different from the E5-verified tree (or executing config-named filters). Require tree
equality check after materialization (implied but not stated as a gate) and typed refusal
for no-op candidates; disable filter drivers in the disposable checkout.

P2-5. Simpler invariant available; machinery is ahead of providers (W3:32-35). Deterministic
branch name = hash(immutable intent) + create-only push already gives branch idempotency
without stage keys/tombstone lineage for the branch stage; the ledger is needed only for
draft-stage uncertainty and grant serialization. Adapter capability attestation for
hypothetical forges, sha256 object formats (all current code is 40-hex: publish-plan.mjs:105,
patch-apply base regex) and multi-transport disambiguation add surface no test can qualify.
Cut to: one ledger, branch-by-construction, draft reconciliation per P1-1, GitHub adapter
first, other forges patch-only until a real second adapter forces generalization.

P3 findings

P3-1. Tests (W3:42-45) omit: writer split-brain/two-instance, hostile git config, fork
head/base, visibility change, no-op candidate, ref case-collision and dalan/ prefix path
conflicts (file vs directory ref), provider 403-vs-404 ambiguity on private repos and
secondary rate limits during reconciliation reads, sha256 repo if claimed. Slice 4's fake
cannot prove GitHub lease/PR-uniqueness semantics; the required "separate route acceptance
receipts" should name the exact live observations needed (create-only rejection, duplicate
PR rejection, lost-ack reconciliation) so qualification is checkable without a full live run
of the product.
P3-2. Evidence is at f80a9f52 while the pin is bc3e2ba; citations spot-checked agree here,
but the draft should be re-pinned before adoption (same note as w1/w4 reviews).
P3-3. "Bounded conflict/unknown states" (slice 4) never states the bound or who is notified;
tie to E8 obligation/indeterminate terminal so a requester polling (W2) sees a terminal
answer rather than indefinite pending.

Missing cases summary: fork publication; two-writer split-brain and keeper takeover;
hostile checkout config; GitHub draft qualification under real forge semantics; unknown-stage
owner resolution; binding production for SHA-only requesters/offline admission; visibility
change; no-op/filter/submodule candidates.

Corrected design in one paragraph: keep W3.1/W3.2 with head/base repo split, config
allowlist, admission-time binding obligation (patch-only if unresolvable); one fenced writer
(epoch lease in the intent store); branch name derived from intent hash, create-only push,
exact-commit readback in reserved namespace = branch receipt; draft created once, lost ack
reconciled via forge head+base uniqueness + exact readback, head/base drift downgrades the
observation receipt without rewriting verification history; per-effect recheck adds
visibility; owner resolution receipt for stuck unknown; GitHub qualified first with named
live observations, everything else patch-only with typed shortfall.

Verdict: REVISE

