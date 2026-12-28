#!/usr/bin/env python3
"""Prove Dalan's main user journeys through the real command, on throwaway data."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest.mock
import uuid

import github
import situations
from stand_in import Agent, Bridge, terminal

ROOT=Path(__file__).resolve().parents[4]
WORKER=Path(__file__).with_name("worker.mjs")
FIRST_REPORT="bridge first report"    # what worker.mjs says about a job without a word
DEMO="dalan-demo/hello"    # the trial brings it along, so Dalan never asks GitHub for it
OTHER="dalan-demo/second"  # Dalan must ask GitHub for this one, and in this run nobody is signed in there


class Blocked(Exception): pass
class Failed(Exception): pass


NPM_NETWORK_CODES={"ETIMEDOUT","ENOTFOUND","ECONNRESET","EAI_AGAIN","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH",
                   "ECONNECTIONTIMEOUT","EIDLETIMEOUT","ERESPONSETIMEOUT","ETRANSFERTIMEOUT"}
PROXY_NAMES={"http_proxy","https_proxy","no_proxy","npm_config_proxy","npm_config_http_proxy","npm_config_https_proxy","npm_config_noproxy"}


def proxy_env(env):
    """How this computer reaches the network. Only npm gets it: a journey itself talks to nobody outside."""
    return {name:value for name,value in env.items() if name.lower() in PROXY_NAMES and value}


def npm_network_code(output):
    # Only npm's terminal error code, not a mention in a package's output.
    codes=re.findall(r"(?m)^npm (?:ERR!|error) code ([A-Z][A-Z0-9_]*)\s*$",output)
    return codes[-1] if codes and codes[-1] in NPM_NETWORK_CODES else None


def healthy_status(text):
    try:status=json.loads(text)
    except json.JSONDecodeError:return re.search(r"(?m)^Healthy\b",text) is not None
    if not isinstance(status,dict):return False
    # The tool for agents puts its judgement under "verdict", the command puts it on top.
    told=status.get("verdict") if isinstance(status.get("verdict"),dict) else status
    return told.get("healthy") is True


def claim(name, condition, expected, saw):
    print(f"PASS {name}" if condition else f"FAIL {name}: expected {expected}; saw {saw}",flush=True)
    if not condition: raise Failed(name)


def claims(rows):
    """Judge every row before the journey ends, so that one missing fact doesn't hide the next."""
    bad=[]
    for row in rows:
        try:claim(*row)
        except Failed as err:bad.append(str(err))
    if bad:raise Failed(f"{len(bad)} of the claims above, the first {bad[0]}")


def says(name,text,*facts):
    """What a person or an agent must be able to read there, whatever the wording around it."""
    missing=[f for f in facts if str(f).lower() not in text.lower()]
    return name,not missing,"it says "+", ".join(map(repr,facts)),f"no {', '.join(map(repr,missing))} in {text.strip()[-400:]!r}"


def broken_words(text):return re.findall(r"undefined|\bNaN\b|\[object Object\]|Invalid Date|\bnull\b",text)


def matching_code(runner,trial):
    # src/worker-run.mjs:415 and src/try.mjs:274,889: match exact codes, not client name.
    one=re.findall(r"Code ([A-Za-z0-9-]+)\. Answer y",runner)
    two=re.findall(r"(?m)^code\s+([A-Za-z0-9-]+)\s*$",trial)
    if len(set(one))==1 and len(set(two))==1 and one[-1]==two[-1]:
        return one[-1]
    return None


def exact_report(row,id,word):
    return (row.get("request_id")==id and row.get("status")=="finished"
            and row.get("report",{}).get("outcome")=="completed"
            and str(row.get("report",{}).get("result","")).strip()=="Fixture report "+word)


def clean_owned(root,home):
    # Only an empty directory beneath this newly made root may become a home.
    return home.parent==root and not home.is_symlink() and home.is_dir() and not list(home.iterdir())


def reports_lost(db,done):
    """The jobs, each with the word of the round before, whose own report is not in this copy of the database."""
    kept={id:text for id,text in db.execute("SELECT request_id,result FROM reports")}
    before=[None,*(word for _,word in done)]
    return [id for (id,word),after in zip(done,before) if kept.get(id,"").strip()!="Fixture report "+word+(f" after {after}" if after else "")]


def exact_file(directory,word,env=None):
    # Also new, staged and ignored files: a file that nobody asked for is a change too.
    p=subprocess.run(["git","-C",str(directory),"status","--porcelain","--untracked-files=all","--ignored=matching"],env=env,capture_output=True,text=True,check=True)
    return p.stdout in (" M README.md\n","M  README.md\n") and (directory/"README.md").read_text()==word+"\n"


def stop(p):
    """End one process of this run and what it started. Its group is its own, also after the first process has ended."""
    def running():
        # Linux gives a number to nobody else while a group still uses it. So a process that has it now is a stranger.
        if p.poll() is not None and Path(f"/proc/{p.pid}").exists():return False
        try:os.killpg(p.pid,0);return True
        except ProcessLookupError:return False
    for sign,seconds in ((signal.SIGINT,15),(signal.SIGTERM,10),(signal.SIGKILL,10)):
        if not running():return
        try:os.killpg(p.pid,sign)
        except ProcessLookupError:return
        end=time.monotonic()+seconds
        while running() and time.monotonic()<end:time.sleep(.05)
    if running():raise Blocked("a process of this run did not end")


