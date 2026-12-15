# Inbound A2A: let an A2A client offer and recover Dalan work

The bridge can show an [A2A](https://a2a-protocol.org/latest/specification/)
1.0 face at `<public URL>/a2a`, with its agent card at `/a2a/agent-card`. An
A2A client sends one text task. A configured Dalan worker does the work, and
the client recovers the original result by task ID, from any process. Source:
`src/a2a-requester.mjs`.

## Mapping

- An A2A context is one Dalan continuing subagent (`subagent_id`, an `sg_` ID).
- An A2A task is one Dalan job (`request_id`, an `a2a_` ID).
- A follow-up is a new task in the same context. Its job follows the
  context's latest task, and that task must be completed first.
- The result is one text artifact. Its `artifactId` is the original Dalan
  receipt ID.

## Message deduplication profile rule

A2A makes message deduplication optional. Dalan's rule:

1. The caller identity is the authenticated principal: issuer, subject,
   client, connection and worker. The `messageId` is the operation key in that
   caller's scope. It must match `^[A-Za-z0-9_.:-]{1,128}$`.
2. The task ID and the new context ID are derived from the caller and the
   `messageId`. So one caller and one `messageId` give exactly one task, for
   good.
3. A resend with the same `messageId`, context and text returns that same task
   and starts no second job. This holds after a lost reply and from a new
   client process.
4. A resend with the same `messageId` but different text, context or target
   worker is refused as a malformed request. Use a new `messageId` for new work.
5. Two callers never share a task or a context. A task or context that belongs
   to another caller answers "Task not found", the same as one that does not
   exist.

## Limits

- One text part, 1 to 8,192 bytes, with no NUL. No `taskId` or
  `referenceTaskIds` on a send. To continue, send in the same `contextId`.
- No streaming and no push notifications. Poll `GetTask` to recover.
- A cancel asks the worker's job to stop. It never proves that compute
  stopped; the task reports `compute_stopped: false`.

## Operator setup

Set all three variables in the service environment, then restart:

- `DALAN_A2A_REQUESTER_WORKER`: the worker name of the A2A client's own
  connection (the bearer it presents).
- `DALAN_A2A_REQUESTER_CONNECTION`: that connection's ID.
- `DALAN_A2A_REQUESTER_TARGET`: a different configured worker that does the
  work.

The bridge refuses to start the face unless it uses built-in auth and both
workers are configured and different. A bearer from any other connection gets
403; no bearer or a bad bearer gets 401.

Tests: `node --test src/a2a-requester.test.mjs`.
