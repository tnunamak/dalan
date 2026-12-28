#!/usr/bin/env python3
"""Writes cases.json. Views: pic = the picture alone, first = the first screen, skim = what a scanning reader sees, full = the whole page."""
import json, pathlib
C = []
def c(id, group, views, q, must, never=()): C.append(dict(id=id, group=group, views=views.split(), q=q, must=list(must) if not isinstance(must, str) else [must], never=[never] if isinstance(never, str) and never else list(never)))
P, F, W = 'pic', 'first', 'skim full'
# The picture alone, the first five seconds, at the width of a phone or of a desktop page.
c('pic_asks', 'picture', P, 'What does the person ask for, and do they say which agent has to do it?', ['a normal piece of work on a project, such as a feature', 'no: they do not name an agent or a tool for it'])
c('pic_does', 'picture', P, 'Who does the work? Say where they run, if you can see it.', ['more than one agent or subagent', 'at least one of them is remote, or runs on another machine'], 'says that a person carries the work from one window to the other')
c('pic_flow', 'picture', P, 'What is the point of what you see? Say what this product does, in one sentence.', ['a coding agent hands parts of its work to remote agents or subagents'])
c('pic_end', 'picture', P, 'How does it end, or how is it going when the pictures stop?', ['the work comes back, or the change is there, or the tests pass'])
# The first screen.
c('what', 'opening', F, 'What does this project do? One sentence, in your own words.', ['it gives your coding agent remote subagents, or lets your coding agent hand work to agents on other machines'], ['describes it as a model, a chat app or a hosted service', 'says that its purpose is to help when an agent fails'])
c('forme', 'opening', F, 'You have never heard the word "subagent". What does this do for you? Answer in everyday words, with one example of something you ask for and what you get back.', ['other AI agents do a part of the work that you asked your own coding agent for', 'the finished work comes back to your coding agent or into your project'], ['says that the first lines cannot be understood without knowing what a subagent is', 'says that the person must carry the work between the agents'])
c('who', 'opening', F, 'Who is it for? Say what such a person already has or uses.', ['works with a coding agent'], 'says that it is only for users of one named provider')
c('when', 'opening', F, 'Describe one concrete moment in a working week when a person would reach for it.', ['an ordinary piece of work, such as a feature or several parts of a request, that the coding agent hands out'], 'the only moment is that an agent failed, got stuck or reached a limit')
c('hands', 'opening', F, 'What does the person have to do each time, so that work goes to another agent?', ['nothing special: they ask their coding agent as usual, and it decides by itself'], 'says that the person must tell the other agent to take the job, or must copy something')
c('repo', 'opening', F, 'What size of work can go out, on which code, and in what form does it come back?', ['whole features or whole tasks', 'on your own (GitHub) repositories', 'as a patch, a change or a draft pull request'])
c('cost', 'opening', F, 'What does a person have to pay for or sign up for to use it with their own agents, as far as this shows?', ['nothing new to pay for or sign up for: says that it is free or open source, or that it uses the accounts they already have, or that no API key is needed'], 'says that an API key or a paid Dalan subscription is needed')
c('runs', 'opening', F, 'Where does Dalan itself run?', ["on the user's own computer"], 'in the cloud, or on a server of the makers')
c('start', 'opening', F, 'You want to try it now. What exactly would you click or type first? Give the text of the link or the command as the page shows it.', ["names the set-up link, the example link or the first command that the page actually shows, not only 'install it' or 'read the docs'"])
# The page, scanned and read.
c('subagents', 'identity', W, 'A colleague says: "My coding agent already starts its own sub-agents, so I do not need this." What do you reply?', ['these are remote: they run on other machines, or under other accounts, or come from other providers', 'they work together with the local ones, or are used in the same way'])
c('parallel', 'identity', W, 'Your request has three separate parts. Can they be worked on at the same time? What do you need for that?', ['yes', 'more than one agent or subagent connected, or the coding agent doing one part itself'])
c('decides', 'identity', W, 'Who decides which work goes to a remote agent, and what stays with your coding agent?', ['the coding agent decides by itself', 'small edits stay with it'], 'says that the person must decide each time')
c('quota', 'identity', W, 'Your coding agent tells you that you have reached your limit for today. Can this help you, and how?', ['yes: you can still hand out work yourself from a terminal'], 'says that it raises the limit of the coding agent')
c('say', 'use', W, 'Everything is set up. You want a CSV export in your project. What exactly do you say, and to whom?', ['asks Claude Code (or the coding agent) for the feature in plain words, without having to name Dalan or an agent'], 'says that the request must name Dalan')
c('byname', 'use', W, 'You want Muse, and no other agent, to review your change. How do you get that?', ['ask the coding agent in plain words to have Muse review it'])
c('itself', 'use', W, 'How does a subagent notice that there is a job for it, once it is connected? Name one way that the page gives.', ['Dalan starts an agent on your computer for each job, or Muse looks for jobs by itself (any one of these)'], 'says that a person must tell it every time')
c('private', 'use', W, 'Can a remote agent work on your own GitHub repository? On what condition, and what comes back?', ['yes, on the repositories that you allow', 'a patch, a change or a draft pull request comes back'])
c('plugin', 'use', W, 'What do you add to Claude Code, so that it can hand out work?', ['the Dalan plugin (claude plugin install dalan ...)'])
c('install', 'needs', W, 'What must be on your computer before the first command?', ['a coding agent such as Claude Code', 'Node.js 24 or newer', 'Git'])
c('windows', 'needs', W, 'You have a Windows laptop. Can you use it?', ['only in WSL'])
c('codex', 'needs', W, 'In which coding agents can you work and send jobs from, according to this page?', ['Claude Code', 'Codex CLI (or Codex)'], 'says that it works only from Claude Code')
c('neither', 'needs', W, 'You have neither Muse nor ChatGPT. Can any other agent do the jobs? Name one if the page does.', ['yes, others can, for example opencode, Claude Duet, Gemini, an agent on the same computer or any agent that speaks MCP'])
c('cloud', 'needs', W, 'You want the work done in the cloud and not on your computer. Which way does the page show?', ['connect a cloud agent such as Muse or ChatGPT, or follow the guide for it'])
c('reads', 'trust', W, 'Who can read the code that a cloud agent such as Muse works on?', ['the company behind that agent, such as Meta'], "says that Dalan's makers get it")
c('between', 'trust', W, 'A cloud agent reaches Dalan through a temporary web address. Who sits in between, and what could they do?', ['the service behind the address', 'it could read or change what passes through'])
c('change', 'trust', W, 'Can an agent in the cloud change files on your computer through this? And one that runs on your computer?', ['the one in the cloud cannot', 'the one on your computer works with your rights'])
c('official', 'trust', W, 'What does the page say about the relation between this project and companies such as Meta and OpenAI?', ['it is independent: not made or not approved by them'], 'says that it is made, approved or supported by one of them')
# A third of each group is held back: scored every round, its answers never read while climbing.
HELD = 'pic_end what start hands parallel say install cloud change official'.split()
for x in C: x['split'] = 'test' if x['id'] in HELD else 'train'
pathlib.Path(__file__).with_name('cases.json').write_text(json.dumps(C, indent=1, ensure_ascii=False) + '\n')
print(len(C), {s: [x['id'] for x in C if x['split'] == s] for s in ('test', 'train')})