class Run:
    def __init__(self,root,evidence):
        self.root,self.evidence=root,evidence
        self.home=root/"home";self.home.mkdir(mode=0o700)
        if not clean_owned(root,self.home):raise Blocked("fresh home not owned")
        self.trial=root/"trial";self.trial.mkdir(mode=0o700)
        if not clean_owned(root,self.trial):raise Blocked("fresh trial home not owned")
        for n in ("tmp","cache","config","state","data"):(self.home/n).mkdir()
        node=shutil.which("node");npm=shutil.which("npm")
        if not node or not npm or not shutil.which("git") or not shutil.which("python3"):
            raise Blocked("Node 24/npm, Git and Python required")
        self.env={"HOME":str(self.home),"PATH":str(Path(node).parent)+":"+str(Path(shutil.which("python3")).parent)+":/usr/bin:/bin",
                  "TMPDIR":str(self.home/"tmp"),"npm_config_cache":str(self.home/"cache"),
                  "DALAN_HOME":str(self.trial),"GIT_CONFIG_GLOBAL":str(self.home/"gitconfig"),"GIT_CONFIG_NOSYSTEM":"1",
                  "LANG":"C.UTF-8","TZ":"UTC",
                  **{"XDG_"+n.upper()+"_HOME":str(self.home/n) for n in ("config","state","data","cache")}}
        self.procs=[];self.agents=[];self.logs={};self.count=0
        # The practice repository isn't on GitHub. Git reads this run's own copy in its place, and no other repository.
        self.hub=root/"hub"
        (self.home/"gitconfig").write_text(f'[url "file://{self.hub}/"]\n\tinsteadOf = https://github.com/\n')
        self.npm=npm;self.port=None
        self.home_before_install=files_in(self.home)
        self.checkout=self.install(self.pack(ROOT,"checkout"),"checkout")
        self.cli=self.checkout

    def pack(self,source,name):
        out=self.root/("pack-"+name);out.mkdir()
        self.npm_call("pack",*([] if source==ROOT else [source]),"--pack-destination",str(out),cwd=ROOT if source==ROOT else self.root,network=source!=ROOT)
        packs=list(out.glob("*.tgz"))
        if len(packs)!=1:raise Blocked("expected exactly one package of "+name)
        return packs[0]

    def install(self,package,name):
        to=self.root/("installed-"+name)
        self.npm_call("install","--ignore-scripts","--prefix",str(to),str(package),network=True)
        cli=str(to/"node_modules/.bin/dalan");self.call(cli,"--version")
        return cli

    def npm_call(self,*args,cwd=None,network,timeout=180):
        # Install has no package lifecycle scripts and still fetches dependencies;
        # packing the local checkout is not a registry fetch.
        try:
            code,output=self.call(self.npm,*args,cwd=cwd,timeout=timeout,expected=None,env={**proxy_env(os.environ),**self.env})
        except subprocess.TimeoutExpired:
            if network:raise Blocked(f"npm {args[0]} did not finish within {timeout}s. A slow network and Dalan's own package can both cause this; a time-out cannot tell which") from None
            raise
        if code:
            reason=npm_network_code(output) if network else None
            if reason:raise Blocked(f"npm {args[0]} network error {reason}")
            raise Failed(f"npm {args[0]} exit {code}")

    def call(self,*args,cwd=None,timeout=40,expected=0,env=None):
        self.count+=1
        p=subprocess.run(args,cwd=cwd or self.root,env=env or self.env,text=True,capture_output=True,timeout=timeout)
        # Logs of local synthetic trial can contain generated connection credentials; do not retain them.
        safe=lambda s:re.sub(r'(?i)(?:Bearer\s+|(?:code|token|secret|key)"?[=: ]+"?)[A-Za-z0-9._-]{6,}',"[fixture-redacted]",s)
        # Pairing/status replies can carry resource URLs; preserve only the exit for connect commands.
        out = "[connection details withheld]" if len(args)>1 and args[1]=="connect" else safe(p.stdout)+"\n"+safe(p.stderr)
        (self.evidence/f"{self.count:02d}.txt").write_text(f"argv={args[1:]}\nexit={p.returncode}\n"+out)
        if expected is None:return p.returncode,p.stdout+p.stderr
        if p.returncode!=expected:raise Failed(f"{Path(args[0]).name} {args[1]} exit {p.returncode}")
        return p.stdout

    def dalan(self,*args,**kwargs):return self.call(self.cli,*args,**kwargs)

    def refused(self,*args,**kwargs):
        """Run a command that must not succeed; return what it says."""
        code,said=self.dalan(*args,expected=None,**kwargs)
        if code==0:raise Failed(f"dalan {args[0]} accepted what it must refuse")
        return said

    def finish(self,id):
        """Wait for a job's end. When it doesn't come, say what the worker's window says: a worker that gave up is the usual cause."""
        code,_=self.dalan("wait",id,"--timeout","150",expected=None,timeout=160)
        if code:
            last=[x for x in self.raw([n for n in self.logs if n.startswith("runner")][-1]).splitlines() if x.strip()][-1]
            raise Failed(f"job not finished (exit {code}); the worker's last words: {last[:300]}")

    def second_repository(self):
        """Let the worker use a repository that Dalan has not read yet; return its commit."""
        self.call("git","clone","--bare",str(self.hub/DEMO),str(self.hub/OTHER))
        self.dalan("worker","allow","local",OTHER)
        return self.call("git","-C",str(self.hub/OTHER),"rev-parse","refs/heads/main").strip()

    def job(self,id):return json.loads(self.dalan("get",id,"--json"))

    def start(self,name,*args):
        path=self.root/(name+".log");log=path.open("wb")
        p=subprocess.Popen(args,env=self.env,cwd=self.root,stdin=subprocess.PIPE,stdout=log,stderr=log,start_new_session=True)
        self.procs.append(p);self.logs[name]=(path,log,p)
        return p

    def raw(self,name):
        path,log,_=self.logs[name];log.flush()
        return path.read_text(errors="replace")

    def wait(self,predicate,description,timeout=90):
        end=time.monotonic()+timeout
        while time.monotonic()<end:
            if any(p.poll() is not None for p in self.procs):raise Blocked("owned process exited while waiting for "+description)
            v=predicate()
            if v:return v
            time.sleep(.2)
        raise Blocked("deadline waiting for "+description)

    def start_trial(self,pause=0,meanwhile=None):
        # src/try.mjs:788, 813: wait for real self-check and the queued own-worker job.
        if self.port is None:
            with socket.socket() as s:
                s.bind(("127.0.0.1",0));self.port=s.getsockname()[1]
        self.bridge=self.start("trial",self.cli,"try","--local","--home",str(self.trial),"--port",str(self.port))
        if pause:self.hold_server(pause)
        if meanwhile:meanwhile()
        self.wait(lambda:"Self-check passed" in self.raw("trial") and "Waiting for your worker." in self.raw("trial"),
                  "trial self-check")
        m=re.search(r"Job (req_[0-9a-f-]+) is queued for your worker",self.raw("trial"))
        if not m:raise Failed("trial did not name its queued first job")
        self.first_id=m.group(1)
        copy=self.hub/DEMO
        if not copy.exists():
            self.call("git","clone","--bare",str(self.trial/"demo/hello.git"),str(copy))

    def hold_server(self,seconds):
        """Stop the trial's own server process for some seconds, as a busy computer does, before it can answer."""
        def server():
            for p in Path("/proc").glob("[0-9]*"):
                try:
                    if os.getpgid(int(p.name))==self.bridge.pid and b"src/server.mjs" in (p/"cmdline").read_bytes():return int(p.name)
                except OSError:pass
        pid=self.wait(server,"the trial's server process")
        os.kill(pid,signal.SIGSTOP)
        try:time.sleep(seconds)
        finally:
            if server()==pid:os.kill(pid,signal.SIGCONT)

    def worker_again(self):
        """Start the worker once more; its sign-in from before still counts."""
        self.runner=self.start("runner-again",self.cli,"worker","run","local","--","node","-e",WORKER.read_text())

    def agent(self):
        p=subprocess.Popen([self.cli,"mcp"],env={**self.env,"DALAN_TOOLS":"full"},cwd=self.root,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True,bufsize=0)
        self.agents.append(p);return Agent(p)

    def worker(self,journey=None):
        def claim(name,ok,expected,saw):
            if journey:globals()["claim"](journey+"/"+name,ok,expected,saw)
            elif not ok:raise Blocked(f"the worker could not be connected: {name}")
        self.runner=self.start("runner",self.cli,"worker","run","local","--","node","-e",WORKER.read_text())
        self.wait(lambda:"Approve this connection for worker" in self.raw("trial") and matching_code(self.raw("runner"),self.raw("trial")),
                  "matching synthetic worker sign-in")
        before=json.loads(self.dalan("get",self.first_id,"--json"))
        connections=json.loads(self.dalan("connect","list","--json"))["connections"]
        claim("no-active-connection",not any(c.get("worker")=="local" and c.get("revoked_at") is None for c in connections),"no active connection before approval","no active" if not any(c.get("revoked_at") is None for c in connections) else "active")
        claim("before-approval",before["status"]=="queued","queued before approval",before["status"])
        # Product's approval path; match both owned terminals before entering y, never approve a different code.
        if not matching_code(self.raw("runner"),self.raw("trial")):raise Blocked("connection code mismatch")
        self.bridge.stdin.write(b"y\n");self.bridge.stdin.flush()
        self.wait(lambda:"Approved." in self.raw("trial"),"owner approval")
        self.finish(self.first_id)
        connections=json.loads(self.dalan("connect","list","--json"))["connections"]
        claim("connection-listed",sum(c.get("worker")=="local" and c.get("revoked_at") is None for c in connections)==1,"exactly one active local worker connection","active local connection count "+str(sum(c.get("worker")=="local" and c.get("revoked_at") is None for c in connections)))
        row=json.loads(self.dalan("get",self.first_id,"--json"))
        report=row.get("report",{})
        claim("connected",(row.get("request_id"),row.get("status"),report.get("outcome"),str(report.get("result","")).strip())==(self.first_id,"finished","completed",FIRST_REPORT),
              "the first job finished, with exactly the worker's report",(row.get("status"),report.get("outcome"),str(report.get("result",""))[:120]))

    def stop_all(self):
        for p in reversed(self.procs+self.agents):stop(p)
        self.procs=[];self.agents=[]

    def close(self):
        self.stop_all()
        for name,(path,log,_) in self.logs.items():
            log.close()
            # Keep what each terminal said, but no line with an address, an approval code or a key.
            lines=[x for x in path.read_text(errors="replace").splitlines() if not re.search(r"https?://|\bcode\b|\bkey\b|secret|token",x,re.I)]
            (self.evidence/(name+".summary.txt")).write_text("\n".join(lines[-60:]))


