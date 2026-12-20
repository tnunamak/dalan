# Offline managed release rehearsal

With normal checkout dependencies already prepared, run this before publishing:

    DALAN_RELEASE_PREVIOUS_TGZ=/absolute/path/to/trusted-previous-release.tgz node --test scripts/release-rehearsal-test.mjs

Supply the authentic prior release artifact you intend to upgrade from. It is installed locally with npm offline; the candidate is packed from this checkout and installed separately. The current wrapper requires matching runtime dependency declarations and uses the checkout's prepared dependency lock. If dependencies changed, prepare and verify the previous release from its own lock before extending this rehearsal. No network, live service, live database, or live T3 thread is used. Service control and release discovery are local fixtures; the installer, updater, new server, SQL migration, CLI and consumer qualification are real. The scratch home is deleted when the child processes have stopped.

The rehearsal prints the chosen versions, time to answer the startup probe, observed schema before and after, whether the queued and held fixtures survived, and owner-digest, T3 consumer and held-follow-up admission while the backup check is checking and after it settles. It also asserts the backup state, reason and enforcement fields. Failure is a nonzero exit. The T3 submit uses an explicitly named synthetic consumer and no delivery; it tests production admission using the shipped route files, not live T3 delivery.

Without the previous tarball the same command runs a synthetic managed switch using the checkout for both sides and a fixture version for the latter. It can detect an admission regression but cannot prove a prior-schema migration or the two offline package installs. Do not substitute that shorter proof for an upgrade from the released tarball.

History is seeded on the previous release through its own Store and Workspace: 2,000 finished reports, 2,000 sealed artifacts and their lifecycle rows in packaged mode (four in smoke mode). The candidate must retain their counts along with the exact queued and held requests. The existing separate offline package smoke exercises a real built-in worker (`node --test scripts/package-contents-test.mjs`), but not on the migrated home. Keep the owner’s active-claim preservation and paired-worker checks until they are covered here.
