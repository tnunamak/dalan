# Owner feed CloudEvents opt-in

After the E continuing-feed integration is present, the original owner can
request structured CloudEvents from the same `GET /continuing/events` handler
using `Accept: application/cloudevents-batch+json` and their existing owner
capability. The JSON array has the same page boundary; use
`Dalan-Next-Cursor` and `Dalan-Has-More`, including when filtering yields an
empty page. Without this explicit media type the E response stays unchanged.

`accepted` is worker claim acceptance; `result_accepted` is the later owner's
acceptance of a result. No grant details, claim IDs, prompts, or results travel
in these envelopes. The source namespace is local to the existing database and
contains no URL, credential, or host name. The immutable event identity includes
sequence, job, type and timestamp.

The existing `assignment.available` webhook is a worker subscription, not an
owner-authorized callback. It stays untouched. There is no owner receiver path to
enable here, so no callback is scheduled and the AsyncAPI callback format is
not a claim that the bridge can send it. Do not retrofit the worker subscription
to carry these owner-only events.