def files_in(home):
    """Each file and link in the home folder with its content. The npm cache and temporary files don't count."""
    return {str(p.relative_to(home)):os.readlink(p) if p.is_symlink() else hashlib.sha256(p.read_bytes()).hexdigest()
            for p in home.rglob("*") if (p.is_symlink() or p.is_file()) and p.relative_to(home).parts[0] not in ("cache","tmp")}


def install(run):
    before=run.home_before_install
    run.start_trial()
    claim("install-and-first-job/self-check","Self-check passed" in run.raw("trial"),"a passed self-check","none")
    status=json.loads(run.dalan("status","--json"))
    claim("install-and-first-job/status",bool(status.get("by_worker",{}).get("local")) and status.get("paused") is not True,
          "a running bridge with one worker, local",sorted(status.get("by_worker",{})))
    queued=[j.get("request_id") for j in json.loads(run.dalan("jobs","--json","--status","queued","--since","all"))["jobs"]]
    claim("install-and-first-job/first-job-waits",queued.count(run.first_id)==1,"the first job, once",queued)
    run.stop_all()
    after=files_in(run.home);other=[f for f in sorted({*before,*after}) if before.get(f)!=after.get(f)]
    claim("install-and-first-job/leaves-your-home-alone",not other,"no new, changed or missing file in the home folder",other[:5])


def connect(run):
    run.start_trial()
    run.worker("connect-a-worker")


def send(run,submit=True,**change):
    """Submit one job that asks for a random word; return its ID and the word."""
    sha=run.call("git","-C",str(run.hub/DEMO),"rev-parse","refs/heads/main").strip()
    id="verify-"+uuid.uuid4().hex[:20];word="VERIFY_WORD_"+uuid.uuid4().hex[:16].upper()
    job=run.root/(id+".json")
    job.write_text(json.dumps({"schema_version":1,"request_id":id,"brief":f"Replace README.md with exactly {word} and newline. Report the word.","inputs":[{"github_repo":DEMO,"base_sha":sha}],"execution_scope":"implementation","scope_paths":["README.md"],"expected_output":"One README patch and fixture report.",**change}))
    if submit:run.dalan(*sending(run,id),"--json")
    return id,word


def sending(run,id):
    return "submit","--worker","local","--execution","none","--deliver","none","--consumer","owner-digest","--file",str(run.root/(id+".json"))


def stop_worker(run):
    """The person closes the worker's window: from here on jobs wait."""
    stop(run.runner);run.procs.remove(run.runner)


def returned(run,name,id,word,after=None):
    """The person reads the report (which names the word of the round before, if there was one), applies the patch to their own clone and finds the job once in the list."""
    row=run.job(id)
    claim(name+"-report",exact_report(row,id,word+(f" after {after}" if after else "")),f"the finished report with this job's word{' and the word of the round before' if after else ''}",f"{row.get('status')}, {str((row.get('report') or {}).get('result'))[:160]!r}")
    clone=run.root/(id+"-applied-"+uuid.uuid4().hex[:6])
    run.call("git","clone",str(run.hub/DEMO),str(clone))
    run.dalan("apply",id,"--dir",str(clone))
    claim(name+"-patch",exact_file(clone,word,run.env),"only README.md changed, with this job's word",run.call("git","-C",str(clone),"status","--short").strip())
    jobs=json.loads(run.dalan("jobs","--json","--status","finished","--since","all"))["jobs"]
    n=sum(j.get("request_id")==id for j in jobs)
    claim(name+"-listed-once",n==1,"one finished entry",n)


def recent_job_claims(name,jobs,previous,current):
    ids=[j["request_id"] for j in jobs]
    return [(name+"recent-includes-just-sent",current in ids,"the job just sent",ids),
            (name+"recent-newest-first",ids[:2]==[current,previous],
             "the new job first, the earlier job second",ids)]


def result(run):
    run.start_trial();run.worker()
    run.dalan("worker","allow","local",DEMO)
    previous=None
    for n in ("first","second"):
        id,word=send(run)
        if previous is not None:
            jobs=json.loads(run.dalan("recent-jobs","--json"))["jobs"]
            claims(recent_job_claims("send-a-job-and-get-the-result/",jobs,previous,id))
        run.finish(id)
        returned(run,"send-a-job-and-get-the-result/"+n,id,word)
        previous=id


def update(run):
    # What the released version wrote, this checkout must keep. DALAN_FROM names another version or package to come from.
    name="update-keeps-jobs/"
    run.cli=run.install(run.pack(os.environ.get("DALAN_FROM","@tnunamak/dalan@latest"),"released"),"released")
    run.start_trial();run.worker()
    run.dalan("worker","allow","local",DEMO)
    done,done_word=send(run)
    run.finish(done)
    returned(run,name+"before",done,done_word)
    stop_worker(run)
    waiting,waiting_word=send(run)
    run.stop_all()
    run.cli=run.checkout
    run.start_trial()
    returned(run,name+"finished-job",done,done_word)
    row=json.loads(run.dalan("get",waiting,"--json"))
    claim(name+"waiting-job-still-waits",row.get("status")=="queued","queued",row.get("status"))
    run.worker()
    run.dalan("worker","allow","local",DEMO)
    run.finish(waiting)
    returned(run,name+"waiting-job",waiting,waiting_word)


