# How the README recordings were made

Each recording is one real run with a released Dalan. No text in the windows was added or reworded afterwards.

## Claude Code and Muse

- **When:** 25 December 2026. **Versions:** Dalan 0.9.129, Claude Code 2.1.358. Muse shows no version.
- **Real time:** about 70 seconds from the request to the fix. Muse held the job for 33 of them. The picture tells it in nine seconds: it leaves out the waiting.
- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example).
- **Before the recording,** Dalan was installed on the maintainer's computer, and Muse had been connected to it.
- **Claude Code:** a script typed the request. Claude Code was allowed to run commands without asking, and started without the personal settings of this computer (`--setting-sources project`). It sent the files as text in the job; Muse got no access to a repository.
- **Muse** is Muse's own web page, in a new side chat, photographed twice while it worked, once in light and once in dark colours. "Take the next Dalan job." was typed there after Claude Code had sent the job. The lower edge, with the field for the next message and a notice about another task, is not shown.
- **Terminal:** `npm test` was run in a plain terminal before the request and after the fix. Its output is cut at the bottom of the window.
- **What was changed for the picture:** the home folder has a neutral name, and the frames and the three step texts were added. The screens were recorded one by one and are shown one after another.
- **Your result will differ.** Of three takes, Muse did the job in both that reached it. The first was stopped because Claude Code showed other work on the screen. In the second, Muse's regular check took the job, not the chat that was being photographed.

## Claude Code and opencode

This recording is one real run with a released Dalan, installed from npm. No text in the two windows was added or changed afterwards.

<!-- facts: written by .github/readme/record/demo.sh -->
- **When:** 24 December 2026. **Versions:** Dalan 0.9.120, Claude Code 2.1.358; the other agent: opencode 2.5.0.
- **Real time:** 43 seconds from the question to the end; the other agent worked for 17 of them.
<!-- /facts -->

- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example). The name `you/shop` is made up: Dalan and git read the project from a local folder instead of GitHub.
- **Before the recording,** `dalan try --local` was running, the other agent was signed in once and waited in `dalan worker run`, and it was allowed to read `you/shop`. It used opencode's own default model, a free one. A script typed the commands and the question, and confirmed the sign-in on this trial. Claude Code was connected as the [README](../README.md#quickstart) says, and was allowed to run commands without asking. It started without the personal settings of this computer (`--setting-sources project`).
- **The tests at the end** were run by Claude Code on the changed files. Dalan did not check them.
- **What was changed for the picture:** the home folder has a neutral name, the two terminals were recorded separately and placed side by side, the frame and the three step labels were added, and the waiting parts play faster. The clock shows the time of the real run.
- **Your result will differ,** because models vary.

To record them again, see [.github/readme/record](https://github.com/tnunamak/dalan/tree/main/.github/readme/record).
