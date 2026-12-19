# Dalan design: one page

Status: audit of main `1b038e10` on 2026-12-14. This page is the entry point to Dalan's design. It states, for each design decision, what Dalan decides, whether that decision runs today, and what is still missing. The detailed contracts stay in [target-architecture-v3.md](target-architecture-v3.md) and its companions; this page does not replace them. Where this page records a new decision, the decision has its own section below with the reason and the prior art behind it.

## What Dalan is for

A person or an agent in any MCP client (Claude Code, Codex, Cursor, Gemini CLI, T3 Code, or any stdio MCP client) hands a whole task to a hosted worker (a ChatGPT-based agent, Muse, Claude, or another agent that can call MCP tools). The worker does the task on its own computer and returns a result: a report, or a sealed patch for a repository. Dalan keeps the job durable while that happens, carries questions and answers both ways, checks what it can, turns an accepted patch into a pull request, and lets the asker recover the result even after their session ends.

## How to read the status column

- **Live**: runs on a default install today.
- **Built, not wired**: code and tests exist on main, but no command, server route or worker path calls it.
- **Designed**: the decision is written in v3 but has no code.
- **Missing**: neither design nor code covers it.

## The twenty decisions

The dimensions come from a published taxonomy of remote-agent delegation (lifecycle: specify, admit, execute, seal and evaluate, integrate, accept). Each row owns one decision.

