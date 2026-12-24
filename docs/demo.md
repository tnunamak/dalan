# How the README recording was made

The recording is one real run with a released Dalan, installed from npm. No text in the two windows was added or changed afterwards.

<!-- facts: written by .github/readme/record/demo.sh -->
- **When:** 23 December 2026. **Versions:** Dalan 0.9.113, Claude Code 2.1.354; the other agent: opencode 2.5.0 with the model opencode-go/glm-5.3-fast, started by Dalan as `opencode run --standalone --auto`.
- **Real time:** 33 seconds from the question to the end; the other agent worked for 15 of them.
<!-- /facts -->

- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example). The name `you/shop` is made up: Dalan and git read the project from a local folder instead of GitHub.
- **Before the recording,** `dalan try --local` was running, the other agent was signed in once and waited in `dalan worker run`, and it was allowed to read `you/shop`. A script typed the commands and the question, and confirmed the sign-in on this trial. Claude Code had the same connection to Dalan as in the [README](../README.md#connect-your-own-worker).
- **Settings only for the recording:** both agents started without the personal settings of this computer. npm's own notices were switched off. Claude Code used Sonnet, had no other tool servers, and could edit files, run commands and use Dalan without asking. In your own session it asks first.
- **The tests at the end** were run by Claude Code on the changed files. Dalan did not check them.
- **What was changed for the picture:** both agents ran in an empty home folder with a neutral name, the two terminals were recorded separately and placed side by side, the frame and the three step labels were added, and the waiting parts play faster. The clock shows the time of the real run.
- **Your result will differ,** because models vary.

To record it again, see [.github/readme/record](https://github.com/tnunamak/dalan/tree/main/.github/readme/record).
