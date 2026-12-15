# W3 publication route qualification

Default for the proposed route is sealed patch only. No serving route or legacy
fallback is selected by this change. The fixture reducers and decision helpers
make no network, credential, repository, settings, push, or pull request changes.

## What the fixtures show

- Exact named-base binding and deterministic canonical identity, not authorization.
- Exact Git commit encoding with the selected enrolled author, timestamp and
  signature bytes. Those bytes are not generated or signed by the fixture.
- Exact derivative fingerprints for a supplied complete outgoing-content
  selection and independent scan receipt. The fixture does not discover real
  reachability, verify a live scanner, or enumerate a destination's objects.
- A modeled fence and one inert effect order, typed independent late evidence,
  and the ability to project a prior view without asserting delivery or use.
- Matching branch/draft readbacks vs ambiguous lookalikes in a fake forge,
  without proposing a second attempt from absence.

## Before an operator enables any route

1. Preserve exact named repositories, namespaces, owner consent, versioned
   authority, actor custody, qualified old-credential rejection and dedicated
   reservation boundaries. W4 still owns dispatch authority and deadlines.
2. Require the W5/E5 exact candidate and check receipt, exact parent/tree/commit
   object, approved content closure including additional reachable history or
   draft bytes, and qualified scanner/audience context. No fallback checkout,
   configuration, signing, or credential discovery.
3. Commit effect uncertainty and guard one reservation in the real isolated
   Store, including crash/ack, concurrent clients and provider-side fence
   evidence. W2 owns durable return, linked visibility, delivery and use.
4. Prove compare-with-absent on the qualified exact serving version, exact actor
   and commit readback, and lost reply behavior before any branch effect.
   Draft requires independent E6 approval and separately proved ownership,
   duplicate/closed/drift attribution, old-credential fence and recovery path.
5. Prove rollback and route selection in server/ACP and the consumer. Until
   those gates exist, this change does not claim legacy-route isolation or
   authorize changing any real route, grant, provider or setting.

## The GitHub create-once route record

`qualification/publication-routes/github-create-once.json` records whether the
first publication route may be used: a create-once branch on GitHub.com for Git
SHA-1 repositories, under `refs/heads/dalan/v1/` (v3:445). It has its own record
kind and directory, apart from the worker and requester routes in
`qualification/routes/`. `qualification/publication-routes.mjs` reads it.

- A record names `route_id`, `forge`, `object_format`, `effects`
  (`branch_create_once`, `draft_pr`), `namespace`, `state` and `receipts`.
- A receipt names `receipt_id`, `kind`, `issuer`, `date` and `evidence_ref`. A
  `live` receipt also names the bridge `work_id` and the `publication` (branch
  ref and head SHA) from `materialize-audit.jsonl`.
- `publicationRouteDecision(record)` returns `{qualified, fenced, reasons}`. The
  route is qualified when an `amendment` receipt or at least one `live` receipt
  exists. It is fenced, so drafts are allowed, only with an `amendment` receipt
  whose `evidence_ref` names v3:476. No receipts gives `not_run`.
- The written `state` must equal the decision (`qualified_fenced`, `qualified`
  or `not_run`). `stateProblems` flags any difference.
- `materialize` refuses with `route_unqualified` before any push or draft when
  the route is not qualified. A draft also needs `fenced` and one gh login.
  Any forge other than github.com is `route_unsupported`.

The shipped record holds one `amendment` receipt: the 12-14 amendment to
v3:476. On a one-owner host the GitHub draft-PR route counts as qualified and
fenced when takeover is disabled: one owner service, one gh login. No live
receipt exists yet. A live receipt adds branch evidence but does not fence drafts.