def screens(run):
    """Everything the screens can tell. The bridge's real answer is changed in one point at a time, because these situations take days to arise."""
    name="screens-tell-what-matters/"
    run.start_trial();run.worker();run.dalan("worker","allow","local",DEMO)
    id,word=send(run);run.finish(id)
    bridge=Bridge(run.root/"near",run.trial);env={**run.env,"DALAN_HOME":str(bridge.home)}
    def screen(args):
        code,text=terminal([run.cli,*args],env,run.root)
        if code:raise Failed(f"dalan {args[0]} exit {code}")
        return text
    try:
        inbox=("inbox","--all");about,get=situations.of_a_job(id)
        before={args:screen(args) for args in (("status",),("status","--all"),inbox)}
        before[get]=screen(get)  # reading the result comes last: it changes what the others say
        finished=sum(j["status"]=="finished" for j in json.loads(run.dalan("jobs","--json","--since","all"))["jobs"])
        rows=[says(name+"ordinary-status",before["status",],"Dalan is working","local",f"{finished} finished","1 result or question that no agent took",id,"inbox --all"),
              says(name+"ordinary-inbox",before[inbox],id,"1 item",f"get {id}"),
              says(name+"ordinary-result",before[get],id,"Fixture report "+word,"Outcome: completed","untrusted",f"apply {id}")]
        def situation(title,args,facts,change):
            bridge.change=change;text=screen(args)
            if all(str(f).lower() in before[args].lower() for f in facts):raise Blocked(title+" proves nothing: the ordinary screen says all of it")
            rows.append(says(f"{name}{title}/{args[0]}{'-all' if args==('status','--all') else ''}",text,*facts))
            before.setdefault("all",[]).append(text)
        def status(change):return lambda path,answer:situations.merge(answer,change) if path=="/status" else None
        def job(change):return lambda path,answer:situations.merge(answer,change) if path=="/get" else None
        def events(change):
            def to(path,answer):
                if path=="/owner-inbox" and "page" in answer:situations.merge(answer["page"],change.get("page",{}))
                if path in ("/owner-inbox","/owner-states"):
                    for state in answer.get("states",[]):
                        if state.get("request_id")==id:situations.merge(state,change.get("state",{}))
            return to
        for title,where,change,facts in situations.of_the_bridge():
            for args in where:situation(title,args,facts,status(change))
        for title,change,facts in situations.of_the_inbox(id):situation(title,inbox,facts,events(change))
        for title,change,facts in about:situation(title,get,facts,job(change))
        texts=[t for k,t in before.items() if k!="all"]+before["all"]
        broken=[w for t in texts for w in broken_words(t)]
        claims([*rows,(name+"whole-words",not broken,"no value that went missing on any of these screens",broken[:5])])
    finally:bridge.close()


def change_mind(run):
    name="change-your-mind/"
    run.start_trial();run.worker();run.dalan("worker","allow","local",DEMO)
    done,word=send(run);run.finish(done)
    stop_worker(run)
    dropped,_=send(run);kept,kept_word=send(run)
    run.dalan("note",kept,"A word for the worker.")
    code,said=run.dalan("wait",kept,"--timeout","2",expected=None)
    claims([(name+"wait-ends-in-time",code==124,"exit 124 for a job that still waits",code),
            says(name+"wait-says-who-is-missing",said,"not running","worker run local",kept)])
    said=run.dalan("cancel",dropped,"--reason","not needed")
    claims([(name+"cancelled",run.job(dropped)["status"]=="cancelled","cancelled",run.job(dropped)["status"]),
            says(name+"cancel-says-what-stopped",said,"no worker had started it"),
            (name+"other-job-untouched",run.job(kept)["status"]=="queued","queued",run.job(kept)["status"])])
    told=json.loads(run.dalan("tell","--worker","local","Please use short words."))
    claim(name+"message-waits",told["status"]=="pending" and told["unread"]["count"]==1,"one unread message for the worker",told)
    run.dalan("untell",told["message_id"])
    told=json.loads(run.dalan("tell","--worker","local","Please use plain words."))
    claim(name+"message-withdrawn",told["unread"]["count"]==1,"only the second message unread, the first is withdrawn",told["unread"])
    said=run.refused("note",done,"Too late.")
    claims([says(name+"note-too-late",said,"finished","nothing was sent",f"--revises {done}")])
    listed=run.dalan("inbox","--all")
    claims([says(name+"inbox-shows-the-unread-result",listed,done)])
    run.dalan("inbox","--mark-read",done);run.dalan("decide",done,"accepted","--note","good")
    listed=run.dalan("inbox","--all")
    claims([(name+"inbox-lets-go",done not in listed,"the decided job no longer listed",listed[-300:]),
            (name+"decision-kept",(run.job(done).get("decision") or {}).get("decision")=="accepted","accepted",run.job(done).get("decision"))])
    newer="verify-"+uuid.uuid4().hex[:20];second="VERIFY_WORD_"+uuid.uuid4().hex[:16].upper()
    job=json.loads((run.root/(done+".json")).read_text());job["request_id"]=newer;job["brief"]=job["brief"].replace(word,second)
    (run.root/(newer+".json")).write_text(json.dumps(job))
    claims([says(name+"no-correction-over-a-finished-patch",run.refused("correct",done,*sending(run,newer)[1:]),"ended with a patch","decide that patch")])
    run.dalan("correct",dropped,*sending(run,newer)[1:],"--json")
    claim(name+"correction-linked",(run.job(dropped).get("revised_by") or {}).get("request_id")==newer,"the cancelled job names its correction",run.job(dropped).get("revised_by"))
    run.worker_again()
    for id in (kept,newer):run.finish(id)
    returned(run,name+"kept-job",kept,kept_word);returned(run,name+"correction",newer,second)
    claim(name+"cancelled-stays-cancelled",run.job(dropped)["status"]=="cancelled" and not run.job(dropped).get("report"),"no work on the cancelled job",run.job(dropped)["status"])


def rounds(run):
    """Work that goes on for days: one job after another on the same matter, a pause, a backup and a restart."""
    name="work-in-several-rounds/"
    run.start_trial();run.worker();run.dalan("worker","allow","local",DEMO)
    done=[];titles=("first","further-wish","correction")
    def all_returned(when=""):
        for title,(id,word),(_,before) in zip(titles,done,[(None,None),*done]):returned(run,name+when+title,id,word,before)
    for title in titles:
        id,word=send(run,submit=False)
        run.dalan(*sending(run,id),*(["--follows",done[-1][0]] if done else []),"--json")
        run.finish(id);done.append((id,word))
    all_returned()
    reason="the fixture owner counts apples"
    run.dalan("pause","--reason",reason,"--for","5m")
    waiting,waiting_word=send(run);dropped,_=send(run)
    held,held_word=send(run,submit=False);run.dalan(*sending(run,held),"--after",waiting,"--pass-result","--json")
    status=json.loads(run.dalan("status","--json"));time.sleep(8)  # a worker that is free takes a job within a few seconds
    claims([says(name+"pause-is-told",run.dalan("status"),"paused",reason,"Do now"," resume"),
            (name+"pause-has-an-end",bool(status.get("paused_until")),"a planned end",status.get("paused_until")),
            (name+"pause-holds-new-jobs",run.job(waiting)["status"]=="queued","queued",run.job(waiting)["status"]),
            (name+"job-after-it-is-held",run.job(held)["status"]=="held","held",run.job(held)["status"])])
    withdraw=("cancel-if-queued",dropped,"--command-key","withdraw-"+dropped,"--json")
    first,second=json.loads(run.dalan(*withdraw)),json.loads(run.dalan(*withdraw))
    claims([(name+"withdrawn-before-anybody-began",first.get("disposition")=="withdrawn_while_queued","withdrawn_while_queued",first.get("disposition")),
            (name+"the-same-answer-again",second.get("disposition")==first.get("disposition"),first.get("disposition"),second.get("disposition"))])
    copy=json.loads(run.dalan("backup","--out",str(run.root/"copy.bak"),"--json"))
    claim(name+"backup-is-there",(run.root/"copy.bak").stat().st_size>0 and str(run.root/"copy.bak") in json.dumps(copy),"the copy at the place that the answer names",copy)
    run.dalan("restore",str(run.root/"copy.bak"),"--archive",str(run.root/"to-read.db"))
    with contextlib.closing(sqlite3.connect(f"file:{run.root/'to-read.db'}?immutable=1",uri=True)) as db:
        kept={row[0] for row in db.execute("SELECT request_id FROM assignments")};lost=reports_lost(db,done)
    claims([(name+"backup-can-be-read-without-dalan",{id for id,_ in done}|{waiting}<=kept,"every job of this run in the copy",sorted(kept)),
            (name+"backup-holds-the-reports",not lost,"the report of every finished job at that job in the copy",lost)])
    # The person closes Dalan while it is paused, and ends the pause the next morning.
    stop(run.runner);run.procs.remove(run.runner);run.stop_all()
    def next_morning():
        run.wait(lambda:"Dalan is paused" in run.raw("trial"),"the start to say that Dalan is paused")
        claims([says(name+"start-tells-the-pause",run.raw("trial"),"Dalan is paused until",reason," resume"),
                (name+"pause-outlives-a-restart",json.loads(run.dalan("status","--json")).get("pause_reason")==reason,reason,"another reason or none")])
        run.dalan("resume")
        claims([(name+"resumed",json.loads(run.dalan("status","--json")).get("paused") is False,"no pause","still paused")])
    run.start_trial(meanwhile=next_morning)
    all_returned("after-a-restart/")
    claims([(name+"withdrawal-outlives-a-restart",run.job(dropped)["status"]=="cancelled","cancelled",run.job(dropped)["status"]),
            (name+"waiting-job-outlives-a-restart",run.job(waiting)["status"]=="queued","queued",run.job(waiting)["status"])])
    run.worker();run.dalan("worker","allow","local",DEMO)
    for id in (waiting,held):run.finish(id)
    returned(run,name+"waiting-job-in-the-end",waiting,waiting_word)
    returned(run,name+"job-after-it-in-the-end",held,held_word,waiting_word)


