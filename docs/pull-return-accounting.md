# Count pull-only returns separately from push evidence

Use `dalan metrics --json` (optionally with `--since`) and read
`uncertain_deliveries.pull_only_returns`. It counts retained terminal reports
that were explicitly set up for the owner to collect, not reports waiting on a
push. Follow the [collect-later recipe](cookbook/02-delegate-and-collect-later.md)
to recover a result by its original request or work IDs.

- `n` is the sum of `legacy` and `protocol`.
- `legacy` counts one finished, non-late stored report in the selected window
  when the assignment saved the exact `none` route. The owner's wait queue is
  local; a wait notification is not an outbound push.
- `protocol` counts one such report when the native job saved the built-in
  `owner-inbox` route and a finished event by the window cutoff names that same
  stored report receipt. It counts a report once, whether it has zero, one, or
  several durable waiters.

This count does not say anyone has read the report. A pending send is only work
in the transport queue. Transport acceptance is not a consumer acknowledgment;
only the existing bound acknowledgment evidence supports that claim. Neither an
ordinary read nor an absent or unrecognized historical route qualifies a report
as pull-only. A zero means no qualifying retained report was found in the
window, not that every earlier return path is known.

The original counts, route groups, detail rows and text summary are unchanged.
Those fields count delivery evidence, including each native waiter's own
obligation. Don't subtract this report count from those delivery counts: the
units differ. The new measure returns just three counts, no report content,
addresses, or new identifiers. Reading it neither loads a delivery adapter nor
attempts delivery.
