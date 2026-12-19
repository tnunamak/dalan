# Short requester acceptance

CI runs a disposable bridge, an inert worker, and a fake T3 recipient. To run the same test in a checkout with dependencies installed and permission to use temporary local sockets:

```sh
DALAN_CONSUMER=owner-digest node --import ./src/test-support/fixture-consumer-preload.mjs scripts/short-acceptance.mjs
```

The table records when the requester saw submission, claim, finish and the mock wake. It fails if the simulated worker takes 180 seconds or more to claim. The first journey applies an actual patch to a toy file and runs its unit test; the requester reads back the exact patch and output as text from the synthetic worker. The disposable bridge has no repository workspace or host checks enabled. The fake recipient's recorded wake is evidence of a mock delivery, not that a provider started a turn. Separate rows check recovery after an accepted submit loses its reply and withdrawal before the worker claims. A failed row exits nonzero.

There is no live mode. A future, separately authorized operator test would need a pinned scratch repository, a qualified requester and worker, an approved test plan, and an approved recipient. Keep independent verification and provider turn receipts separate from worker reports or mock wakes. The CI fixture says nothing about real pickup latency, independent verification, a landed patch or a live provider turn.
