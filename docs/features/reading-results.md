# After a job

Run `dalan wait REQUEST_ID` to wait for the job. Then use `dalan get REQUEST_ID` to read the report.

## Test output

Read the worker's report first. It may include the test command, exit code and output as text. If the worker also sent a separate record, look for lines like these in `dalan get REQUEST_ID`:

```text
worker runs (worker_reported, not checked by the bridge): npm test exit 1
  output 1 (quoted worker data): "Tests: 1 failed, 2 passed"
```

Here the command failed. The number after `output` tells you which command it belongs to. The terminal shows only the end of a long command log. In `dalan get REQUEST_ID --json`, read `report.result` for the report and `worker_runs` for any commands, exit codes and saved output (`output_tail`). The worker may send only part of the output or none at all.

The separate `Tests:` line describes [Dalan's checks on your Linux computer](tested-results.md). If it lists an ID after `output:`, save that check's output with `dalan artifact ID --output tests.txt`. Use a new filename. A missing, skipped or inconclusive check does not count as a pass. On a Mac, read what the worker sent and run the tests yourself after reviewing the patch.

## Your decision

Review the report before deciding. For example, an undecided job may show:
```
Cost: waited 2 s; worked 10 s; tokens (worker reported): input 1200, output 300.
Decision: dalan decide job-example WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful
```
Replace WORD with your own decision. Nothing chooses it for you.
A blocked or failed report can be useful or not useful; the line does not mean the work succeeded.
The decision prompt disappears after the decision is known.
Waited is time before the first observed work start. Worked is elapsed observed attempt time, not compute time or a bill. Time in which two attempts overlapped counts once.
Only reported values are named. When none was reported, the line and its JSON field are left out.
JSON puts the same presentation in fields rather than appending text.
