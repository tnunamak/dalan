#!/usr/bin/env python3
"""Prove Dalan's main user journeys through the real command, on throwaway data."""
import argparse
import json
import os
from pathlib import Path
import re
import signal
import shutil
import socket
import subprocess
import tempfile
import time
import uuid

ROOT=Path(__file__).resolve().parents[4]
WORKER=Path(__file__).with_name("worker.mjs")
DEMO="dalan-demo/hello"


class Blocked(Exception): pass
class Failed(Exception): pass


def claim(name, condition, expected, saw):
    print(f"PASS {name}" if condition else f"FAIL {name}: expected {expected}; saw {saw}",flush=True)
    if not condition: raise Failed(name)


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
            and "Fixture report "+word in row.get("report",{}).get("result",""))


def clean_owned(root,home):
    # Only an empty directory beneath this newly made root may become a home.
    return home.parent==root and not home.is_symlink() and home.is_dir() and not list(home.iterdir())


def exact_file(directory,word):
    p=subprocess.run(["git","-C",str(directory),"diff","--name-only"],capture_output=True,text=True,check=True)
    return p.stdout.splitlines()==["README.md"] and (directory/"README.md").read_text()==word+"\n"


def stop(p):
    if p.poll() is None:
        os.killpg(p.pid,signal.SIGINT)
        try: p.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid,signal.SIGTERM)
            try:p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(p.pid,signal.SIGKILL);p.wait(timeout=10)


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
        self.procs=[];self.logs={};self.count=0
        # The practice repository isn't on GitHub. Git reads this run's own copy in its place, and no other repository.
        self.hub=root/"hub"
        (self.home/"gitconfig").write_text(f'[url "file://{self.hub}/"]\n\tinsteadOf = https://github.com/\n')
        self.npm=npm;self.port=None
        self.checkout=self.install(self.pack(ROOT,"checkout"),"checkout")
        self.cli=self.checkout

    def pack(self,source,name):
        out=self.root/("pack-"+name);out.mkdir()
        self.call(self.npm,"pack",*([] if source==ROOT else [source]),"--pack-destination",str(out),cwd=ROOT if source==ROOT else self.root,timeout=180)
        packs=list(out.glob("*.tgz"))
        if len(packs)!=1:raise Blocked("expected exactly one package of "+name)
        return packs[0]

    def install(self,package,name):
        to=self.root/("installed-"+name)
        self.call(self.npm,"install","--ignore-scripts","--prefix",str(to),str(package),timeout=180)
        cli=str(to/"node_modules/.bin/dalan");self.call(cli,"--version")
        return cli

    def call(self,*args,cwd=None,timeout=40,expected=0):
        self.count+=1
        p=subprocess.run(args,cwd=cwd or self.root,env=self.env,text=True,capture_output=True,timeout=timeout)
        # Logs of local synthetic trial can contain generated connection credentials; do not retain them.
        safe=lambda s:re.sub(r'(?i)(?:Bearer\s+|(?:code|token|secret)[=: ]+)[A-Za-z0-9._-]{6,}',"[fixture-redacted]",s)
        # Pairing/status replies can carry resource URLs; preserve only the exit for connect commands.
        out = "[connection details withheld]" if len(args)>1 and args[1]=="connect" else safe(p.stdout)+"\n"+safe(p.stderr)
        (self.evidence/f"{self.count:02d}.txt").write_text(f"argv={args[1:]}\nexit={p.returncode}\n"+out)
        if p.returncode!=expected:raise Failed(f"{args[0]} {args[1]} exit {p.returncode}")
        return p.stdout

    def dalan(self,*args,**kwargs):return self.call(self.cli,*args,**kwargs)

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

    def start_trial(self):
        # src/try.mjs:788, 813: wait for real self-check and the queued own-worker job.
        if self.port is None:
            with socket.socket() as s:
                s.bind(("127.0.0.1",0));self.port=s.getsockname()[1]
        self.bridge=self.start("trial",self.cli,"try","--local","--home",str(self.trial),"--port",str(self.port))
        self.wait(lambda:"Self-check passed" in self.raw("trial") and "Waiting for your worker." in self.raw("trial"),
                  "trial self-check")
        m=re.search(r"Job (req_[0-9a-f-]+) is queued for your worker",self.raw("trial"))
        if not m:raise Failed("trial did not name its queued first job")
        self.first_id=m.group(1)
        copy=self.hub/DEMO
        if not copy.exists():
            self.call("git","clone","--bare",str(self.trial/"demo/hello.git"),str(copy))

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
        self.dalan("wait", self.first_id, "--timeout","60",timeout=70)
        connections=json.loads(self.dalan("connect","list","--json"))["connections"]
        claim("connection-listed",sum(c.get("worker")=="local" and c.get("revoked_at") is None for c in connections)==1,"exactly one active local worker connection","active local connection count "+str(sum(c.get("worker")=="local" and c.get("revoked_at") is None for c in connections)))
        row=json.loads(self.dalan("get",self.first_id,"--json"))
        claim("connected",row.get("status")=="finished" and row.get("report",{}).get("outcome")=="completed",
              "the owned worker completes the initially queued job",row.get("status"))

    def stop_all(self):
        for p in reversed(self.procs):stop(p)
        self.procs=[]

    def close(self):
        self.stop_all()
        for name,(path,log,_) in self.logs.items():
            log.close()
            # Keep what each terminal said, but no line with an address, an approval code or a key.
            lines=[x for x in path.read_text(errors="replace").splitlines() if not re.search(r"https?://|\bcode\b|\bkey\b|secret|token",x,re.I)]
            (self.evidence/(name+".summary.txt")).write_text("\n".join(lines[-60:]))


