# v3-wide design review, 12-14

This records one independent read-only review of the whole v3 design after Amendments 1 to 9 (v3 rows H-37 and H-39).

- Reviewed file: `docs/design/target-architecture-v3.md`
- Reviewed sha: `dcdf5ad21ff957478e75fde4f65a403d8b14dba2` (Amendment 9 folded)
- Reviewer: a separate model session, not the author of any amendment; read-only, nothing run
- Verdict: **5 P1, 11 P2, 10 P3**. The P1 findings go to the amendment owner; this file records them and does not change v3.
- Line numbers are lines of the reviewed file; "b02 N" is the same line in `b02f9785`.

## Review text


Line numbers below are current-file lines. Where an amendment cites a line, its `b02f9785` number is given as "b02 N". Current = b02 + 78 up to W5.2, then +80, +82 and +84, because body pointer lines were added.

No file was edited and nothing was run. The only thing written was a temporary copy of the b02 file, made for line mapping and since deleted.

## P1

**P1-1. Amendment 6 makes fencing "stop proof", which contradicts body lines it does not cite**
- Amendment 6, line 67: "fencing the old epoch's credential counts as stop proof". Line 66 says lines 117 and 118 (current 195 and 196) "gain a pointer only", but the item changes their release rule.
- Line 232 (b02 154, not cited): "the only non-proof exit records an explicit, individually approved accounting exception … Unknown is never reclassified as a stop or safe replay."
- Line 378 (b02 300, not cited): "inactivity/lease expiry gives recovery at a new epoch and never proves provider stop."
- Line 197 (b02 119, not cited): "Exposed-fenced … retain the W1 charge."
- Line 132 (P4) keeps "authority expiry/revocation and observed process stop separately named". Line 166 (T17) says "Record stop request, revocation and observed compute stop separately."
- The no-effect test only looks at the grant. Line 200 counts "possibly continuing unmediated effects", which this test ignores, for example a hosted worker with its own forge connector.
- Why it matters: a builder will record "stopped" for a run whose physical state is unknown. Line 20 says each item changes only the lines it names, so lines 197, 232 and 378 still forbid exactly this.
- Smallest fix: say "fencing … is a qualified **release basis** for the charge, recorded as `epoch_fenced_no_outside_effect`, never as stop or non-start evidence". List lines 119, 154 and 300 as changed and add pointers. Add "no unmediated effect capability is declared for the worker" to the no-effect test.

**P1-2. Amendment 6 W1-10 lets `caller_waiting` reorder work against FIFO and the fairness bound**
- Line 67: "H is priority normal and L is priority background, and `caller_waiting` orders jobs only within H."
- Line 182: "use outstanding admission sequence then stable ID for FIFO within each authorized class … Explicit request priority needs current operator/owner rules and quotas, not labels."
- Amendment 1 falsifier, line 30: "Fail … if, within one D, a grant goes out of the order line 104 sets."
- In code, `caller_waiting` is a flag the requester sets. `bin/dot-acp-agent.mjs` always sends `caller_waiting: true`.
- Why it matters: newly arriving waiting jobs can keep jumping ahead of a target in H. That breaks the 4(b+1) bound in line 188 ("a successful contender's retry joins behind the target, so it cannot restore b") and directly trips Amendment 1's falsifier.
- The naming also flips line 182: "H,H,H,L … gives ordinary work every fourth compatible grant" becomes false once "normal" is H.
- Smallest fix: drop the `caller_waiting` ordering, or make it an owner-ruled class with its own ring position. Map L as the body describes it, or update line 182 and the line 188 bound with a pointer.

**P1-3. Amendments 8 and 4 allow drafts and a shared owner login against W3's custody and fencing rules**
- Amendment 8, line 83: "The sentence 'No drafts on an unfenced route' does not apply." Line 82 says line 476 (current 554) "gains a pointer only", yet the item changes its rule.
- Line 592 (b02 514, not cited): "provider-confirmed old credential revocation before hot takeover **or drafts**; unfenced route branch-only."
- Line 553 (b02 475) requires "a **dedicated** publisher credential under that service's single custody … Unestablished or conflicting custody shuts off effects … Independent Dalan installations cannot share this publisher principal/namespace."
- Amendment 4, line 52 replaces this with "the publisher runs … under the owner's own login". It defers the attestation that line 553 says establishes custody. `forge-verification.md` confirms that Dalan "pushes with the owner's own credentials" through `gh`.
- Amendment 8's falsifier, line 86 ("a second service or login publishes on it"), cannot be observed. A second bridge, or any other process under the same personal `gh` login, shows up as the same forge actor.
- Why it matters: line 592 still forbids what Amendment 8 qualifies. Whether custody is "established" is unclear, so builders will differ on whether any publication runs in v1.
- Smallest fix:
  - Cite line 514 (current 592) and line 475 (current 553) as changed.
  - State that in v1 custody is established by the route record plus a dedicated `gh` login or token used by no other process.
  - Make the falsifier observable, for example: "a ref or PR created in the reserved namespace without a matching Store dispatch claim".