| Dimension | What Dalan decides | Status | What is still missing |
|---|---|---|---|
| Task contract | A request becomes a work order with a typed verdict: admissible, clarify, reject or defer (`src/work-order.mjs#compileWorkOrder`). | Live | The verdict, the policy version and any change the bridge made to the scope are not stored with the job. In one 7-day window the bridge rewrote scope on 20% of jobs. |
| Context | A job carries one pinned repository, an optional input patch and selected text. A follow-up job links to the job it follows. | Live | The follow-up does not receive the earlier result. The second job starts blind. |
| Admission, placement and time | The requester names the worker. The bridge never moves the job to another worker. | Live | No pickup deadline and no automatic re-placement among workers the requester allowed. In one 7-day window 4.9% of jobs were never claimed, and 94 jobs were moved by hand. |
| Action surface | Workers act through bridge tools (read, apply patch, run an owner-approved check, call an owner-registered tool). Owner-lent commands run on the owner's computer only when the owner configures them. | Live | Lent commands have no isolation option: they run as the owner's user with network access. |
| Durability and lineage | Every state change is a fenced transaction. A lost reply on submit or claim is recovered with the original operation's identity (tested and model-checked). | Live | Nothing important. Lineage content is the Context gap. |
| Job graphs | Deliberately not in the protocol. A job can follow one finished job. | Live | Nothing, until measured demand shows a gain. |
| Verification | Only the bridge can issue "verified". A worker can only attest. | Live, never fires | Every delegated result in a 7-day window was "not run". Most had no owner check plan. The forge-check and check-plan routes of DD9 are in release 0.9.78; W5 slices 2 to 5 are not built by decision (DD9). |
| Integration | The worker never pushes. The owner's computer applies the sealed patch or opens a draft pull request. | Live (W3 wired) | A moved base publishes the original verified commit with a "base advanced since verification" receipt, never a rebase (v3:479). Publication needs the job's passed owner host check (v3:455). A draft opens only on a fenced route: one owner service and one gh login (v3:476 as amended). |
| Acceptance | The owner records a decision: accepted, applied, not useful, or stale. A read-only result its named consumer received is accepted by rule (actor kind policy, bound to the result digest) unless a decision already exists. A patch result is never decided by receipt. | Partly live | Two thirds of finished work never got a decision before consumers were named; the receipt rule closes that for read-only work only. Steward decisions are stamped policy. Whether acceptance counts change only because agents accept their own work is not yet measured. |
| Authority | Separate, revocable grants: owner capability, claim lease, connection, tool grants, destination approvals. Every effect checks current authority. | Live | Tool grants never expire. |
| Approval gates | Applying a patch binds to its digest and base. Merging is gated by the forge's own rules on the exact head. | Live | No approval binds to the head that a draft pull request publishes. The destination gate is off on every worker. |
| Data flow | Worker profiles can declare provider, operator, data categories, retention and training use. | Live, unused | No worker declares them. There is no region field. Job text is kept forever, and no command removes it. |
| Cost per accepted result | Not decided. | Missing | No cost or effort is recorded, so cost per accepted result cannot be computed. |
| Attention | v3 sets notice caps per chain, binding and owner. | Designed | The caps are in the W2 ledger (`W2_LIMITS.attention`). Review minutes and interrupts are not measured. |
| Steering | Questions and answers are fenced to the current attempt and acknowledged. A correction makes a new revision. | Live | A running worker gets no acknowledged correction, and cancel does not stop its compute. |
| Delivery and wake | Workers: webhook push where the worker supports it, otherwise polling. Requesters: inbox recovery for all; native wake for Claude Code (MCP Tasks) and T3; opt-in resume of an exited Claude Code session (`dalan wake on`). Every job also names a consumer, separate from the route; delivery says where a result went, a consumption receipt says the consumer took it in. `--deliver none` alone no longer implies anyone will read it. | Partly live | In a 7-day window, 8,055 of 8,056 jobs had no result delivery. Wake on result is on for owners who opt in with `dalan wake on` (off by default; v3 Amendment 5 item 4): it resumes an exited Claude Code session once per result, within 2 per chain, and 4 per session and 8 per owner per day. Wakes reserve through the W2 ledger and start through the paired installation. Other harnesses are not built. |
| Vendor reliability | Failure types: expired, owner cancelled, lease expired, worker blocked, usage break, adapter error, check failed and more (`src/failure-type.mjs#failureTypes`). | Live, partly | Most types are guessed from the worker's prose. Break detection works only for a worker named `dot`. There is no type for a usage cap or a provider refusal. |
| Hosting boundary | One Node service on the owner's computer, a public HTTPS route for hosted workers, built-in OAuth, SQLite. | Live | Gozar is loaded even when the owner brings their own proxy. Owner names (`dot`) remain in the core. GitHub is the only forge. |
| Executor readiness and workspace reclaim (v3 Amendment 14) | Check a current readiness generation and time fit before granting. Reclaim only a stopped exact local generation after custody and use close. | Designed | W1 and W4 authority rules are unchanged; no live deletion or route expansion. |
| Portability | Jobs live in the bridge, not in the client, so switching the requesting client keeps them. Adapters exist for MCP, MCP Tasks, A2A and ACP. | Live | A queued job cannot move to another worker. |
| Onboarding | Install, connect a worker, approve its sign-in, submit. | Live | Twelve mandatory steps on four surfaces. Workspace jobs cannot be enabled after install. The README tells the user to nudge the worker by hand. |

## The three layers

v3 defines three layers. **Core** holds queue state, admission, claims, durable results and identity. **Configuration** reads owner settings, worker and client profiles, and tool definitions. **Orchestration** schedules, notifies, chains and lands. Core never imports configuration or orchestration modules, and `scripts/design-docs-test.mjs` guards the named core entry points.

Two gaps remain:
- Owner configuration (Gozar, `dot` names, `DOT_*` settings) still sits inside core modules.
- Most orchestration that the owner's own deployment uses (turning finished patches into pull requests, fixing failed checks, recording decisions, feeding work) runs as private scripts, not as product features.

## Decisions recorded on 2026-12-14

Each decision names the gap it closes, the reason, the prior art, and how we would know it is wrong.

### DD1. Do not wire the W1 allocator

W1 replaces the claim path with tenant-partitioned seats, a fairness pointer and audited debt retirement. Its modules and tests are on main but are not called.

