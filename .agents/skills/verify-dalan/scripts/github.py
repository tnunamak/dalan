"""GitHub, as far as Dalan asks for it with `gh`: pull requests, their checks and logs, who pushed. The branches are those of a bare repository on this computer.

As a program (`github.py STATE HUB ARGUMENTS...`) it is that `gh`. The journeys change the state through `Forge`."""
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys

LOGIN,LOGIN_ID="fixture-publisher",4711
MOVED="2026-01-02T03:04:05Z"


def git(repository,*args):return subprocess.run(["git","--git-dir",str(repository),*args],capture_output=True,text=True,check=True).stdout.strip()


class Forge:
    def __init__(self,root,hub):
        self.hub=hub;self.state=root/"github.json";tools=root/"tools";tools.mkdir()
        self.write({"pulls":[],"base_failures":[]})
        self.gh=tools/"gh";self.git=tools/"git"
        self.gh.write_text(f"#!/bin/sh\nexec {shlex.join([sys.executable,__file__,str(self.state),str(hub)])} \"$@\"\n")
        # Dalan publishes with settings of its own, so the address of this run's copy must come with the program.
        (tools/"gitconfig").write_text(f'[url "file://{hub}/"]\n\tinsteadOf = https://github.com/\n')
        # Dalan looks whether the owner's clone pushes to GitHub: that question gets the address as it is written there.
        self.git.write_text("#!/bin/sh\ncase \" $* \" in *\" get-url \"*) GIT_CONFIG_GLOBAL=/dev/null exec /usr/bin/git \"$@\";; esac\n"
                            f"GIT_CONFIG_GLOBAL={shlex.quote(str(tools/'gitconfig'))} GIT_ALLOW_PROTOCOL=file exec /usr/bin/git \"$@\"\n")
        for tool in (self.gh,self.git):tool.chmod(0o700)

    def read(self):return json.loads(self.state.read_text())
    def write(self,state):self.state.write_text(json.dumps(state))
    def pulls(self):return self.read()["pulls"]
    def problems(self):
        """What the stand-in was asked and could not answer."""
        log=Path(str(self.state)+".problems");return log.read_text() if log.exists() else ""
    def branches(self,repo):return git(self.hub/repo,"for-each-ref","--format=%(refname:short)","refs/heads").split()

    def set(self,number,**change):
        state=self.read()
        next(p for p in state["pulls"] if p["number"]==number).update(change)
        self.write(state)

    def base_fails(self,*names):
        state=self.read();state["base_failures"]=list(names);self.write(state)

    def merge(self,repo,number):
        """Merge as a person does on the site; return the new commit of main."""
        pull=next(p for p in self.pulls() if p["number"]==number)
        head=git(self.hub/repo,"rev-parse","refs/heads/"+pull["head"])
        git(self.hub/repo,"update-ref","refs/heads/main",head);self.set(number,state="MERGED",merged=head)
        return head


def check(number,item):
    """`item` is [name, conclusion]; no conclusion means that it still runs."""
    name,conclusion=item
    return {"__typename":"CheckRun","name":name,"workflowName":"Tests","status":"COMPLETED" if conclusion else "IN_PROGRESS","conclusion":conclusion or "",
            "detailsUrl":f"https://github.com/fixture/actions/runs/{number}/job/{number}"}


def main(state_file,hub,args):
    try:answer(state_file,hub,args)
    except Exception as problem:  # the run's evidence says what the stand-in could not do
        with open(state_file+".problems","a") as log:log.write(f"{args[:6]}: {problem!r}\n")
        raise


