# Preview what a pairing will let the new client see

After the client starts sign-in and displays a code, use this on the bridge computer before approving it. Replace CODE and WORKER with the pairing code you compared and the intended worker name.

```sh
dalan connect approve CODE --worker WORKER --preview
```

This is a read-only check. It reads the pending pairing and the existing connection list. It does not approve anything, call the client, change any access, or list queued briefs.

- **First link:** The bridge lists no previous connection for this worker.
- **Replacement:** The worker has an active connection. Approving with `--replace` ends that link, and the new client can see already queued briefs as well as future jobs for the worker. Check that existing work is appropriate for the new client before you approve.
- **Link again:** The bridge lists previous connections, but none is active. An approved client can still receive work already queued for that worker.
- **Superseded, expired, or no match:** Do not approve from this result. Compare the current code or start sign-in again.
- **Unknown:** The reads did not establish the pairing and connection state. Do not assume this is a first link.

The result is a snapshot, not a reservation or a client identity check. Compare the code over a trusted channel and follow the normal [worker pairing instructions](worker-clients.md) before approving. For a native client, the exact redirect confirmation in the real approval is a typo check, not identity proof. Preview does not require a redirect confirmation or `--replace`.

Use `--json` for a status and a short message without private pairing or connection details.
