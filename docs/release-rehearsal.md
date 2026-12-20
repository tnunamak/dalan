# Offline managed release rehearsal

With checkout dependencies prepared, use the authentic archive of the previous release:

    DALAN_RELEASE_PREVIOUS_TGZ=/absolute/path/to/trusted-previous-release.tgz node --test scripts/release-rehearsal-test.mjs

For the current managed schema 90→92 pair, the expected outcome is a refusal, not an upgrade:

    DALAN_RELEASE_EXPECT_CUSTODY_REFUSAL=1 DALAN_RELEASE_PREVIOUS_TGZ=/absolute/path/to/0.9.92.tgz node --test scripts/release-rehearsal-test.mjs

That mode requires the old Store to be exactly schema 90, the candidate to export schema 92, an isolated migration of the old copy to have completed, and the real updater to return exactly `upgrade_custody_unverified` without stopping the old service or switching the selector. It reports a separate **PASS expected managed refusal** line, and verifies that old schema, owner jobs and historical samples are unchanged. This does not authorize an upgrade or exercise any bypass.

The previous release is installed locally with npm offline. The candidate is packed from the checkout, then discovered, downloaded, integrity-checked, unpacked and installed by the updater's real package-install path against a loopback-only registry fixture. It uses prepared, exact dependency inputs and has no public registry fallback. The harness checks both wrong integrity and wrong package identity with negative fixtures. Previous and candidate dependency declarations must match; otherwise qualify the previous release from its own exact runtime lock before extending the rehearsal. Live service control is a local test seam; Store migration, selected server, CLI and consumer qualification are real. No live service, database, T3 thread or public network is used. On exit or timeout the wrapper terminates/reaps the fixture process group and removes its own scratch parent. An unverified stop or removal is a test failure; external untrappable termination still depends on the host runner.

On a successful permitted switch, the live schema must equal the installed candidate's own `SUPPORTED_SCHEMA_VERSION`. Different schemas require a real isolated migration receipt with exact from/to as well. The harness verifies queued and held requests and collects owner-digest, qualified synthetic T3 and held-follow-up admission in the checking and/or settled backup rounds. It reports exactly which rounds ran; a fast settle need not expose a checking window, but observing neither fails the test. Never count this as live T3 delivery.

Without the previous tarball the command runs a synthetic same-schema managed switch: the candidate still uses the real installer, but its synthetic next version is repacked from the checkout and the old running service comes from the checkout. Do not treat the smoke as coverage of installation, migration or admission from the actual previous package.

The previous release's Store and Workspace seed 2,000 synthetic completed reports, sealed artifacts and their lifecycle rows in packaged mode (four in smoke mode). Seeding checks consumer/action identity explicitly. The harness verifies counts, and compares sampled report content, stored artifact digests and actual artifact body digests. The separate offline package smoke exercises a built-in worker, not on this migrated home; retain active-claim preservation and paired-worker checks until demonstrated here.