def answer(state_file,hub,args):
    state=json.loads(Path(state_file).read_text())
    def option(name,default=None):return args[args.index(name)+1] if name in args else default
    def done(value,headers=False):
        text=value if isinstance(value,str) else json.dumps(value)
        if option("--jq"):text=subprocess.run(["jq","-r",option("--jq")],input=text,capture_output=True,text=True,check=True).stdout
        print("HTTP/2.0 200 OK\n\n"+text if headers else text.rstrip("\n"));raise SystemExit(0)
    def fail(text):
        with open(state_file+".problems","a") as log:log.write(f"{args[:6]}: {text}\n")
        print(text,file=sys.stderr);raise SystemExit(1)
    def head(repo,pull):return git(Path(hub)/repo,"rev-parse","refs/heads/"+pull["head"])
    def shown(repo,pull):
        owner=repo.split("/")[0]
        return {"number":pull["number"],"headRefName":pull["head"],"headRefOid":head(repo,pull),"baseRefName":pull["base"],"state":pull["state"],"isDraft":True,"title":pull["title"],
                "mergedAt":MOVED if pull["state"]=="MERGED" else None,"mergeCommit":{"oid":pull["merged"]} if pull.get("merged") else None,"url":f"https://github.com/{repo}/pull/{pull['number']}",
                "headRepositoryOwner":{"login":owner},"isCrossRepository":False,"author":{"login":LOGIN},"mergeable":pull.get("mergeable","MERGEABLE"),
                "statusCheckRollup":[check(pull["number"],c) for c in pull.get("checks",[])]}
    def one(repo,number):return next((p for p in state["pulls"] if p["repo"]==repo and p["number"]==int(number)),None) or fail("Could not resolve to a PullRequest")

    if args[:2]==["auth","status"]:done("Logged in to github.com account "+LOGIN)
    if args[:2]==["repo","view"]:done({"defaultBranchRef":{"name":"main"}})
    if args[0]=="pr":
        repo="/".join((option("--repo") or fail("no --repo")).split("/")[-2:])  # Dalan also names the host
        if args[1]=="create":
            if "--draft" not in args:fail("the fixture opens drafts only")
            number=len(state["pulls"])+1
            pull={"repo":repo,"number":number,"head":option("--head"),"base":option("--base"),"title":option("--title"),"body":option("--body"),"state":"OPEN","checks":[]}
            head(repo,pull);git(Path(hub)/repo,"symbolic-ref",f"refs/pull/{number}/head","refs/heads/"+pull["head"])  # GitHub keeps this name for each pull request
            state["pulls"].append(pull);Path(state_file).write_text(json.dumps(state))
            done(f"https://github.com/{repo}/pull/{number}")
        if args[1]=="view":done(shown(repo,one(repo,args[2])))
        if args[1]=="list":
            wanted={"all":("OPEN","CLOSED","MERGED"),"open":("OPEN",),"closed":("CLOSED",),"merged":("MERGED",)}[option("--state","open")]
            done([shown(repo,p) for p in state["pulls"] if p["repo"]==repo and p["state"] in wanted and option("--head",p["head"])==p["head"] and option("--base",p["base"])==p["base"]])
    if args[0]=="run":
        if args[1]=="list":done([{"databaseId":1,"workflowName":"Tests","conclusion":"failure" if state["base_failures"] else "success","createdAt":MOVED}])
        if "--log-failed" in args:
            log=next((p.get("log") for p in state["pulls"] if str(p["number"])==option("--job")),None)
            done("\n".join(f"unit\tRun tests\t{MOVED} {line}" for line in log.splitlines())) if log else fail("log not found")
        if args[1]=="view":done({"jobs":[{"name":n,"conclusion":"failure"} for n in state["base_failures"]]})
    if args[0]=="api":
        route=next(a for a in args[1:] if a=="user" or "/" in a and not a.startswith("Accept"));path,_,query=route.partition("?");part=path.split("/")
        if path=="user" or part[0]=="users" and part[1].lower()==LOGIN:done({"login":LOGIN,"id":LOGIN_ID})
        if part[0]=="repos":
            repo="/".join(part[1:3]);rest=part[3:]
            if not rest:done({"full_name":repo,"visibility":"public","private":False,"id":1001,"owner":{"id":2002,"login":part[1]},"default_branch":"main"})
            if rest[:2]==["rules","branches"]:done([])
            if rest[0]=="branches":
                branch="/".join(rest[1:])
                known=subprocess.run(["git","--git-dir",str(Path(hub)/repo),"rev-parse","-q","--verify","refs/heads/"+branch],capture_output=True,text=True)
                done({"name":branch,"protected":False,"commit":{"sha":known.stdout.strip()}}) if known.returncode==0 else fail("gh: Branch not found (HTTP 404)")
            if rest[0]=="pulls" and len(rest)==2:
                pull=one(repo,rest[1]);side={"full_name":repo,"id":1001}
                done({"number":pull["number"],"html_url":f"https://github.com/{repo}/pull/{pull['number']}","state":"open" if pull["state"]=="OPEN" else "closed","draft":True,"user":{"login":LOGIN,"id":LOGIN_ID},
                      "head":{"ref":pull["head"],"sha":head(repo,pull),"repo":side},"base":{"ref":pull["base"],"repo":side}})
            if rest[0]=="activity":
                pull=next((p for p in state["pulls"] if p["repo"]==repo and p["head"].replace("/","%2F") in query),None)
                done([{"ref":"refs/heads/"+pull["head"],"activity_type":"branch_creation","timestamp":MOVED,"before":"0"*40,"after":head(repo,pull),"actor":{"id":LOGIN_ID,"login":LOGIN}}] if pull else [],headers="--include" in args)
            if rest[0]=="commits" and rest[-1]=="check-runs":
                pull=next((p for p in state["pulls"] if p["repo"]==repo and head(repo,p)==rest[1]),None)
                runs=[{**check(pull["number"],c),"conclusion":(c[1] or "").lower() or None,"status":"completed" if c[1] else "in_progress","html_url":f"https://github.com/{repo}/runs/{pull['number']}"} for c in (pull or {}).get("checks",[])]
                done({"total_count":len(runs),"check_runs":runs})
    fail("the fixture GitHub does not know: "+" ".join(args[:3]))


if __name__=="__main__":main(sys.argv[1],sys.argv[2],sys.argv[3:])
