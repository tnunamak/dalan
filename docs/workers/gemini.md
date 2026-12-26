# Gemini as a worker

Gemini can be a Dalan worker through Gemini CLI, which connects to remote MCP servers and signs in with OAuth. Dalan has not yet run a qualified end-to-end job with Gemini, so treat this page as a starting recipe and check each step's result.

## Gemini CLI

Gemini CLI runs on a computer you control, so it can be a worker on the bridge computer (no public address needed) or on another computer (the bridge needs a public HTTPS address).

1. Open a pairing window and allow Gemini CLI's callback. Gemini CLI listens on `localhost` for the sign-in callback, at the path `/oauth/callback`:

   ```sh
   dalan connect allow-callback 'http://localhost/oauth/callback'
   dalan connect start --worker gemini
   ```

2. Add the bridge to Gemini CLI's `settings.json` (`~/.gemini/settings.json` for every project). Use the full private connector URL; it ends in `/mcp`:

   ```json
   { "mcpServers": { "gemini": { "httpUrl": "CONNECTOR_URL" } } }
   ```

3. In Gemini CLI, run `/mcp auth gemini`. It opens the Dalan sign-in page.
4. On the bridge computer, compare the code and the redirect, then approve with the redirect that `pending` shows:

   ```sh
   dalan connect pending
   dalan connect approve CODE --worker gemini --confirm-redirect REDIRECT
   ```

5. Give it a job. Submit with `--worker gemini`, then in Gemini CLI ask it to use only the `gemini` server to claim that request ID, report progress and finish.

To run Gemini CLI as a worker without a person, run it on a schedule with the standing prompt from `dalan worker prompt gemini`. See [self-hosted workers](self-hosted.md#run-it-without-a-person).

## The Gemini app

In the web app, Gemini lets an adult in the US with a personal Google account add a custom app by its MCP server address, in English and with History on ([Google's help](https://support.google.com/gemini/answer/17209137?hl=en), read on December 25, 2026). The [general steps](README.md#connect-any-worker) then apply. A hosted chat acts only when you message it, as with [Claude](claude-chat.md). Dalan has not tested the Gemini app.

## Gemini as a requester

To have Gemini CLI send work instead, see [requester clients](../clients/README.md).
