# Dalan feature map

| Feature | What a person gets |
| --- | --- |
| [Install and first job](install-and-first-job.md) | A bridge on their own computer that has checked itself |
| [Connect a worker](connect-a-worker.md) | A worker that gets work only after their yes |
| [Send a job and get the result](send-a-job-and-get-the-result.md) | The report and the patch that belong to their job |
| [An update keeps the jobs](update-keeps-jobs.md) | Finished and waiting jobs that survive a newer version |
| [The screens tell what matters](screens-tell-what-matters.md) | A screen that names what is wrong and what to do |
| [Change your mind](change-your-mind.md) | Cancel, correct, decide and withdraw without harm to other jobs |
| [Work in several rounds](work-in-several-rounds.md) | Rounds that build on each other, a pause, a backup and a restart that lose nothing |
| [From patch to pull request](from-patch-to-pull-request.md) | One draft for each job, repairs that wait for a yes, and a list that says why |
| [When it goes wrong](when-it-goes-wrong.md) | A refusal that says what happened and what to do |
| [An agent asks](an-agent-asks.md) | The same work through a coding agent |
| [On a slow computer](on-a-slow-computer.md) | A start that explains the wait, and a prompt that never waits |
| [A notice when a result is ready](a-notice-when-a-result-is-ready.md) | A short notice on their computer, also when their coding agent is closed |

## Every way in, and what isn't covered

| Way in | Covered by | Not covered, and why |
| --- | --- | --- |
| `dalan try --local` | All journeys | `dalan try` with a hosted agent: needs a public address and an account |
| `worker run`, `worker allow` | All journeys | Pools and learned limits: need several workers over a long time |
| `submit`, `wait`, `get`, `apply`, `jobs` | Send a job, When it goes wrong | `offer`, `follow` and `recent-jobs`: no journey yet |
| `status`, `inbox` | The screens tell what matters | Situations that `situations.py` doesn't list |
| `cancel`, `correct`, `note`, `tell`, `untell`, `decide` | Change your mind | `questions`, `answer`, `approve`: the stand-in worker asks nothing |
| `dalan mcp` | An agent asks | Publishing and tool calls: need GitHub or a registered tool |
| `desktop-notices` | A notice when a result is ready | macOS: the walks run on Linux only |
| Message hook for Claude Code | On a slow computer | Hooks of other agents |
| A newer version in the same home | An update keeps the jobs | `service install`, `service update`: they change the computer's own services |
| `publication`, `steward`, `relationships publish` | From patch to pull request | `materialize` by hand, `steward adopt`, `forge`: no journey yet. GitHub is a stand-in |
| `backup`, `pause`, `resume`, `cancel-if-queued` | Work in several rounds | |
| `restore`, `delete` | Work in several rounds reads a copy | Putting a copy in place needs a complete saved configuration. `delete`: no journey yet |
| Other operator commands (`settlement`, `retire`, `quiesce`, `as-rotate-keys` and the like) | Nothing | For rare repairs. The automatic tests cover them |
