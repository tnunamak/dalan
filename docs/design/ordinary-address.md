# The ordinary address

A person connects an agent by giving it one address, `https://HOST/mcp`. They can paste it into a chat, because it holds no secret. This page says what protects that address, and what its owner must know.

## Why there are two addresses

Dalan's private address, `https://HOST/<secret>/mcp`, can be used only by somebody who knows it. That keeps strangers from even reaching the sign-in. But some agents take an address only as a chat message, and a secret does not belong in a chat.

The ordinary address needs no secret. Both addresses lead to the same workers and the same record of approvals. Connections made at the private address stay there and need no new sign-in.

## What takes the place of the secret path

| The secret path kept strangers from | At the ordinary address |
| --- | --- |
| finding the sign-in | It is public, as at other hosted MCP servers. It answers 404 until the owner first runs `dalan connect --worker NAME`. An update never turns it on. |
| registering an app or starting a sign-in | Both are refused, and store nothing but a line in the request log, unless the owner opened a window with that command. A window lasts ten minutes at most and closes as soon as the worker is connected. |
| reading or sending anything | Every call needs a token. A token exists only after the owner approved that one sign-in. |
| asking the owner for approval | The owner is never shown a stranger's sign-in. The owner types the code from the page in their own browser, and Dalan shows that sign-in only: which app, which address it returns to, which worker it becomes, what it may read. |
| using up space or places | One window takes 30 registrations and 30 open sign-ins, and an hour takes at most 20 times that for the whole service. A registration is at most 8 KiB. Unused ones are deleted after a day, or earlier when places run short. The request log has a fixed size. |
| learning the private address | The ordinary address has its own sign-in server name, its own documents and its own tokens. None of its answers holds the private path. A test looks for it in the answers of whole connections and of the main refusals. |

**The code.** It has 8 characters from 32, so 40 bits, for at most 30 open sign-ins and ten minutes. It is no password: the public side never accepts one. It is looked up only on the owner's local socket, which needs the operator key. A stranger who guesses a code gains nothing.

**Tokens.** They are random, stored encrypted, and bound to one address, one app and one worker. A token or a code that comes to the sign-in of the other address is refused there and stays good at its own, so a client that took the wrong one after a network error keeps its connection. An access token lasts an hour. A used refresh token is replaced; for five minutes the one before it still gets an access token and the current refresh token, for an app that runs twice. A sign-in ends after 30 days without use, and after 90 days in any case. Who steals a token can use it until then or until you revoke the connection. PKCE with S256 is required, and the return address must be exactly the one that the app registered; only the port of an app on the same computer may differ.

**One worker, one sign-in.** Each connection has its own grant. `dalan connect revoke NAME` ends one and leaves the others. A second account of the same product is a second worker with its own name. Without `--replace`, Dalan refuses a new sign-in for a connected worker.

## What remains

- **A stranger can take the places of a window.** Somebody who watches the address can fill the 30 registrations in the minutes when it is open. Then the person's own sign-in is refused. Nothing is read or approved, and the owner can use the private address, which counts apart.
- **A person can be tricked into using a stranger's page.** If somebody sends the owner a link to a sign-in that they did not start, while a window is open, and the owner types that page's code, the stranger's app becomes the worker. The same holds for every OAuth sign-in. The page and the command both show the app's return address, and the page says to use the code only for a sign-in that the person started.
- **The app's name proves nothing.** Dalan shows it as the app's own claim. Only the host of the return address is checked.
- **A new worker gets jobs.** A worker made by this command has no repository. But it can get jobs that name no worker. A new sign-in for an existing name also gets the jobs and the repositories of that name.
- **Places for apps are limited.** Dalan keeps 100 registered apps at most, and an app that ever had a connection keeps its place. After very many connections, new apps would be refused.
- **The address stays.** Once used, it goes on answering that Dalan is there, and whether it takes a sign-in now. It has no switch to turn it off. Many requests can also push old lines out of the request log.

## May an agent approve?

No, not at first: a person types the code in a terminal. An agent that runs `dalan connect --worker NAME` gets the address and the words for the person, and no code.

**What this protects, and what not.** These rules guide an agent that uses the commands as they are meant. They are no wall against a program that runs as the owner. Such a program can read the operator key, call the service directly, open a terminal of its own or change Dalan's files. So it could approve a sign-in, turn the setting below on, or take the place of a connected worker, whether the setting is on or off. That was so before this address existed. Run only agents that you trust with your user account.

The owner can allow more with `dalan connect agents on`, which asks a person at a terminal. Then an agent on the owner's computer may pass on the code that the person reads on the page and gives to it. This is for a person who is at their phone and not at the computer.

- At this address, Dalan never shows an agent a code. `dalan connect pending` gives only the number of open sign-ins at this address. So the code still comes from a person who sees the page.
- It works for a new worker at the ordinary address only: one that never had a connection and may use no repository. Dalan refuses it with `--replace`, for the private address, and for a worker whose connection was ended before.
- The connection is recorded as `approved_through: agent`, in `dalan connect list` and in the log.
- `dalan connect agents off` ends it at once. Connections made before stay until they are revoked.

What is lost: an agent that is itself misled could open a window, start a sign-in with an app of its own, read the code there and approve it. Then a worker is connected that the owner did not ask for. It has no repository and is in the list. If you added that worker before and never connected it, it also gets the jobs that wait for it.

## Why it is built this way

- The sign-in is the maintained `oidc-provider` library, as at the private address: a second instance with its own name over the same store. The code around it only limits it: windows, places, the page with the code, and repeated refreshes.
- Discovery follows the MCP authorization text: a 401 answer with `resource_metadata` (RFC 9728), then the server's metadata (RFC 8414). Linear, Sentry, Stripe and Notion connect agents in the same way: one public address, then sign-in in the browser.
- An app registers itself (RFC 7591). Client ID Metadata Documents, the newer way, would make Dalan load addresses that strangers choose. They can be added when an agent needs them.
- The typed code is the idea of the device flow (RFC 8628), turned round: the page shows the code and the owner's computer takes it. So the public side has no field in which to guess.