**P1-4. Amendment 4's confirmation rule contradicts its own pointer and drops "real human"**
- Amendment 4, line 51: "Confirmation happens once, at pairing … Only a submit outside that scope needs a fresh confirmation, and it is never a per-job click: … approval is the authenticated actor's exact commit under that preview."
- Line 770, with Amendment 4's own pointer: "stock model calls require separate authenticated human confirm … *(Composer deferred by Amendment 4; the confirmation rule is mandatory.)*"
- Line 735 (b02 649): "**Fallback requires a real human** … in a separately paired authenticated requester/owner control surface … not a prompt supplied by the model."
- The falsifier, line 54, says only "authenticated actor". The model's own authenticated MCP session meets that, so a model could confirm its own out-of-scope job.
- Line 52 keeps "a pairing grants no repository, check, spend, publication or recipient access", yet the pairing confirmation covers the relationship's "standing scope".
- Why it matters: one builder requires a human confirmation for every stock-model submit; another admits in-scope submits automatically and lets the model confirm out-of-scope ones. This is an authority boundary.
- Smallest fix:
  - Reword line 770's pointer: "in v1 the confirmation is the pairing confirmation of Amendment 4".
  - Replace "never a per-job click" with "a per-submit commit by a human in the separately paired control surface of line 649".
  - Say that standing scope is approved by the plan-digest approvals of line 628, not by the pairing itself.

**P1-5. The v1 owner-plan check runs worker code with nothing keeping it away from the publisher credential**
- Amendment 3, line 43: "the owner's check plan, run on the owner's host, with a setup command". It defers "the isolated offline check (Phase B)".
- Line 545, which stands ("credential custody is not deferred"): "the verifier, prepare sandbox and workers never get it."
- Amendment 4, line 52 restates this as only "no worker receives that credential" (no verifier or prepare sandbox) and puts the credential under the owner's own login on the same host.
- `dalan-design.md` row "Action surface": checks "run as the owner's user with network access".
- Why it matters: worker-written candidate code, run by the setup command and the tests, can read the owner's `gh` credential and push. No mandatory-now rule or falsifier stops it.
- Smallest fix: add to Amendment 3's "Mandatory now": "an owner-plan run executes the candidate under an OS principal or sandbox that cannot read the publisher credential or the owner home (DD8); otherwise it refuses as not run". Add a falsifier: "Fail if a check-plan process can read the publisher credential."

## P2

- **"Native protocol job" is never defined.** Line 30 refers to it "as Amendment 6 defines them", and line 67 uses it without a definition. It appears only in `scripts/conformance/README.md` (its `protocol-v0` profile section), yet it decides which jobs need real stop proof. Fix: define it in Amendment 6 or cite that file.
- **Amendment 1 is inconsistent on two-principal approval.**
  - Line 27: "Where the pool operator is another principal, line 124 applies unchanged."
  - Line 29: "two-principal approval wait[s]."
  - Line 202 pointer: "Deferred … With one tenant the owner holds both roles."
  - The falsifier (line 30) does not catch an owner signing alone when a distinct operator exists.
  - Fix: say that the deferral covers only a one-owner bridge where the owner is the operator, and extend the falsifier to that case.
- **Amendment 2's "credential renewal" is undefined** (line 36: "no tuple is kept through a credential renewal"). If a routine access-token refresh counts as renewal, a poll-only worker's blocked jobs are orphaned until their deadline every time the token refreshes. Fix: renewal means a new grant generation or re-pairing; a refresh within the same grant generation keeps the tuple.
- **Amendment 3's falsifier fights the typed not-run outcomes.** Line 46 fails the amendment if "a repository for which the owner has approved a plan digest is reported 'not checked'". But lines 255, 614 and 648 require a typed not-run result for setup failure, a busy host or no available host. Fix: fail only when the reported reason denies that a plan exists.
- **It is unclear whether hosted worker routes can qualify in v1 (review item c).** Line 53 refuses "qualifying any route that needs origin proof". Line 746 says that without origin and client proof a route stays unqualified. Line 277 and the execution graph (line 361) expect the live wave across ChatGPT Dots and Muse, which reach the bridge over the owner's HTTPS origin. Fix: state whether the v3 route-record qualification (lines 263–275) needs W6.3 origin proof.
- **Amendment 5's consumer rule has two scopes.** Line 60: "no job is admitted without a named consumer". Line 59: only "a contract-v1 submit" from 0.9.81 is refused. Legacy submits are neither covered nor falsified.
- **Amendment 5's presence source is not "human presence".** Line 59 uses a `UserPromptSubmit` hook that runs `dalan wake present`. Automated prompt injection fires that hook, and the model can run the CLI under the same user. That conflicts with line 438 ("model activity … is not consent"), line 510 ("positive paired human presence") and line 452 (same-UID is unqualified). Fix: label this source unqualified, or bind it to a credential the model cannot reach.
- **Amendment 5's `wake on` gate is bridge-wide.** Line 59 says "live on the running bridge", but host receipt is a per-route property (lines 434–436). Fix: gate it per binding.
- **Amendment 7 defers the clock-fault refusal, which other rules still require.** Lines 75 and 77 defer it "until a second Store or host". But line 716 (b02 632), which Amendment 4 applies to the pairing window, says "rolled-back … clocks leave fresh approval/proof held or return `clock_unverified`". Line 210 freezes rights below the persisted high-water on one Store. Fix: defer only the 30-second cross-component observation bound.
- **Amendment 7 says slices 1–4 "stay offline fixtures in v1" (line 75), yet the same item requires "a test on live code" for `RollbackPastNewCommit`, `DoctorWritesStore` and `ServeSharedHomeTwice`.** All three are slice-3 mutants (`build-plan-w6.md`, slice 3). Restore is also mandatory now, and #976 is a v1 feature.
- **The execution graph (lines 354–361) is ambiguous (item c).** It groups only T-tests (T8 appears in two groups). It does not map the W1–W6 build-plan slices, Rv3-A–I (which line 411 requires for release), or the "refused until built" gates the amendments add. So "releases the unsettled slices in parallel" can be read in different ways. The four prerequisite receipts named on line 354 were not given to this review.

