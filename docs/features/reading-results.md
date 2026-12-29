# After a job
Run `dalan get REQUEST_ID` to read the finished result; `dalan wait REQUEST_ID` also shows its summary when the same finished result can be read.
Review the report before deciding. For example, an undecided job may show:
```
Decision: dalan decide job-example WORD  # WORD: accepted, applied, useful_no_change, useful_negative or not_useful
Cost: waited 2 s; worked 10 s; tokens (worker reported): input 1200, output 300; allowance not reported.
```
Replace WORD with your own decision. Nothing chooses it for you.
A blocked or failed report can be useful or not useful; the line does not mean the work succeeded.
The decision prompt disappears after the decision is known.
Waited is time before the first observed work start. Worked is elapsed observed attempt time, not compute time or a bill.
When no figures were reported, the cost words say so, for example:
```
Cost: waited not reported; worked not reported; tokens not reported; allowance not reported.
```
Allowance is not reported unless the interface provides an independently established allowance signal; this view does not infer one.
JSON puts the same presentation in fields rather than appending text.
