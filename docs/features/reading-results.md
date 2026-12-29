# After a job
Run `dalan get REQUEST_ID` to read the finished result; `dalan wait REQUEST_ID` tells you when it is there and names that command.
Review the report before deciding. For example, an undecided job may show:
```
Cost: waited 2 s; worked 10 s; tokens (worker reported): input 1200, output 300.
Decision: dalan decide job-example WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful
```
Replace WORD with your own decision. Nothing chooses it for you.
A blocked or failed report can be useful or not useful; the line does not mean the work succeeded.
The decision prompt disappears after the decision is known.
Waited is time before the first observed work start. Worked is elapsed observed attempt time, not compute time or a bill; time in which two attempts overlapped counts once.
Only reported values are named. When none was reported, the line and its JSON field are left out.
JSON puts the same presentation in fields rather than appending text.