def pull_requests(run):
    """The owner lets Dalan open drafts for finished work and look after them. GitHub is a stand-in; the branches and Dalan's pass over them are real."""
    name="from-patch-to-pull-request/"
    if not shutil.which("jq"):raise Blocked("jq required")
    forge=github.Forge(run.root,run.hub);run.env.update(DALAN_GH=str(forge.gh),DALAN_GITHUB_REPO_URL_DALAN_HDEMO_SSECOND=str(run.hub/OTHER))
    run.start_trial();run.worker();sha=run.second_repository()
    (run.hub/(OTHER+".git")).symlink_to(run.hub/OTHER)
    clone=run.root/"owners-clone";run.call("git","clone",str(run.hub/OTHER),str(clone))
    run.call("git","-C",str(clone),"remote","set-url","origin",f"https://github.com/{OTHER}.git")
    settings=run.trial/".config/dalan"
    def setting(file,value):(settings/file).write_text(value if isinstance(value,str) else json.dumps(value));(settings/file).chmod(0o600)
    # The settings that the owner writes once: docs/features/publish-pr.md and steward.md. The key is no key; the stand-in never reads it.
    setting("materialize.json",{"mode":"standing","grant":["repo:"+OTHER],"draft":True,"audience":"public","policy_revision":"fixture-1"})
    (settings/"publisher-gh").mkdir(mode=0o700);setting("publisher-gh/hosts.yml",f"github.com:\n    oauth_token: fixture-placeholder\n    user: {github.LOGIN}\n")
    setting("publisher.json",{"schema":"dalan.publisher_credential.v1","service":"fixture publisher","custody":"single","principal":github.LOGIN,"credential_kind":"github_fine_grained_pat",
        "credential_id":"sha256:0123456789abcdef","generation":1,"repositories":[OTHER],"permissions":["contents:write","pull_requests:write"],"reserved_namespace":"refs/heads/dalan/v1/"})
    setting("steward.json",{"schema_version":1,"publish_since":"2026-01-01T00:00:00Z","repos":{OTHER:{"clone":str(clone),"publish":True,
        "auto_draft":{"branches":["main"],"trusted_workers":["local"]},"repair":{"worker":"local","execution":"none","max_fix_attempts":3}}}})
    # There is no timer in this run. Its settings say that there is one, and the journey makes each pass itself.
    installed=settings/"service-install.json";setting("service-install.json",{**(json.loads(installed.read_text()) if installed.exists() else {}),"steward":True})
    related=json.loads(run.dalan("relationships","list","--json"));related=related.get("relationships",related)
    run.dalan("relationships","publish",related[0]["relationship_id"],"--grant","repo:"+OTHER)
    run.env.update(DALAN_GIT=str(forge.git))

    def tick(*more):
        code,said=run.dalan("steward","tick","--json",*more,expected=None,timeout=120)
        return json.loads(said[said.index("{"):said.rindex("}")+1])
    def done_about(answer,thing):return "; ".join(str(a.get("result")) for a in answer.get("actions",[]) if a.get("object")==thing)
    def listed(number):
        """The line of a pull request on the screen of a person."""
        return next((x for x in run.dalan("steward","status").splitlines() if x.startswith(f"{OTHER}#{number} ")),"")
    def draft():
        id,word=send(run,inputs=[{"github_repo":OTHER,"base_sha":sha,"base_ref":"main"}],publication="draft",title="Change the first page")
        run.finish(id);return id,word

    one,word=draft()
    seen=tick("--dry-run")
    claims([(name+"preview-names-the-job",done_about(seen,one)=="would_publish","would_publish",(done_about(seen,one),seen.get("errors"))),
            (name+"preview-changes-nothing",not forge.pulls() and forge.branches(OTHER)==["main"],"no branch and no pull request",forge.branches(OTHER))])
    seen=tick();pulls=forge.pulls()
    claim(name+"one-draft",len(pulls)==1 and pulls[0]["state"]=="OPEN" and pulls[0]["base"]=="main","one draft against main",(done_about(seen,one),seen.get("errors"),len(pulls),forge.problems()))
    pull=pulls[0];there=run.hub/OTHER;branch="refs/heads/"+pull["head"]
    claims([(name+"branch-holds-only-the-patch",(github.git(there,"rev-parse",branch+"^"),github.git(there,"diff","--name-only",sha,branch),github.git(there,"show",branch+":README.md"))==(sha,"README.md",word),
             "one commit on the job's own commit, with README.md changed to this job's word",github.git(there,"log","--format=%h %s","-3",branch)),
            (name+"text-is-dalans-own",pull["title"]=="Change README.md" and "has not verified this change" in pull["body"] and not any(x in pull["body"] for x in (word,"Fixture report","Change the first page")),
             "the changed file, a warning that nobody tested it, and nothing from the job or the report",(pull["title"],pull["body"])),
            (name+"own-clone-untouched",run.call("git","-C",str(clone),"status","--porcelain","--branch").strip().splitlines()==["## main...origin/main"],"the clone as it was",run.call("git","-C",str(clone),"status","--short"))])
    tick();claim(name+"a-second-pass-opens-no-second",len(forge.pulls())==1 and len(forge.branches(OTHER))==2,"still one draft and one branch",(len(forge.pulls()),forge.branches(OTHER)))

    # What the checks on GitHub say, and what the owner reads about it.
    rows=[]
    forge.set(1,checks=[["unit",None]]);tick();rows.append(says(name+"checks-that-run",listed(1),"waiting checks"))
    forge.set(1,checks=[["unit","SUCCESS"]]);tick();rows.append(says(name+"checks-that-passed",listed(1),"passing"))
    forge.set(1,checks=[["unit","FAILURE"]]);forge.base_fails("unit");tick();rows.append(says(name+"a-check-that-main-fails-too",listed(1),"blocked by default branch"))
    forge.base_fails()
    claims(rows)

    # A check fails because of the patch: Dalan sends a repair, and pushes nothing.
    better="VERIFY_WORD_"+uuid.uuid4().hex[:16].upper()
    forge.set(1,log=f"unit test begins\nerror: README.md must be {better}\nexit 1")
    before=github.git(there,"rev-parse",branch);seen=tick()
    sent=re.search(r"submitted (\S+)",done_about(seen,OTHER+"#1"))
    claim(name+"repair-is-sent",bool(sent),"one repair job",(done_about(seen,OTHER+"#1"),seen.get("errors")))
    fix=sent.group(1);claims([says(name+"repair-runs",listed(1),"fix running")])
    run.finish(fix);seen=tick();again=tick()
    tried=run.root/"repair-tried";run.call("git","clone","--branch",pull["head"],str(there),str(tried));run.dalan("apply",fix,"--dir",str(tried))
    claims([(name+"repair-is-ready",fix in json.dumps(seen["actions"]) and "Fixture report "+better==(run.job(fix).get("report") or {}).get("result","").strip(),"the finished repair is named",seen["actions"]),
            (name+"repair-does-what-the-check-asks",exact_file(tried,better,run.env),"only README.md changed on the draft's branch, with the word from the log",run.call("git","-C",str(tried),"status","--short")),
            (name+"repair-is-not-pushed",github.git(there,"rev-parse",branch)==before,"the branch as it was","another commit"),
            (name+"no-second-repair","submitted" not in done_about(again,OTHER+"#1"),"no other repair job",done_about(again,OTHER+"#1"))])

    # The next draft fails too, but the bridge refuses the repair: it takes this line of the log for an order about its workers. Then the list says why nothing happens.
    two,_=draft();tick()
    claim(name+"second-draft",[p["number"] for p in forge.pulls()]==[1,2],"a draft of its own for the second job",len(forge.pulls()))
    forge.set(2,checks=[["unit","FAILURE"]],log="error: 3 workers idle, expected 4")
    seen=tick()
    reason=str(next((e.get("message") for e in seen.get("errors",[]) if e.get("object")==OTHER+"#2"),""))
    claims([(name+"repair-that-cannot-be-sent",len(reason)>10,"an error with the bridge's reason",seen),
            says(name+"list-says-why-it-waits",listed(2),"fix not sent",reason)])

    # The person closes one and merges the other.
    forge.set(2,state="CLOSED");merged=forge.merge(OTHER,1);tick()
    state=run.job(one)
    claims([(name+"merged-work-counts-as-used",(state.get("decision") or {}).get("decision")=="applied","applied",state.get("decision")),
            (name+"merge-is-named",merged in json.dumps(state) or f"{OTHER}/pull/1" in json.dumps(state.get("decision")),"the merge or its pull request",state.get("decision")),
            (name+"list-lets-go",not listed(1) and not listed(2),"neither of the two",(listed(1),listed(2)))])


