# What the README must get across

This page is the standard for the README test. A question in `cases.json` has a right answer only if the answer follows from this page or from the guides it names. If the product changes, change this page first, then the questions, then the README.

## Goal

The AI agents a person already has can work for each other. You stay in the agent you like, and a different one, often from another company, does a job for it.

## Who it is for

A person who works in a coding agent such as Claude Code or Codex CLI, and who also has another agent, such as Muse or ChatGPT, under their own account.

## What it gives them

- **Uses they did not have before.** An agent that lives in a chat window or in the cloud gets a job from your coding agent, and its result comes back to where you work. No copying between windows.
- **A different pair of eyes.** Another model tries the bug that yours has failed on, or reviews the change before you merge it.
- **Work goes on when one agent has reached its limit.** You can send the job yourself from a terminal.
- **Your own accounts.** Each agent works under the account you have with it. No API key.
- **Your own computer.** Dalan runs there, has no server of its own, and is open source.

## What it is not

- Not a better way to start copies of the same agent. Claude Code already starts its own sub-agents; Dalan is for the agent that Claude Code cannot start.
- Not Claude calling Claude. The first example on the page must show a different agent.
- Not a model, not a chat app, not a paid service, and not more quota for the agent you already use.
- Not made or approved by Meta, OpenAI or Anthropic.

## What a reader must know before they rely on it

Show what works and leave out the rest. The page does not write about testing or proof, and doubt earns it no points. It warns only where somebody could lose data or money, or give access without knowing it: one sentence, at that step.

- Dalan cannot start Muse or ChatGPT. Somebody tells them to take a job, or sets Muse up once to look for jobs.
- What an agent reads goes to the company behind it.
- An agent in the cloud reaches your computer through a web address. With the temporary one, an outside service sits in between and could read or change what passes.
- The computer must stay on and online.
- ChatGPT works with a personal plan.

## What a reader must be able to do

Say after a few seconds what it is and when they would use it. Decide whether they have what it needs. Type the first command. Reach the first result on the example project. Know where the files went, and how to remove everything.