def files_in(home):
    return sorted(str(p.relative_to(home)) for p in home.rglob("*") if not p.is_dir() and p.relative_to(home).parts[0] not in ("cache","tmp"))


def install(run):
    before=files_in(run.home)
    run.start_trial()
    claim("install-and-first-job/self-check","Self-check passed" in run.raw("trial"),"a passed self-check","none")
    status=json.loads(run.dalan("status","--json"))
    claim("install-and-first-job/status",bool(status.get("by_worker",{}).get("local")) and status.get("paused") is not True,
          "a running bridge with one worker, local",sorted(status.get("by_worker",{})))
    run.stop_all()
    new=[f for f in files_in(run.home) if f not in before]
    claim("install-and-first-job/leaves-your-home-alone",not new,"no new file in the home folder",new[:5])


def connect(run):
    run.start_trial()
    run.worker("connect-a-worker")


def send(run):
    """Submit one job that asks for a random word; return its ID and the word."""
    sha=run.call("git","-C",str(run.hub/DEMO),"rev-parse","refs/heads/main").strip()
    id="verify-"+uuid.uuid4().hex[:20];word="VERIFY_WORD_"+uuid.uuid4().hex[:16].upper()
    job=run.root/(id+".json")
    job.write_text(json.dumps({"schema_version":1,"request_id":id,"brief":f"Replace README.md with exactly {word} and newline. Report the word.","inputs":[{"github_repo":DEMO,"base_sha":sha}],"execution_scope":"implementation","scope_paths":["README.md"],"expected_output":"One README patch and fixture report."}))
    run.dalan("submit","--worker","local","--execution","none","--deliver","none","--consumer","owner-digest","--file",str(job),"--json")
    return id,word


def returned(run,claims,id,word):
    """The person reads the report, applies the patch to their own clone and finds the job once in the list."""
    row=json.loads(run.dalan("get",id,"--json"))
    claim(claims+"-report",exact_report(row,id,word),"the finished report with this job's word",f"{row.get('status')}, {str((row.get('report') or {}).get('result'))[:160]!r}")
    clone=run.root/(id+"-applied-"+uuid.uuid4().hex[:6])
    run.call("git","clone",str(run.hub/DEMO),str(clone))
    run.dalan("apply",id,"--dir",str(clone))
    claim(claims+"-patch",exact_file(clone,word),"only README.md changed, with this job's word",run.call("git","-C",str(clone),"status","--short").strip())
    jobs=json.loads(run.dalan("jobs","--json","--status","finished","--since","all"))["jobs"]
    n=sum(j.get("request_id")==id for j in jobs)
    claim(claims+"-listed-once",n==1,"one finished entry",n)


def result(run):
    run.start_trial();run.worker()
    run.dalan("worker","allow","local",DEMO)
    for n in ("first","second"):
        id,word=send(run)
        run.dalan("wait",id,"--timeout","90",timeout=100)
        returned(run,"send-a-job-and-get-the-result/"+n,id,word)


def update(run):
    # What the released version wrote, this checkout must keep. DALAN_FROM names another version or package to come from.
    name="update-keeps-jobs/"
    run.cli=run.install(run.pack(os.environ.get("DALAN_FROM","@tnunamak/dalan@latest"),"released"),"released")
    run.start_trial();run.worker()
    run.dalan("worker","allow","local",DEMO)
    done,done_word=send(run)
    run.dalan("wait",done,"--timeout","90",timeout=100)
    returned(run,name+"before",done,done_word)
    stop(run.runner);run.procs.remove(run.runner)
    waiting,waiting_word=send(run)
    run.stop_all()
    run.cli=run.checkout
    run.start_trial()
    returned(run,name+"finished-job",done,done_word)
    row=json.loads(run.dalan("get",waiting,"--json"))
    claim(name+"waiting-job-still-waits",row.get("status")=="queued","queued",row.get("status"))
    run.worker()
    run.dalan("worker","allow","local",DEMO)
    run.dalan("wait",waiting,"--timeout","90",timeout=100)
    returned(run,name+"waiting-job",waiting,waiting_word)


def offline():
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
        assert exact_file(root,word) and word in p.stdout and not exact_file(root,"wrong")
    print("PASS offline/compare-code-report-home-worker-and-git")


JOURNEYS={"install-and-first-job":install,"connect-a-worker":connect,"send-a-job-and-get-the-result":result,
          "update-keeps-jobs":update}


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument("journey",choices=["offline","all",*JOURNEYS])
    p.add_argument("--evidence-dir",type=Path)
    args=p.parse_args()
    if args.journey=="offline":offline();return 0
    if args.evidence_dir is None:p.error("--evidence-dir required")
    args.evidence_dir.mkdir(parents=True,exist_ok=True)
    rc=0
    for name in JOURNEYS if args.journey=="all" else [args.journey]:
        evidence=Path(tempfile.mkdtemp(prefix=name+"-",dir=args.evidence_dir))
        try:
            with tempfile.TemporaryDirectory(prefix="dv-") as tmp:
                run=Run(Path(tmp),evidence)
                try:JOURNEYS[name](run)
                finally:run.close()
        except (Blocked,Failed,OSError,ValueError,KeyError,subprocess.TimeoutExpired) as err:
            print(f"{'BLOCKED' if isinstance(err,Blocked) else 'FAIL'} {name}/journey: {err}",flush=True)
            rc=max(rc,2 if isinstance(err,Blocked) else 1)
    return rc


if __name__=="__main__":raise SystemExit(main())