def goes_wrong(run):
    """A person's mistakes and an unlucky moment. Each answer says that nothing was sent and what to do, and the same job can be sent afterwards."""
    name="when-it-goes-wrong/"
    absent=run.refused("status")
    claims([says(name+"no-bridge",absent,"nothing was sent","fix:")])
    run.start_trial();run.worker()
    id,word=send(run,submit=False);file=run.root/(id+".json");good=file.read_text()
    def attempt(title,change,*facts,**how):
        job=json.loads(good);change(job);file.write_text(json.dumps(job))
        args=list(sending(run,id))
        if how:args[args.index("local")]=how["worker"]
        return says(name+title,run.refused(*args),*facts)
    rows=[attempt("repository-that-is-not-allowed",lambda j:j["inputs"][0].update(github_repo="dalan-demo/other"),"dalan-demo/other","not allowed","dalan worker allow"),
          attempt("commit-that-does-not-exist",lambda j:j["inputs"][0].update(base_sha="0"*40),"cannot be fetched","fix:"),
          attempt("worker-that-does-not-exist",lambda j:None,"nobody","nothing was sent",worker="nobody"),
          attempt("no-id",lambda j:j.pop("request_id"),"request_id","nothing was queued","fix:"),
          attempt("no-brief",lambda j:j.pop("brief"),"brief")]
    file.write_text("{ not json");rows.append(says(name+"broken-file",run.refused(*sending(run,id)),"not valid JSON","nothing was queued","fix:"))
    file.write_text(good)
    for title,args,facts in (("job-that-does-not-exist",("get","verify-does-not-exist"),("verify-does-not-exist",)),("id-that-cannot-be",("get","x"),("invalid request ID","fix:")),
                             ("command-that-does-not-exist",("sumbit",),("sumbit","help"))):
        rows.append(says(name+title,run.refused(*args),*facts))
    job=json.loads(good);job["inputs"]=[{"github_repo":OTHER,"base_sha":run.second_repository()}];file.write_text(json.dumps(job))
    began=time.monotonic();said=run.refused(*sending(run,id),timeout=100)
    rows.append(says(name+"github-cannot-be-read",said,"GitHub","nothing was sent","fix:","again"))
    rows.append((name+"github-cannot-be-read/in-time",time.monotonic()-began<60,"an answer within a minute",f"{time.monotonic()-began:.0f} s"))
    file.write_text(good)
    listed=json.loads(run.dalan("jobs","--json","--since","all"))["jobs"]
    rows.append((name+"nothing-was-queued",not any(j["request_id"]==id for j in listed),"no job from any refused attempt",[j["request_id"] for j in listed]))
    claims(rows)
    run.dalan(*sending(run,id),"--json");run.finish(id)
    returned(run,name+"sent-in-the-end",id,word)
    again=json.loads(run.dalan(*sending(run,id),"--json"))
    claim(name+"sent-twice-is-one-job",again.get("duplicate") is True and again.get("request_id")==id,"the finished job, named a duplicate",again.get("status"))
    job=json.loads(good);job["brief"]+=" Other words.";file.write_text(json.dumps(job))
    claims([says(name+"same-id-other-words",run.refused(*sending(run,id)),"request_id conflict")])
    # The worker's own command fails at once.
    bad,_=send(run,brief="VERIFY_FAIL: this fixture command ends with an error.")
    run.dalan("wait",bad,"--timeout","20",expected=None)  # it can end, or wait for a person
    row=run.job(bad)
    claims([(name+"failed-command-is-no-success",(row.get("report") or {}).get("outcome")!="completed","no completed report",row.get("report")),
            says(name+"failed-command-is-told",run.dalan("status")+run.dalan("inbox","--all")+run.raw("runner"),bad,"fail")])


