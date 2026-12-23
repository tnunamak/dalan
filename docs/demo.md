# How the README recording was made

The recording is one real run with a released Dalan, installed from npm. No text in the two windows was added or changed afterwards. One line was left out: a warning about when this computer's sign-in to Claude ends.

<!-- facts: written by .github/readme/record/demo.sh -->
- **When:** 23 December 2026. **Versions:** Dalan 0.9.111, Claude Code 2.1.354; the other agent: Claude Code 2.1.354.
- **Real time:** 47 seconds from the question to the end; the other agent worked for 29 of them.
<!-- /facts -->

- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example). The name `you/shop` is made up: Dalan and git read the project from a local folder instead of GitHub.
- **Before the recording,** `dalan try --local` was running, the other agent was signed in once and waited in `dalan worker run`, and it was allowed to read `you/shop`. It started without the personal settings of this computer (`--setting-sources project`). A script typed the commands and the question, and confirmed the sign-in on this trial. Claude Code was connected as the [README](../README.md#connect-your-own-worker) says, and was allowed to run commands without asking.
- **The tests at the end** were run by Claude Code on the changed files. Dalan did not check them.
- **What was changed for the picture:** the home folder has a neutral name, the two terminals were recorded separately and placed side by side, the frame and the three step labels were added, and the waiting parts play faster. The clock shows the time of the real run.
- **Your result will differ,** because models vary.

To record it again, see [.github/readme/record](https://github.com/tnunamak/dalan/tree/main/.github/readme/record).
