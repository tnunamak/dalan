# Connect Muse or ChatGPT to Dalan

At the end of this page, Claude Code hands a failing test to Muse or ChatGPT, and the fix comes back into your terminal. If you have not tried Dalan yet, the [trial without an account](../README.md#quickstart) is easier and needs no public address.

> **What we have tried:** Muse and ChatGPT do jobs every day on the maintainer's [installed Dalan](whole-repositories.md). This short trial has not yet been done from start to finish with either of them, and on a Mac only with a stand-in for the agent. If a step looks different for you, [tell us](https://github.com/tnunamak/dalan/issues/new/choose).

You need:

- Claude Code
- Muse, which Meta doesn't offer everywhere yet, or a ChatGPT account where you can add a custom MCP server, which connects it to outside tools. It works with our personal plan. OpenAI's [help page](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) names only Business, for owners and admins, and Enterprise and Edu, if your admin allows it. So look first: if ChatGPT in your browser shows **Plugins → + → Add custom MCP server**, you can go on.

The trial uses a free temporary web address from an outside service, and in most cases that service could read or change what passes through it. So send it only the example that Dalan brings along, or a project without secrets. Dalan names the service and says this before you agree.

## 1. Start Dalan

It says who can read the temporary address and how to close it, and asks `Use this route?` Type `y` and wait for the private link, or for an error that says what to do. An agent gets in only with this link and after you approve its code. Leave this terminal open.

```sh
npx @tnunamak/dalan try --public --home ~/dalan-trial
```

## 2. Add the link to Muse or ChatGPT

- **In Muse,** ask in a chat: "Create a custom connector for a remote MCP server, with OAuth. Name it Dalan Trial. Ask me for the URL in a form." Put the link in the form, not in the chat. Tell Muse that you are done, then press Connect on the card.
- **In ChatGPT,** in a browser: open [Plugins](https://chatgpt.com/plugins), then **+ → Add custom MCP server**. Accept the warning and choose **Create as a plugin**. Name it `Dalan Trial`, paste the link, and choose OAuth if you are asked how to sign in.

**Compare the codes.** Muse or ChatGPT opens a page in your browser with a code, and your terminal shows one too. If the two are the same, type `y` in the terminal. If they differ, type `n` and start the sign-in again.

**Do the test job.** The terminal now prints a message. Paste it into a new chat with Muse or ChatGPT; in ChatGPT, first type `@` and choose Dalan Trial. If the agent asks whether it may use Dalan, allow it. Its report appears in the terminal; type `y` to accept it. The two are now connected.

## 3. Ask from Claude Code

Open a second terminal. The trial has put a small example shop in its folder. In a new trial, two of its three tests fail. Start Claude Code with Dalan there:

```sh
cd ~/dalan-trial/example
claude mcp add dalan --env DALAN_HOME="$HOME/dalan-trial" -- npx -y @tnunamak/dalan mcp
claude
```

Then say this, or ChatGPT instead of Muse:

> npm test fails. Have Muse fix it with Dalan.

Claude Code collects the files itself. If Claude Code is set to ask before it uses a tool, it asks about four times for one job (counted with version 2.1.358). The question for "Submit a job" shows the text that goes out.

When Claude Code has sent the job and waits, go back to the chat with Muse or ChatGPT and say:

> Take the next Dalan job.

The fix arrives in Claude Code, which puts it in and runs the tests. To look at it first, add to your request: "Show me the fix before you put it in." In our [recorded run](demo.md), Muse needed 84 seconds; yours can take longer. If Muse hands the job back, send it again.

## Use it in a project of your own

Keep code with secrets out of this trial. Run the `claude mcp add` line in its folder first, and pick a small problem: your request and the files that Claude Code adds must fit in 16 KB. For a second opinion, ask: "Have Muse review my uncommitted change with Dalan. Send the diff as text."

## Stop

Press Ctrl-C in the first terminal and wait for `Public route removed`. If it does not say that, keep the folder and run the command of step 1 again, which tries to close the address. The trial also ends by itself after three hours. An address that you saved with `dalan setup` stays and has no time limit.

In each folder where you added Dalan, run `claude mcp remove dalan --scope local`. Once the address is closed, delete `~/dalan-trial`, and remove Dalan Trial from Muse or ChatGPT. To try again later, do all of that first: a temporary link is new each time.

To keep Dalan, and let the other agent work on whole repositories, [install it](whole-repositories.md).