def agent(run):
    """The same work through `dalan mcp`, the way in of an agent. An agent knows only what the tools say."""
    name="an-agent-asks/"
    run.start_trial();run.worker();run.dalan("worker","allow","local",DEMO)
    a=run.agent()
    tools={t["name"] for t in a.ask("tools/list",{})["tools"]}
    needed={"dalan_"+n for n in ("submit","wait","result","inbox","status","jobs","cancel","questions","answer")}
    claim(name+"tools",needed<=tools,"the everyday tools",sorted(needed-tools))
    refused,said=a.tool("dalan_status")
    claims([(name+"status",not refused and healthy_status(said),"a healthy bridge",said[:300])])
    word="VERIFY_WORD_"+uuid.uuid4().hex[:16].upper();id="verify-"+uuid.uuid4().hex[:20]
    sha=run.second_repository()
    job={"request_id":id,"repo":DEMO,"base":sha,"execution":"none","brief":f"Replace README.md with exactly {word} and newline. Report the word.","worker":"local","execution_scope":"implementation"}
    refused,said=a.tool("dalan_submit",**{**job,"repo":OTHER})
    claims([(name+"github-cannot-be-read",refused,"a refusal",said[:300]),
            says(name+"github-cannot-be-read/what-now",said,"nothing was sent","same request_id")])
    refused,said=a.tool("dalan_submit",**job)
    claim(name+"sent",not refused and id in said,"the job is taken",said[:400])
    refused,said=a.tool("dalan_wait",request_id=id)
    claims([(name+"wait",not refused,"an end within the time",said[:300]),says(name+"wait-gives-the-result",said,"finished",word)])
    refused,said=a.tool("dalan_result",request_id=id)
    claims([says(name+"result",said,"Fixture report "+word,"untrusted")])
    returned(run,name+"for-the-person",id,word)
    refused,said=a.tool("dalan_result",request_id="verify-does-not-exist")
    claims([(name+"unknown-job",refused,"a refusal",said[:300]),says(name+"unknown-job/what-now",said,"dalan_")])
    stop_worker(run)
    later="verify-"+uuid.uuid4().hex[:20]
    a.tool("dalan_submit",**{**job,"request_id":later});refused,said=a.tool("dalan_cancel",request_id=later)
    claim(name+"cancel",not refused and run.job(later)["status"]=="cancelled","cancelled",said[:300])
    stop(run.bridge);run.procs.remove(run.bridge)
    # The trial takes back its own permission for DEMO when it stops, so ask for the other repository.
    refused,said=a.tool("dalan_submit",**{**job,"repo":OTHER,"request_id":"verify-"+uuid.uuid4().hex[:20]})
    claims([(name+"dalan-stopped",refused,"a refusal",said[:300]),says(name+"dalan-stopped/what-now",said,"not running","nothing was sent")])


def slow(run):
    """A busy computer: the start takes long, and later the bridge answers late."""
    name="on-a-slow-computer/"
    try:run.start_trial(pause=35)
    except Blocked as gone:
        claim(name+"start-succeeds",False,"a start that waits for a computer that is busy for 35 s",f"{gone}; its last words: {run.raw('trial').strip()[-200:]}")
    claims([says(name+"start-says-that-it-takes-long",run.raw("trial"),"still starting")])
    claim(name+"start-succeeds","Self-check passed" in run.raw("trial"),"a passed self-check after the slow start","none")
    run.worker();run.dalan("worker","allow","local",DEMO)
    id,word=send(run);run.finish(id)
    bridge=Bridge(run.root/"near",run.trial);env={**run.env,"DALAN_HOME":str(bridge.home),"PATH":str(Path(run.cli).parent)+":"+run.env["PATH"]}
    def prompt():
        """What Claude Code runs before each message of the person; the person waits for it."""
        hook=Path(run.cli).parent.parent/"@tnunamak/dalan/integrations/harnesses/claude/user-prompt-present.mjs"
        bridge.asked.clear();began=time.monotonic()
        p=subprocess.run(["node",str(hook)],input=json.dumps({"session_id":str(uuid.uuid4())}),env=env,cwd=run.root,text=True,capture_output=True,timeout=60)
        took=time.monotonic()-began;end=time.monotonic()+15
        while not bridge.asked and time.monotonic()<end:time.sleep(.1)
        return p.returncode,took,bool(bridge.asked)
    try:
        code,took,asked=prompt();bridge.delay=20
        late_code,late,late_asked=prompt();bridge.delay=3
        code2,said=terminal([run.cli,"status"],env,run.root)
        claims([(name+"message-goes-on",code==0 and late_code==0,"exit 0",(code,late_code)),
                (name+"message-asks-the-bridge",asked and late_asked,"a question to the bridge both times",(asked,late_asked)),
                (name+"message-does-not-wait",late<took+2.5,f"at most a second or two more than the {took:.1f} s with a quick bridge",f"{late:.1f} s"),
                (name+"status-waits-for-a-late-answer",code2==0 and "Dalan is working" in said,"the ordinary screen",said[-300:])])
    finally:bridge.close()


def notice(run):
    """A stand-in for the desktop's notify-send writes down what a person would see."""
    name="a-notice-when-a-result-is-ready/"
    tools=run.home/"bin";tools.mkdir();shown=run.home/"shown.txt";shown.touch()
    program=tools/"notify-send";program.write_text(f"#!/bin/sh\nprintf '%s|%s|%s\\n' \"$#\" \"$1\" \"$2\" >> '{shown}'\n");program.chmod(0o755)
    # A trial hands its bridge no desktop session (the installed service has one), so this one variable goes in with Node's own option.
    desktop=tools/"desktop.mjs";desktop.write_text("process.env.DISPLAY??=':verify';\n")
    run.env.update(PATH=f"{tools}:{run.env['PATH']}",NODE_OPTIONS=f"--import={desktop.as_uri()}")
    seen=lambda:shown.read_text().splitlines()
    run.start_trial();run.worker();run.dalan("worker","allow","local",DEMO)
    def finished(*ids):
        rows=json.loads(run.dalan("jobs","--json","--status","finished","--since","all"))["jobs"]
        return set(ids)<={j.get("request_id") for j in rows}
    def done(*ids):run.wait(lambda:finished(*ids),"the jobs' end",150)
    before,_=send(run);done(before)
    run.dalan("desktop-notices","on")
    read,_=send(run);run.finish(read);run.dalan("get",read,"--consumer","owner-digest")  # without a name, a program only peeks
    two=[send(run)[0] for _ in range(2)];done(*two)
    run.wait(seen,"a notice",120);time.sleep(35)  # two more looks of the bridge, which must stay silent
    claim(name+"one-notice-for-both",seen()==["2|Dalan|Dalan: 2 results ready. Run `dalan inbox`."],"one notice that counts the two unread results, without the older one and the one already read",seen())
    inbox=run.dalan("inbox","--json")
    claim(name+"results-stay-unread",all(id in inbox for id in two),"both results still in the inbox","one is missing")
    run.dalan("desktop-notices","off")
    last,_=send(run);done(last);time.sleep(95)
    claim(name+"off-is-silent",len(seen())==1,"no further notice",seen())


