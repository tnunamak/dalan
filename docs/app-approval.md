# Approvals from an app that ships Dalan

An app that ships Dalan can let another person's computer (the *lender*) take jobs from this Dalan. The person clicks once in the app. Nobody types a code or opens a terminal. The lender then signs in with its own key. The app can end this at any time.

This page is for the people who build such an app. A Dalan that is started without the line described here does not have the feature, and its sign-in answers do not change.

## Start Dalan with the line

The line is a **socket pair** that the app makes and Dalan inherits. Dalan takes approvals on this line only: no command, agent tool or web address of a running Dalan can approve. Dalan cannot tell which program started it. So a program that runs as you can start Dalan itself, with a socket that it made, and approve over that (see [What this does not stop](#what-this-does-not-stop)).

1. Set up the home once: `dalan init --worker NAME --public-url http://127.0.0.1:PORT`. `NAME` is the app's own worker on this computer. Keep the same `PORT` afterwards.
2. Start `node PACKAGE/src/server.mjs` with these settings, and with the line as **descriptor 3**:

| Variable | Value |
| --- | --- |
| `DALAN_APP_LINE_FD` | `3` (the only accepted value) |
| `DALAN_HOME`, `HOME` | the home of this Dalan |
| `DALAN_AUTH_MODE` | `builtin` |
| `DALAN_LOOPBACK` | `1` for a Dalan on this computer only |
| `DALAN_PORT` | `PORT` |

In Node, `spawn(node, [server], { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })` gives descriptor 3 as one end of a socket pair on Linux and macOS. Dalan refuses a descriptor that is not a socket, because another program of the same user can write into a pipe through `/proc`. It also refuses a socket with a network address (TCP), which could have another computer at its other end. The app's end must close when the app starts another program (close-on-exec), so that no other process holds it.

### Set the limits for your users

The defaults are careful, and they stop an ordinary evening. An agent that sends jobs through Dalan's tools without the owner key gets **one job at a time and three new jobs in ten minutes** for jobs that read no repository. All such agents share that. The next job is refused with `requester_live_text_job` or `requester_rate_limit`. Choose your own numbers in `limits.json` in the config folder of this Dalan (`.config/dalan` in its home, file mode 0600):

```json
{"requester_allowance":{"max_live":4,"max_per_window":30,"window_minutes":10}}
```

Dalan reads this setting again for every job, so it needs no restart. The other limits are in [operations](operations.md#use); a lender holds one job at a time, and a job and its follow-ups share two questions.

## Messages

One JSON object for each line, UTF-8, each line ended by a newline. Every message from the app has an `id` of its own (1 to 64 characters of `A-Z a-z 0-9 _ -`). Dalan answers each message once, with the same `id`, and handles messages strictly one after the other, in the order sent.

The file [examples/app-approval-messages.json](examples/app-approval-messages.json) has a good and a bad example of each kind with the expected answer. Dalan's tests send it to a running Dalan. Test the app against the same file. A test that needs a person at this computer can use Dalan's stand-in (`markTestHuman`) only in a source checkout of Dalan; with the published package you get `human_confirmation_required`.

### What Dalan sends first

```json
{"type":"hello","version":1,"dalan":"0.9.111","can_approve":true}
{"type":"ready","version":1}
```

`hello` is the first message. It comes as soon as Dalan has taken the line, before it opens its data. `ready` comes when Dalan serves requests. So:

- No `hello`: this Dalan does not have the feature, or it could not start. An older Dalan never writes on the line.
- `can_approve: false`: it cannot do this. `error` is a fixed word, and Dalan stops. The words are `built_in_sign_in_required` (`DALAN_AUTH_MODE` is not `builtin`) and `worker_file_required` (the home was set up with `--legacy`).
- `hello` and no `ready` yet: it is still starting. The line closes if the start fails.

The app may send messages before `ready`. Dalan answers them after it.

### 1. The list after a start

```json
{"id":"a1","type":"standing","clicks":["<click ID>","<click ID>"]}
{"id":"a1","ok":true,"standing":["<click ID>"],"ended":[],"unknown":["<click ID>"]}
```

**After each start Dalan refuses every lender until it has this list.** `clicks` holds the click ID of each approval that still stands. Dalan ends every other approval. The list can only end approvals, never add one. A click ID that Dalan does not hold, or that is ended, comes back in `unknown`. An empty list is a good list, and ends everything.

The app may send the list again at any time. A list that is wrong or cannot be read does not count: Dalan refuses every lender until a good one.

### 2. A click

```json
{"id":"a2","type":"approve","click":"<click ID>","key":"<key>","worker":"<worker name>","circle":"<circle ID>"}
```

| Field | Content |
| --- | --- |
| `click` | A new random ID for this click: 16 to 64 characters of `A-Z a-z 0-9 _ -`. |
| `key` | The lender's Ed25519 public key: the 32 raw bytes as base64url without padding (43 characters; the `x` of a JWK). |
| `worker` | The worker name that jobs for this lender's computer in this circle go to: a lower-case letter, then up to 31 of `a-z 0-9 _ -`. Not `pool`, `unknown` or `dot`. |
| `circle` | The circle's ID: 1 to 128 characters of `A-Z a-z 0-9 _ . : -`. |

The answer, with everything the lender needs for its first pass:

```json
{"id":"a2","ok":true,"click":"<click ID>","worker":"<worker name>","circle":"<circle ID>",
 "client_id":"<client ID>","audience":"<audience>","token_path":"/<secret>/oauth/token","work_path":"/<secret>/mcp",
 "alg":"EdDSA","statement_seconds":300,"statement_max_seconds":900,"pass_seconds":600}
```

- `client_id` is new for each click.
- `audience` is a value of this installation. It is made once, kept in the home, and is not secret. It does not depend on a port. Two installations have different values.
- `token_path` and `work_path` contain the secret part of this Dalan's address. Give them to this lender only.

Dalan makes the worker if it does not exist, without a restart. The worker has the least rights: text jobs, no repository, no files and no checks on this computer. Jobs go to it only when they name it, and a job sent to it never passes to another worker.

- The same click ID again, with the same fields, gives the same answer.
- A new click ID for the same worker and circle ends the old approval, with its key, and makes a new one.
- A new click with another key than the name's last one takes back the tools that the owner granted to the name. What every worker has stays, and a tool that the owner revoked stays revoked. A new click with the same key changes no tools.
- A name that this feature did not make itself is refused (`name_in_use`). So a click never takes over a worker that the person already has.
- The person on this computer can take such a name for a worker of their own (`dalan worker remove`, then `dalan worker add`). From then on it is theirs: no approval of it is accepted, and a click for it is refused (`name_in_use`).
- A worker name belongs to the first circle that used it. A click for another circle is refused (`name_of_other_circle`), also after every approval of that name has ended, because jobs and notes sent to the name were meant for the first circle. The same circle may use its name again. So give each circle worker names of its own.

### 3. The end

```json
{"id":"a3","type":"end","click":"<click ID>"}
{"id":"a4","type":"end_circle","circle":"<circle ID>"}
{"id":"a3","ok":true,"ended":["<click ID>"]}
```

`end` ends one approval. `end_circle` ends every approval of one circle. `ended` lists the approvals that this message ended. It is empty if nothing was standing. **Say "ended" to the person only after this answer.** From the answer on, every request of that lender is refused, also during a job. That includes a request that Dalan was still working on: its result is not sent. What such a call had already done is not taken back, for example a message that a tool from the owner was sending. The job then has no worker, and the app decides what happens to it. A job that the lender had taken keeps the name's place for its lease (an hour, unless `limits.json` sets `claim_lease_ms`). So cancel the job (`dalan cancel`): until then, a new click for the same name takes no other job. (For a job with more than text, see [When the borrower stops a job](#when-the-borrower-stops-a-job).)

A click ID that was ended stays ended, also when `end` arrives before the click. To approve again, make a new click ID.

`dalan connect revoke NAME` on this computer ends an approval too.

### When the line closes

Dalan first refuses every lender, then stops by itself. Jobs that are running keep their lender, and the work goes on after the next start and the next list.

### Errors

```json
{"id":"a2","ok":false,"error":"name_in_use","message":"A worker with this name exists already, and this click may not take it over."}
```

`error` is a fixed word. `message` is one plain sentence and can change. `lenders_refused: true` means that Dalan now refuses every lender until it gets a good `standing` list. That happens for a line that Dalan cannot read, and for a wrong `standing`, `end` or `end_circle`, because Dalan cannot know what the app meant to end. A wrong `approve` closes nothing. `id` is `null` when Dalan could not read it.

| `error` | Meaning | What the app does |
| --- | --- | --- |
| `list_not_sent` | No good `standing` list since the start, or since a line was refused | Send `standing`, then repeat |
| `ended_click` | This click ID was ended | A new click makes a new ID |
| `other_key` | This click ID was already used with another key | A new click makes a new ID |
| `click_reused` | This click ID was used with another worker or circle | A new click makes a new ID |
| `name_in_use` | The worker name is taken | Use another name |
| `name_of_other_circle` | The worker name was used for another circle | Use a name of its own for each circle |
| `too_many_approvals` | 500 approvals stand | End one |
| `clock_unverified` | Dalan cannot bound the current time, so it approves nothing | Repeat later |
| `bad_key`, `bad_worker_name`, `bad_message`, `too_long` | The message is wrong | Fix the app |
| `failed` | Dalan could not do it; its log says why | Repeat; then start Dalan again |

### No answer

Answers normally come within a second. Wait 30 seconds. Then send the same message again, with the same or a new `id`: every message is safe to repeat (`approve` with the same click ID, `end`, `end_circle`, `standing`). If there is still no answer after 60 more seconds, close the line, wait for Dalan to end, and start it again. Until an answer comes, do not say "approved" or "ended".

### Limits

| What | Limit |
| --- | --- |
| One line, with its newline | 65,536 bytes |
| Standing approvals, and so entries in one list | 500 |
| Click IDs that were ended | no limit; they are kept for good |

## The lender

### The statement

The lender asks for a pass with a short statement: a JWT signed with its Ed25519 key.

| Part | Content |
| --- | --- |
| header `alg` | `EdDSA` (or `Ed25519`) |
| `iss`, `sub` | the `client_id` |
| `aud` | the `audience`, as one string, exactly |
| `exp` | the end of the statement, in seconds: **5 minutes ahead** of the lender's clock |
| `jti` | a new random value for each statement |

`iat` is allowed. Do not send `nbf`. A statement works once.

Dalan refuses a statement that has ended by its own clock, or that ends more than 15 minutes ahead. So two computers whose clocks differ by up to 4 minutes either way work.

### The two requests

The app passes on these two paths and nothing else. Set `Host` to the host of this Dalan's public URL (`127.0.0.1:PORT` for a Dalan on this computer only). Send no `Origin`, `Forwarded` or `X-Forwarded-*` header. No response is a long-lived stream: every request gets one answer.

**A pass:** `POST <token_path>`, `Content-Type: application/x-www-form-urlencoded`:

```
grant_type=client_credentials
client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer
client_assertion=<the statement>
```

Send no `scope` and no `resource`: a request that carries one is refused with status 400. The answer is `{"access_token":"...","expires_in":600,"token_type":"Bearer"}`. There is no refresh token: the lender signs again. A new pass belongs to the same approval, so a running job goes on across passes and across a restart of Dalan.

A refusal is an OAuth error (`error`, `error_description`). Two refusals also carry a fixed word in `dalan_error`:

| Status | `dalan_error` | Meaning |
| --- | --- | --- |
| 503 | `list_not_sent` | Dalan has no list of standing approvals yet. Try again in a few seconds. |
| 401 | `clock_off` | The statement has ended, or ends too far ahead. `statement_ends_in_seconds` says when it ends by Dalan's clock (negative: in the past). |
| 401 | (none) | Anything else: an unknown or ended client, another key, another address, a statement used before. |

**Work:** `POST <work_path>`, `Authorization: Bearer <pass>`, at most 1 MiB. This is Dalan's MCP server, as every worker uses it: pass the MCP client's request headers (`Content-Type`, `Accept`, `Mcp-Session-Id`, `MCP-Protocol-Version` and its other `Mcp-*` headers), and pass back `Content-Type`, `Mcp-Session-Id` and `WWW-Authenticate`. `DELETE <work_path>` with `Mcp-Session-Id` ends an MCP session. A pass cannot open a listener (`subscriptions/listen`) or ask for events (`events/subscribe`).

A pass lasts 10 minutes and opens the jobs sent to that one worker name, and nothing else. Status 401 means: get a new pass. If a new pass is refused with 401 and no `dalan_error`, the approval has ended. That holds for a request made as above with a new statement: a wrong key, `aud` or address gets the same answer while the approval stands.

### When the borrower stops a job

A lender holds one job at a time, unless `limits.json` on this computer allows more.

When the borrower stops a job that the lender has taken (`dalan cancel`, or the tool that cancels), the lender's place is free at once. The next job can go to the same lender, and the app does nothing for that. The lender's computer may still be working for a moment. Its next progress note or result for the stopped job is refused, and nothing that it sends afterwards for that job counts.

This always holds for a lender as a click makes it. It does not hold when the owner of this computer has since given that lender, or that job, a tool that changes something or runs a command, or when the job asked the lender to push to a repository (which the owner must allow first). A job stopped then keeps the lender's place, because its run may still be acting, and the next job waits. Waiting does not free the place, and neither does taking the tool back or a new click for the same worker name. The owner frees it with `dalan retire`, which is off until the owner turns it on (`dalan retire --help`).

## What the app must guarantee

Dalan cannot see these.

- Only the click handler in the app's window writes an `approve` to the line. It is an action of a person. No agent tool, command or phone action of the app reaches it, also not one that takes `confirm: true`. Test every one of them.
- The key comes from the member list that the circle's owner signed, never from the circle's computer.
- The app passes a lender's request to Dalan only when the key at the other end of the encrypted connection is the key of that approval. Without this, a dishonest borrower could get a lender to sign for another borrower's Dalan and use that statement there.
- The app passes on only the two paths above.
- The signed member list has a number that only rises and an end date of 14 days, renewed daily. From day 3 without renewal the owner sees a line that says so.
- Traffic between the two computers is encrypted end to end (TLS 1.3 with their Ed25519 keys). Without that, the computer in the middle could read a pass and use it for up to 10 minutes.

## What this does not stop

A program that runs as you on your own computer. It can already read your files and Dalan's, click in the window or change the database. It can also stop Dalan and start it again with a line of its own, and approve over that line. The promise is about tools: an agent that acts only through the app's tools or Dalan's cannot accept anyone. An agent that can run any command as you is such a program.
