# Safe Support status

To share bridge status without sharing a job or its credentials, run this on the bridge computer:

```sh
dalan status --support --json
```

Review the JSON, then copy it yourself. The command only makes the ordinary local status request on the admin socket; it does not upload, notify, or start anything. It does not read the inbox, job receipts, logs, extra configuration, or metrics. The command cannot be combined with `--request` or `--explain`. Normal `dalan status` and `dalan status --json` still show the richer information intended for you; don't substitute those outputs for the Support copy.

The Support copy is a fixed schema. It contains the public numeric server/package version; a profile kind only when the status response distinguishes it; the kind of local transport and owner alert route, without an address; bounded aggregate and default-scope queue/capacity counts; broad age ranges for verified pickups; and typed health states. It contains no names, identifiers, paths, URLs, report text, logs, credentials, or exact times. An unknown number is `null` (not zero), and an unknown category is `"unknown"`. Counts outside 0–10,000 are omitted as unknown.

A pickup is a recorded claim, not an accepted wake, queue poll, or a worker turn starting. The pickup age ranges are under five minutes, five minutes to one hour, one hour to one day, and at least a day. The existing local read does not report the most recent verified work start or the public route kind. Those remain unknown. In a profile with a worker using the compatibility scope, the existing status response may not distinguish it from legacy mode; the Support copy does not guess.

If the local bridge cannot be read, the command exits nonzero with the same JSON shape and `read_state: "unavailable"`, without printing the connection error or the selected home. Setup and runtime failures before the command starts are ordinary CLI messages, not a Support copy.
