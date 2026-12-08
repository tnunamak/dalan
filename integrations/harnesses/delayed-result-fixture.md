# Check a native wait with a real synthetic finish

In a socket-enabled scratch checkout run
`node integrations/harnesses/delayed-result-fixture.mjs UNUSED_PORT fast`
or choose `near_deadline` for the long case. It creates a private loopback
bridge with a fresh HOME and one normal OAuth demo worker. It never invokes
Claude Code, Codex, or another model account. The printed HOME is for an
explicitly approved scratch client's Dalan MCP config only. Keep the process
running until you have collected the original and linked observations; Ctrl-C
stops that bridge and removes the scratch home.

The caller uses the printed first ID and worker in a repository-free,
read-only offer with execution none. Start one owner wait on that ID in the
otherwise idle scratch bridge. The fixture waits for its sole owner waiter,
then delays the synthetic finish. Use 1,800 seconds for the long client wait;
the worker releases at about 1,795 seconds (just before timeout, not proof
of an uninterrupted 1,800 seconds). Fast mode releases after 60 ms and is
never timing evidence. Compare the exact native result and original receipt,
then use the same native child and Dalan handle for a follow-up with the
second printed ID. The scratch server verifies the durable predecessor.
Record native receipt separately from the fixture's bridge receipts.
If the host wait expires or is interrupted before completion, a later
same-ID receipt lookup is recovery, not native delivery. A timeout-only
control and a true measured 1,800-second hold remain separate from this
near-deadline terminal check.

Offline: `node --test integrations/harnesses/delayed-result-fixture.test.mjs`.
