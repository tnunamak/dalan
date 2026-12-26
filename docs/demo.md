# How the README recordings were made

Each recording is one real run with a released Dalan. No text in the windows was added or reworded afterwards.

## Claude Code and an agent in the cloud

This is the picture on the [front page](../README.md).

- **When:** 26 December 2026. **Versions:** Dalan 0.9.131 with the Claude Code plugin of 0.9.132, Claude Code 2.1.358. The name in the film is the one that the agent in the cloud has on the computer of the recording.
- **Real time:** a little over five minutes from the request to the end. Claude Code handed out one feature after 26 seconds and finished its own part after less than a minute. The other part was back after four minutes. The picture tells it in ten seconds.
- **The project** is [lukeed/mri](https://github.com/lukeed/mri), a small public library that has nothing to do with Dalan. Nothing was sent to it.
- **The request,** in full: "Add two things to this library, with tests: a 'number' option for flags that must always be numbers, and a strict mode that reports all unknown flags at once." A script typed it. It names neither Dalan nor another agent.
- **Before the recording,** the agent in the cloud was connected to Dalan and was allowed to read this one library. Claude Code was allowed to run commands without asking, and started without the personal settings of this computer (`--setting-sources project`). The list of older results was switched off, so that no other work is on the screen.
- **This is not the first try.** Two runs before it were not used: one was stopped before its result came, and in one Claude Code used the result of the stopped run and showed a private path.
- **The tests at the end** were run in a plain terminal, in the same folder, after Claude Code had finished.
- **What was changed for the picture:** the home folder and the folder for temporary files have neutral names. The frames, the three step texts and the green line around the list of agents were added. The run plays faster, most of all where Claude Code only waits. Two moments are cut out in which Claude Code shows that one of its own file reads failed.

## Claude Code and opencode

This recording is one real run with a released Dalan, installed from npm. No text in the two windows was added or changed afterwards.

<!-- facts: written by .github/readme/record/demo.sh -->
- **When:** 24 December 2026. **Versions:** Dalan 0.9.120, Claude Code 2.1.358; the other agent: opencode 2.5.0.
- **Real time:** 43 seconds from the question to the end; the other agent worked for 17 of them.
<!-- /facts -->

- **The project** is three small files with two tests that fail. It is in [.github/readme/example](https://github.com/tnunamak/dalan/tree/main/.github/readme/example). The name `you/shop` is made up: Dalan and git read the project from a local folder instead of GitHub.
- **Before the recording,** `dalan try --local` was running, the other agent was signed in once and waited in `dalan worker run`, and it was allowed to read `you/shop`. It used opencode's own default model, a free one. A script typed the commands and the question, and confirmed the sign-in on this trial. Claude Code was connected as the [example](getting-started.md#try-the-example) says, and was allowed to run commands without asking. It started without the personal settings of this computer (`--setting-sources project`).
- **The tests at the end** were run by Claude Code on the changed files. Dalan did not check them.
- **What was changed for the picture:** the home folder has a neutral name, the two terminals were recorded separately and placed side by side, the frame and the three step labels were added, and the waiting parts play faster. The clock shows the time of the real run.
- **Your result will differ,** because models vary.

To record them again, see [.github/readme/record](https://github.com/tnunamak/dalan/tree/main/.github/readme/record).