**Decision:** keep the current batch claim path, `src/store.mjs#claimBatch`. Do not wire W1.

**Reason:** a Dalan bridge has one owner. Tenant partitions and fairness between tenants protect against a contention that does not exist for that owner. The measured pickup problems (jobs never claimed, slow polling workers) come from missing pickup deadlines and wake paths, which W1 does not change. W1 adds a second allocator to a code path that every job crosses.

**Would be wrong if:** a bridge serves more than one owner, or one requester's jobs measurably starve another's.

### DD2. A draft pull request may carry an unverified result, and says so

The v3 delegated-builds rule says publication needs bridge verification. The code opens a draft pull request when the worker reports "completed". Copilot's coding agent and Codex cloud both publish agent work as a draft pull request before any check, and then rely on the repository's own CI and a human merge.

**Decision:** keep the code's behavior for **draft** pull requests. The body must say plainly that the checks were reported by the worker and not verified by Dalan. Merge still requires the forge's checks on the exact head.

**Would be wrong if:** a draft pull request from an unverified result is merged without the forge checks passing on its head.

### DD3. Verification for any repository defaults to the forge's own checks

All delegated results in the measured window were "not run", most because the owner had recorded no check plan. Hosted coding agents treat the repository's CI on the agent's pull request as the check.

**Decision:** when no owner check plan exists, the verification for a published change is the forge's required checks on that exact head. Dalan records the check result, issued by the forge. An owner check plan, when present, still runs first on the owner's computer.

**Would be wrong if:** a result marked verified by forge checks fails the same checks on the same head.

### DD4. Every job has a pickup deadline, then re-placement among allowed workers

**Decision:** a queued job that no worker claims before its pickup deadline goes back for placement. The bridge offers it only to other workers that the requester made eligible. Cost and speed never make a worker eligible. If no eligible worker remains, the job ends as "not picked up" with a clear reason, and the requester gets that result like any other.

**Reason:** every surveyed queue bounds pickup. GitHub Actions re-queues a job after 60 seconds without pickup and fails it after 24 hours. Temporal has a schedule-to-start timeout.

**Would be wrong if:** a re-placed job runs on a worker the requester did not allow, or one job is claimed twice.

### DD5. A decision records who made it and what it judged

**Decision:** each decision stores an actor kind (person, agent or policy) and the digest of the result it judged. A decision on a result that has since changed is refused.

Acceptance by kind of work:
- build: applied or landed;
- review: findings acted on, or rejected with a reason;
- read-only answer: read by the asker and kept.

**Reason:** published scorecards for automated contributors count offered, shown, accepted, merged and reverted results separately, by producer. That is only possible when a decision names its actor and its object.

**Would be wrong if:** acceptance counts change only because agents accept their own work.

### DD6. Tool grants can expire

**Decision:** a tool grant can carry an expiry time. `dalan tool grant` accepts a duration. Listings show each grant's age and expiry. Existing grants keep no expiry.

**Reason:** GitHub fine-grained tokens and app installations carry expiry and per-item revocation. A grant with no end becomes authority that nobody remembers giving.

**Would be wrong if:** a worker can call a tool after that grant's expiry.

### DD7. Data a job sends out is disclosed and can be removed

**Decision:**
- `dalan connect` shows the worker profile's declared provider, operator, retention, training use and region, or says that each one is undeclared.
- The owner can set a retention period. After it, job text and artifacts are removed, and digests and receipts are kept.

**Reason:** published destination contracts treat provider, retention, training use and residency as separate facts, and each one needs its own declaration and its own inventory of copies.

**Would be wrong if:** job text remains readable through any Dalan command after its retention period.

### DD8. Lent commands can run isolated

**Decision:** an owner-lent command environment can set isolation. Isolation hides the owner's home directory and, when chosen, cuts network access. New owner setups suggest isolation. Existing environments do not change.