## P3

- **Eight pointers will not render.** They sit in a table cell beyond the header's column count, which GitHub drops: lines 159, 195, 196, 375, 423, 778, 790 and 791. Line 20 promises a pointer on every changed line.
- **Line 20's history is wrong.** "Later rulings … changed Amendments 2, 4 and 5." Amendment 1 is the one that references Amendment 6, and no change to Amendments 2 or 5 is visible.
- **Amendment 5 understates W2.3's range.** It says "W2.3 stands whole (lines 383 to 386)", but W2.3 runs from b02 381 to 398.
- **Some cross-references are stale or missing pointers.**
  - Line 176 says "W4 (R5 under review)" and line 718 says "W4 R4 is pending adoption", but W4 R5 is adopted at line 293.
  - Lines 703 ("owns partitioned capacity") and 709 ("owns W1 K, Cₜ") have no Amendment 1 pointer.
  - Line 328 (W4.4 P1-2, hard tenant reservation) has no Amendment 2 pointer.
- **Row IDs cannot be resolved on this pin.** W3-06, W3-32, journey (b), W3-14, W3-20, W3-30, W1-03, W1-10, W1-12, W1-19, H-29 and A-18 are not found anywhere in the repo.
- **Amendment 6 W1-19 conflicts with line 188.** It says "no separate sunset clock"; line 188 says "Legacy sunset is finite".
- **Amendment 7's "close by timestamp is lease expiry" is undefined** next to T10's "no … session identity from timestamps alone".
- **Amendment 9's cluster definition is narrower than the body.** It drops the "attempt session" and "time window" grouping of line 281. Its "Falsifier" item is the decision rule, not a falsifier of the amendment.
- **Amendment 3 should name the rows that stand.** It should say that the W5.4 and W5.5 rows restating intake stand (W5.4 P1-4 and P1-5; W5.5 P2-3 and P2-4); today that is only implied by "rows … that restate them".
- **Amendment 5's title can be misread as default-on.** "Automatic continuation is mandatory" sits beside line 438's "Default without consent is zero."

## Checked, consistent

- **(a) Citations:** every amendment line citation resolves to the named section at `b02f9785`. The exceptions are W2.3's range and the H-29 note, which the amendment itself acknowledges. Every cited changed line carries a pointer in the raw text.
- **Amendments 1 and 2:** their deferral end-events are self-enforcing (second-tenant enrollment is refused until C_t or N_i is recorded). They are consistent with the one-tenant lock at line 703 and with Amendment 4's falsifier.
- **Amendment 2 and #976 restore:** consistent with lines 311–312, 758–759, 772 and 792.
- **Amendment 3 intake:** items 1 and 2 match lines 640–641 and the intake clause at line 674. The T8 and T11 falsifiers match P7.
- **Amendment 5:** its citations of W2 lines (350, 352, 366, 374, 379) are accurate. The time-zone rule and the 5-minute presence time-to-live match line 438.
- **Amendment 9:** 3 arms × 4 lead positions = 12 blocks. The p-values 0.03125 and 0.109 are correct. Its conditions match line 283.
- **(c) Execution graph:** it covers T1–T17. Running the comparison after release is consistent with Amendment 9's rule on release notes. The harness rows (253–257) are consistent with the evidence slice (line 358) and with P3's single linked replacement (line 131).
- **(b) Acceptance checks:** every W4.4 and W4.5 finding has a named mutant. The W1.5 gates map to the W1 requirements for held work, scans, the pointer and debts.
- **(d) Owner columns:** owners in W1.2, W2.1 and W3.1 exist in v1 scope. Deferred owners carry pointers, except line 709's Cₜ (listed under P3).

## Outside v3 scope

- `docs/design/dalan-design.md` describes the shipped wake caps as "2 per chain, 6 per session and 12 per owner per day". Those are v3's *attention* caps. Line 438 sets *continuation* caps at 2 per chain, 4 per binding and 8 per owner per 24 hours. Line 20 says this document wins over code on safety, so the code should change.