def offline_npm_and_health():
    assert healthy_status('{"healthy": true}')
    assert healthy_status('{\n  "healthy":\n true\n}')
    assert not healthy_status('{"healthy": false, "nested":{"healthy":true}}')
    assert not healthy_status('{"healthy":"true"}')
    assert healthy_status('{"verdict":{"healthy":true}}')
    assert not healthy_status('{"verdict":{"healthy":false},"healthy":true}')
    assert not healthy_status('{"healthy":1}')
    assert not healthy_status('[{"healthy":true}]')
    assert healthy_status("Healthy bridge")
    assert not healthy_status("Not healthy")
    assert npm_network_code("npm ERR! code ETIMEDOUT\n")=="ETIMEDOUT"
    assert npm_network_code("npm error code ENOTFOUND\n")=="ENOTFOUND"
    assert npm_network_code("npm error code ECONNRESET\n")=="ECONNRESET"
    assert npm_network_code("npm error code EAI_AGAIN\n")=="EAI_AGAIN"
    for code in ("ECONNECTIONTIMEOUT","EIDLETIMEOUT","ERESPONSETIMEOUT","ETRANSFERTIMEOUT"):assert npm_network_code(f"npm error code {code}\n")==code
    assert npm_network_code("npm error code ETIMEDOUT\nnpm error code EINVAL\n") is None
    assert proxy_env({"HTTPS_PROXY":"http://proxy.invalid:1","no_proxy":"inert.invalid","npm_config_https_proxy":"http://proxy.invalid:2","HTTP_PROXY":"","HOME":"/inert","INERT_TOKEN":"inert"})==\
        {"HTTPS_PROXY":"http://proxy.invalid:1","no_proxy":"inert.invalid","npm_config_https_proxy":"http://proxy.invalid:2"}
    assert npm_network_code("npm error package mentions ENOTFOUND\n") is None
    with tempfile.TemporaryDirectory(prefix="dv-npm-unit-") as tmp:
        root=Path(tmp);home=root/"home";home.mkdir()
        bin=root/"bin";bin.mkdir()
        evidence=root/"evidence";evidence.mkdir()
        npm=bin/"npm"
        npm.write_text("#!/bin/sh\ncase \"$2\" in\nslow) exec sleep 1;;\nmissing) echo 'npm error code ENOTFOUND' >&2; exit 1;;\npackage) echo 'npm error code EINVAL' >&2; exit 1;;\nesac\n")
        npm.chmod(0o700)
        run=Run.__new__(Run)
        run.root=root;run.evidence=evidence;run.count=0
        run.env={"HOME":str(home),"PATH":str(bin)+":/usr/bin:/bin"}
        run.npm=str(npm)
        for operation,case,network,wanted in (
            ("install","slow",True,Blocked),("pack","slow",True,Blocked),
            ("install","missing",True,Blocked),("pack","missing",True,Blocked),
            ("install","package",True,Failed),("pack","package",True,Failed),
            ("pack","slow",False,subprocess.TimeoutExpired),
            ("pack","missing",False,Failed),
        ):
            try:run.npm_call(operation,case,network=network,timeout=.05 if case=="slow" else 2)
            except wanted:pass
            else:raise AssertionError((operation,case,network,wanted))
        run.npm_call("install","ok",network=True)
        npm.write_text("#!/bin/sh\nprintf %s \"$HTTPS_PROXY\" >\""+str(root/"proxy")+"\"\n")
        with unittest.mock.patch.dict(os.environ,{"HTTPS_PROXY":"http://proxy.invalid:1"}):run.npm_call("install","ok",network=True)
        assert (root/"proxy").read_text()=="http://proxy.invalid:1" and "HTTPS_PROXY" not in run.env
        (home/"cache").mkdir();(home/"tmp").mkdir()
        before=files_in(home)
        (home/"cache"/"npm-file").write_text("fixture")
        (home/"tmp"/"temporary").write_text("fixture")
        assert files_in(home)==before
        (home/"unexpected-install-file").write_text("fixture")
        assert files_in(home)!=before
    print("PASS offline/npm-network-and-package-errors-health-json-and-home-snapshot")


def offline():
    offline_npm_and_health()

    assert matching_code("Code ABC123. Answer y","code        ABC123\n")=="ABC123"
    assert matching_code("Code ABC123. Answer y","code        XYZ999\n") is None
    assert matching_code("Code ABC123. Answer y","code        ABC123\ncode        XYZ999\n") is None
    assert exact_report({"request_id":"a","status":"finished","report":{"outcome":"completed","result":"Fixture report WORD"}},"a","WORD")
    assert not exact_report({"request_id":"b","status":"finished","report":{"outcome":"completed","result":"Fixture report WORD"}},"a","WORD")
    with tempfile.TemporaryDirectory(prefix="dv-unit-") as tmp:
        root=Path(tmp);home=root/"home";home.mkdir();assert clean_owned(root,home)
        (home/"file").write_text("fixture");assert not clean_owned(root,home)
        env={"HOME":str(root),"PATH":str(Path(shutil.which("node")).parent)+":/usr/bin:/bin","GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG_GLOBAL":"/dev/null"}
        def git(*a):subprocess.run(["git",*a],cwd=root,env=env,check=True,capture_output=True)
        git("init","-q");(root/"README.md").write_text("# Hello from the Dalan demo repository\n")
        git("add","README.md");git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture")
        word="VERIFY_WORD_0123456789ABCDEF"
        p=subprocess.run(["node","-e",WORKER.read_text(),word],cwd=root,env=env,capture_output=True,text=True,check=True)
        home.joinpath("file").unlink();home.rmdir()
        assert exact_file(root,word) and word in p.stdout and not exact_file(root,"wrong")
        (root/"other").write_text("fixture");assert not exact_file(root,word)
        before=files_in(root);(root/"other").write_text("changed");assert files_in(root)!=before
    with contextlib.closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE reports(request_id TEXT,result TEXT)")
        db.executemany("INSERT INTO reports VALUES(?,?)",[("one","Fixture report A"),("other","Fixture report B after A")])
        assert reports_lost(db,[("one","A"),("two","B")])==["two"]  # the words are there, at another job
        db.execute("UPDATE reports SET request_id='two' WHERE request_id='other'");assert reports_lost(db,[("one","A"),("two","B")])==[]
    print("PASS offline/compare-code-report-home-worker-git-and-backup")


JOURNEYS={"install-and-first-job":install,"connect-a-worker":connect,"send-a-job-and-get-the-result":result,
          "update-keeps-jobs":update,"screens-tell-what-matters":screens,"change-your-mind":change_mind,"work-in-several-rounds":rounds,
          "from-patch-to-pull-request":pull_requests,
          "when-it-goes-wrong":goes_wrong,"an-agent-asks":agent,"on-a-slow-computer":slow,
          "a-notice-when-a-result-is-ready":notice}


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument("journey",choices=["offline","all",*JOURNEYS])
    p.add_argument("--evidence-dir",type=Path)
    args=p.parse_args()
    if args.journey=="offline":offline();return 0
    if args.evidence_dir is None:p.error("--evidence-dir required")
    args.evidence_dir.mkdir(parents=True,exist_ok=True)
    signal.signal(signal.SIGTERM,lambda *_:sys.exit(143))  # so that a run that is ended also ends its own processes
    failed=blocked=False
    for name in JOURNEYS if args.journey=="all" else [args.journey]:
        evidence=Path(tempfile.mkdtemp(prefix=name+"-",dir=args.evidence_dir))
        try:
            with tempfile.TemporaryDirectory(prefix="dv-") as tmp:
                run=Run(Path(tmp),evidence)
                try:JOURNEYS[name](run)
                finally:run.close()
        except (Blocked,Failed,OSError,ValueError,KeyError,subprocess.TimeoutExpired,TimeoutError) as err:
            print(f"{'BLOCKED' if isinstance(err,Blocked) else 'FAIL'} {name}/journey: {err}",flush=True)
            blocked|=isinstance(err,Blocked);failed|=not isinstance(err,Blocked)
    return 1 if failed else 2 if blocked else 0


if __name__=="__main__":raise SystemExit(main())