**Reason:** sandboxes for coding agents enforce file and network limits outside the agent (Vercel, Docker, Codex). The current no-isolation choice was deliberate for the owner's own trusted workers, and that choice stays available.

**Would be wrong if:** an isolated lent command can read a file under the owner's home directory.

### DD9. Checks for any repository come from the forge and the owner's check plan; W5's own check machinery is not built

**Governed by:** target-architecture-v3.md Amendment 3 (2026-12-14, PR #983). It supersedes this proposal where they differ.

W5 designs a second way to check a change: a durable finish intake, a supervised offline check, a dependency broker that fetches only admitted package objects, and an adapter that must be qualified for each language and package manager. The supervised offline check, the dependency broker and the qualified adapters have no code. The finish intake reuses the existing finish path.

**Decision:** do not build W5 slices 2 to 5. In v1 a change is checked in two ways, both live in release 0.9.78:
- the repository's own CI on the exact head of the pull request (DD3; shown by `dalan get` since #974). A pull request exists only where the owner, or the owner's tooling, opened it. This decision enables no draft or branch effect. A result with no pull request has no forge check and says "not checked".
- the owner's check plan, run on the owner's computer and set up with `dalan checks enable` (#946). The owner approves the plan digest, including the setup command. Repository content and detection can propose a plan. They never approve it. The setup command installs dependencies for Python, Rust and other non-JS repositories (#947). Those dependencies are not pinned and not offline, and the result says so.

Neither way is an offline check, and a result never says it is.

W5.1 and items 1 and 2 of W5.3 stay mandatory now: staged intake and one intake transaction, so a finish is accepted once even while another job's check is busy. Only the item 3 supervisor and the linked-verification intent wait. They end when each is built and passes its W5.4 rows. The measurement of a finish that was lost or recorded twice while a check was running stays as the falsifier. It is not a gate before a build.

**Reason:** hosted coding agents (Copilot's coding agent, Codex cloud) check agent work with the repository's own CI and nothing else. A broker and a qualified adapter per package manager re-implement trust decisions that the package manager and the repository's lockfile already make, and they must be redone for each language. One owner who already trusts the repository's CI and setup command gains little from them.

**Trigger to build the deferred parts:** an owner whose repository can be checked by neither route is told "not checked". That request is the trigger. It is not a failure.

**Would be wrong if:** a repository that an owner plan could check is reported "not checked" with no plan offered, a result for a repository that neither route can check reads as checked, a finish is lost or duplicated while a host check runs, or a result reads as offline or pinned when its check ran an owner setup command.

### DD10. Do not wire W6's tenant enrollment, origin proof or human composer

**Governed by:** target-architecture-v3.md Amendment 4 (2026-12-14, PR #983). It supersedes this proposal where they differ.

W6 is built as modules with tests (`src/w6-*.mjs`) but no command or route calls them. They provide: enrollment that keeps several owners (tenants) apart on one host, an external proof that a public address belongs to the owner, a journal for moving a bridge to a new release or restoring it, a composer that proves a job came from a human's own typing, and a direct-intent contract for that composer.

**Decision:** do not wire them. The onboarding outcome they were for is delivered by smaller changes in release 0.9.78:
- a shorter first run, repository tools added later, and no route service when the owner brings their own address (#973);
- adding and removing workers after install (#943);
- a return to an earlier release with jobs intact, and backups (#976). The return is forward repair. Backups open as read-only archives. There is no managed writable restore until W6 enrollment is built. The cutover journal stays unwired and is not a way to restore;
- first MCP calls that work in any client (#962).

**Mandatory now:** every route is confirmation-required. The owner confirms once, at pairing, for the relationship's standing scope. A submit outside that scope needs a fresh confirmation. It is never a per-job click: the model prepares a W4 preview only, and approval is the authenticated actor's exact commit under that preview. Also mandatory now:
- one owner per bridge (the one-owner lock);
- the W6.1 roles;
- plan-digest approvals;
- a pairing grants no repository, check, spend, publication or recipient access;
- an owner-managed HTTPS origin is recorded as owner-asserted and shown as "origin unverified";
- a credential or result goes only to a recipient the owner selected exactly (role, binding generation, origin, expiry and policy).

**Reason:** the same as DD1. A bridge has one owner, so separating tenants protects against a contention that does not exist. The composer and the first-job proof (W7) depend on the W1 allocator and the W4 commitment, which are not wired (DD1), and on per-harness qualification that has no route today. The modules stay in the tree with their tests, so the decision can be reversed without new design. Each deferred part ends when it is built and passes its named gate rows. Until then, enrolling a second tenant, qualifying a route that needs origin proof, and enabling the composer, the direct-act contract or the attestor are refused.

**Would be wrong if:** one bridge serves more than one owner, a job is admitted from a relationship the owner did not pair through the owner-opened pairing window, a job outside the standing scope is admitted without an authenticated actor's fresh confirmation (a present failure, not evidence to reverse DD10), or a credential or result goes to an origin the owner did not select exactly.

### DD11. Every job names who takes its result, and taking it is recorded

**Decision:** a job is admitted with a named consumer (an agent session, a T3 thread, the steward, or the owner's digest by explicit choice), stored apart from its delivery route. A submit that names none is refused on the current contract version. An older-version submit that names none is admitted as `unnamed-legacy` until the cutover release in `W1_LEGACY_ADMISSION_CUTOVER_RELEASE` (0.9.84, v3 lines 59 and 62; moved from 0.9.82 so the 0.9.82 hotfix does not flip it, then from 0.9.83 because the test fixtures name no consumer) and refused from it (Lead ruling D2 with audit ruling (g), 12-14). The error carries the fix, which says to update the plugin. Rows admitted earlier keep reading as `unnamed-legacy`. When the consumer reads the result (get, wait, inbox mark-read, recovery, a steward pass) one receipt is recorded per job and consumer, with the time, the result digest and the path. A different caller, a listing, a notice, a wake or a peek records nothing, and a session name picked up from the environment is never a receipt by itself. A read-only result that its consumer received is accepted by policy under DD5; a patch is not. Receiving a result also settles that job's waiting notice. Status lists finished results with no receipt, by consumer kind, with the oldest age.

**Why a new receipt record:** none of the existing records can hold it. The consumed event is one per job with no consumer or digest; the result acknowledgment table is T3 delivery evidence; waiter delivery rows are delivery. Receipt evidence stays distinct from delivery evidence.

**Reason:** in a 7-day window 8,055 of 8,056 jobs had no result delivery, and two thirds of finished work was never decided, because nothing said who was meant to read it. Message systems separate delivery from consumption: AMQP consumer acknowledgment is not a broker's publish confirm, and Kafka consumer groups record consumed offsets per group and partition, apart from the log itself. Naming the consumer at admission is what lets an unread result be counted against someone.

**Would be wrong if:** a result is marked received by something other than its consumer, or agents choose `owner-digest` only to silence the refusal and nobody reads the digest (the status count by kind would show it).

## Who closes each gap

| Gap | Owner |
|---|---|
| Wire W2 (result return and wake) and W3 (publication); W5 and W6 by DD9 and DD10; follow-up with result; acknowledged corrections; hosting and owner names in core; onboarding steps; attention caps; DD3 | the "finish the product for any client and repo" work |
| DD4 pickup deadline and re-placement; typed vendor faults; storing the admission verdict and scope rewrite | the "hosted workers finish reliably" work |
| A moved base becomes a new candidate with new checks; decisions as a landing outcome for every job kind; landing as a product feature | the "orchestration on the product" work |
| DD2 label, DD5, DD6, DD7, DD8; cost and effort per accepted result | the design-audit work that wrote this page |
