# What the README must get across

This page is the standard for the README test. A question in `cases.json` has a right answer only if the answer follows from this page or from the guides it names. If the product changes, change this page first, then the questions, then the README.

## Goal

Your coding agent gets more done at once: it hands parts of your request to other AI agents in the cloud, and their finished work comes back to it. You ask for something normal. Your agent decides by itself what to hand out and goes on working.

**The opening works for somebody who has never heard the word "subagent".** The first line uses everyday words. A short example follows: one request, and what comes back. Only then may the page say "subagent", and the example explains it. For a reader who knows subagents, the point is that these are remote and are used in the same way as local ones.

## Who it is for

A person who works in a coding agent on projects that are on GitHub. They have, or can get, at least one more agent that can do jobs: in the cloud, or on their own computer.

## What it gives them

In this order. The first one is the main use, and the opening of the page belongs to it.

- **Hands-off delegation.** After the setup, nobody has to name Dalan, choose an agent or carry a message. A normal request is enough.
- **Whole features on your own GitHub repositories.** A remote subagent reads the repository, makes the change and runs the tests on its own machine. A patch comes back, or a draft pull request if you turn that on.
- **Several at once.** Separate parts of a request go to several remote subagents, while your agent does another part itself.
- **Their own machines and accounts.** A cloud agent does not use your computer's processor and memory. Each agent works under the account you have with it. No API key.
- **Any provider.** Any agent that speaks MCP can do jobs or send them.
- **Your own computer keeps the books.** Dalan runs there, has no server of its own, and is open source.

Lower down, as small examples and never as the opening: another model tries a bug or reviews a change; work goes on when one agent has reached its limit.

## What it is not

- Not a window that you copy text into, and not a person who carries messages between agents.
- Not a tool for the moment when something fails. A page that opens with failure, a second opinion or a limit has missed the point.
- Not tied to one provider. The headline and the first paragraph name none.
- Not Claude calling Claude as the main example. That it can do so stands in the table.
- Not a model, not a chat app and not a paid service.
- Not made or approved by the companies whose agents it connects.

## What a reader must know before they rely on it

Show what works and leave out the rest. The page does not write about testing or proof of Dalan, and doubt earns it no points. It warns only where somebody could lose data or money, or give access without knowing it, and it does that in one short part, "Where your code goes":

- What an agent reads goes to the company behind it.
- Remote subagents read only the repositories you allow.
- An agent that you let Dalan start on your own computer works with your rights.
- An address on the internet makes Dalan reachable for a cloud agent. Whoever runs a temporary address could read or change what passes.
- Nothing changes your files by itself. Your agent puts a change in, so read it like a pull request.

## What a reader must be able to do

Say after a few seconds what it is and when they would use it: every day, for normal requests. Decide whether they have what it needs. Type the first command. Get to the point where their coding agent hands out work by itself. Find the guide that connects an agent in the cloud, and the guide for the trial on an example project.
