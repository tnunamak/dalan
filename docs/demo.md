# How the README recordings were made

Each recording is one real run with a released Dalan. No text in the windows was added or reworded afterwards.

## Claude Code and Muse

- **When:** 24 December 2026. **Versions:** Dalan 0.9.119, Claude Code 2.1.358. Muse shows no version.
- **Real time:** 2 minutes 46 seconds on the clock, from the first typed letter to the last picture. Muse held the job for 84 seconds of it; the rest is Claude Code reading the files, and the job waiting its turn behind other jobs of the same person.
- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example).
- **Before the recording,** Dalan was installed as a service on the maintainer's computer, and Muse had been connected to it and set to look for jobs. If your Muse is not, tell it: "Take the next Dalan job." The recording does not show that step.
- **The left window** is Claude Code. A script typed the question. Claude Code was allowed to run commands without asking, and started without the personal settings of this computer (`--setting-sources project`). It sent the three files as text in the job; Muse got no access to a repository.
- **The right window** is not Muse. It repeats `dalan get` for this one job, which prints what Dalan knows about it. Left out are the lines about other jobs, about the folder that Dalan is installed in, and about how long it keeps a result; long answers are cut at the bottom of the window.
- **The tests at the end** were run by Claude Code. Dalan did not check them.
- **What was changed for the picture:** the home folder has a neutral name, the two windows were recorded separately and placed side by side, the frame and the step labels were added, and the waiting plays faster. The clock shows the time of the real run.
- **Your result will differ.** Muse sometimes hands a job back; then ask again. Of the first three takes, Muse did the job in all three; two were not used because the right window was cut off or Claude Code ended the recording early.

## Claude Code and opencode

This recording is one real run with a released Dalan, installed from npm. No text in the two windows was added or changed afterwards.

<!-- facts: written by .github/readme/record/demo.sh -->
- **When:** 24 December 2026. **Versions:** Dalan 0.9.120, Claude Code 2.1.358; the other agent: opencode 2.5.0.
- **Real time:** 43 seconds from the question to the end; the other agent worked for 17 of them.
<!-- /facts -->

- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example). The name `you/shop` is made up: Dalan and git read the project from a local folder instead of GitHub.
- **Before the recording,** `dalan try --local` was running, the other agent was signed in once and waited in `dalan worker run`, and it was allowed to read `you/shop`. It used opencode's own default model, a free one. A script typed the commands and the question, and confirmed the sign-in on this trial. Claude Code was connected as the [README](../README.md#other-agents) says, and was allowed to run commands without asking. It started without the personal settings of this computer (`--setting-sources project`).
- **The tests at the end** were run by Claude Code on the changed files. Dalan did not check them.
- **What was changed for the picture:** the home folder has a neutral name, the two terminals were recorded separately and placed side by side, the frame and the three step labels were added, and the waiting parts play faster. The clock shows the time of the real run.
- **Your result will differ,** because models vary.

To record them again, see [.github/readme/record](https://github.com/tnunamak/dalan/tree/main/.github/readme/record).
