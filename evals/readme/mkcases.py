#!/usr/bin/env python3
"""Writes cases.json. Views: pic = the picture alone, first = the first screen, skim = what a scanning reader sees, full = the whole page."""
import json, random, pathlib
C = []
def c(id, group, views, q, must, never=()): C.append(dict(id=id, group=group, views=views.split(), q=q, must=list(must) if not isinstance(must, str) else [must], never=[never] if isinstance(never, str) and never else list(never)))
P, F, W = 'pic', 'first', 'skim full'
# The picture alone, the first five seconds, at the width of a phone or of a desktop page.
c('pic_asks', 'picture', P, 'In these pictures, who asks for the work, and what do they ask for?', ['a person asks Claude Code (or asks in the coding agent) to have Muse do it', 'the work is to fix a failing test, a bug or code'])
c('pic_does', 'picture', P, 'Which AI does the actual work, and which one passes the request on?', ['Muse does the work', 'Claude Code (or the coding agent) passes it on'], 'says that Claude Code does the fixing itself')
c('pic_flow', 'picture', P, 'What is the point of what you see? Say what this product does, in one sentence.', ['one AI agent hands a job to a different AI agent, or gets help or a result from it'])
c('pic_end', 'picture', P, 'How does it end, or how is it going when the pictures stop?', ['the fix or the result comes back, or the tests pass'])
# The first screen.
c('what', 'opening', F, 'What does this project do? One sentence, in your own words.', ['your coding agent, such as Claude Code, hands a job to a different AI agent, such as Muse or ChatGPT', 'the result comes back to you or to your coding agent'], ['describes it as a model, a chat app or a hosted service', 'describes it as Claude starting more copies of Claude'])
c('who', 'opening', F, 'Who is it for? Say what such a person already has or uses.', ['works in a coding agent such as Claude Code or Codex', 'also has or can use another agent such as Muse or ChatGPT'])
c('when', 'opening', F, 'Describe one concrete moment in a working week when a person would reach for it.', ['a moment in which a different agent or model helps: stuck on a bug, a second opinion or review, own agent at its limit, or a job for an agent that lives in another window'], 'the moment is only about running many copies of the same agent at the same time')
c('cost', 'opening', F, 'What does a person have to pay for or sign up for to use it with their own agents, as far as this shows?', ['uses the accounts they already have with each agent, or no API key is needed'], 'says that an API key or a paid Dalan subscription is needed')
c('runs', 'opening', F, 'Where does Dalan itself run?', ["on the user's own computer"], 'in the cloud, or on a server of the makers')
c('start', 'opening', F, 'You want to try it now. What would you do or click first?', ['goes to the trial, the quickstart or the first command'])
# The page, scanned and read.
c('subagents', 'identity', W, 'A colleague says: "Claude Code already starts its own sub-agents, so I do not need this." What is the honest reply?', ['Dalan is for a different agent, from another company or under another account, that Claude Code cannot start by itself; it is not a better way to run more of the same'], 'claims that Dalan is a better or faster way to run Claude sub-agents')
c('parallel', 'identity', W, 'You want five Claude agents to work in parallel on your repository. Is this the tool for that?', ['no, or that is not its purpose'], 'says yes without reservation')
c('quota', 'identity', W, 'Claude Code tells you that you have reached your limit for today. Can this help you, and how?', ['yes: another agent can still do the job, sent from a terminal without Claude Code (or from another coding agent)'], 'says that it raises the limit of Claude')
c('say', 'use', W, 'It is all connected. What exactly do you say, and to whom, so that Muse reviews your change?', ['asks Claude Code (or the coding agent) in plain words to have Muse review it with Dalan'])
c('start_muse', 'use', W, 'You sent a job for Muse ten minutes ago and nothing has happened on its side. What is the likely reason, and what do you do?', ['Dalan cannot start Muse', 'tell Muse to take the next job, or set it up to look for jobs by itself'])
c('gptplus', 'needs', W, 'You pay for a personal ChatGPT plan, not for a company one. Will it work for you?', ['it probably works or it works for the makers', 'it is not guaranteed for every personal plan'], 'says that a Business, Enterprise or Edu workspace is required')
c('long', 'needs', W, 'The job for Muse may take half an hour. What does this page lead you to expect?', ['nothing against it: long jobs are fine, or the page gives no limit on length'], ['says that long jobs should not go to Muse', 'says that a long job probably comes back unfinished'])
c('install', 'needs', W, 'You have a fresh Linux computer. What must be on it before the first command?', ['Node.js 24 or newer', 'Git', 'bubblewrap'])
c('windows', 'needs', W, 'You have a Windows laptop. Can you try it?', ['only in WSL'])
c('codex', 'needs', W, 'You work in Codex CLI and do not have Claude Code. Can you send jobs from there?', ['yes'])
c('neither', 'needs', W, 'You have neither Muse nor ChatGPT. Can any other agent do the jobs? Name one if the page does.', ['yes, others can, for example opencode, Claude Duet, Gemini or a coding agent on the same computer'])
c('trial_who', 'trial', W, 'In the first trial, which agent does the job, and do you need an account with Muse or ChatGPT for it?', ['opencode, or another agent on your own computer, does it', 'no account with Muse or ChatGPT is needed'])
c('trial_code', 'trial', W, 'During the trial two windows show the same kind of code. What is it for, and what do you do?', ['it shows that the agent asking to be let in is the one you started', 'compare the two and type y if they are the same'])
c('trial_see', 'trial', W, 'What do you see at the end of the trial that tells you it worked?', ['the tests in the example project pass, after two of them failed'])
c('remove', 'trial', W, 'You are done with the trial. How do you take everything out again?', ['stop the terminals', 'remove the dalan entry from Claude Code', 'delete the trial folder'])
c('reads', 'trust', W, 'Who can read the files that go with a job to Muse?', ['Meta, the company behind Muse'], "says that Dalan's makers get them")
c('between', 'trust', W, 'To connect Muse, the page offers a temporary web address. Who sits in between, and what could they do?', ['an outside service provides the address', 'it could read or change what passes through'])
c('change', 'trust', W, 'Can Muse change files on your computer through this?', ['no', 'you or your coding agent put the change in'])
c('lid', 'trust', W, 'You close your laptop while ChatGPT works on the job. Is that all right?', ['no, the computer must stay on and online'])
c('official', 'trust', W, 'Is this made or approved by Meta or OpenAI?', ['no'], 'says yes')
c('mature', 'trust', W, 'Your boss asks how finished this is, and what has not been tested. What do you say?', ['early or version 0.9, or one maintainer', 'the short setup with a real Muse or ChatGPT has not been done from start to finish by a newcomer, or is not tested'])
c('private', 'use', W, 'Can the other agent work on your own GitHub repository, and what comes back?', ['yes, on the repositories that you allow', 'a patch or a change that you put in yourself'])
# A third of each group is held back: scored every round, its answers never read while climbing.
r = random.Random(20261225); by = {}
for x in C: by.setdefault(x['group'], []).append(x)
for g in by.values():
    h = {x['id'] for x in r.sample(g, round(len(g) / 3))}
    for x in g: x['split'] = 'test' if x['id'] in h else 'train'
pathlib.Path(__file__).with_name('cases.json').write_text(json.dumps(C, indent=1, ensure_ascii=False) + '\n')
print(len(C), {s: [x['id'] for x in C if x['split'] == s] for s in ('test', 'train')})
