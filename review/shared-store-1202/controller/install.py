#!/usr/bin/python3
"""Prepare persistent user unit files for an already pinned managed home."""
import argparse
import ctypes
import os
from pathlib import Path
import re
import sys
from uuid import uuid4

from promotion import Installation, atomic, lease, read, sync

ENTRY = Path(__file__).with_name("promotion.py")
KEEP = re.compile(r"^(?:Environment|EnvironmentFile|PassEnvironment|UnsetEnvironment|Nice|IOSchedulingClass|IOSchedulingPriority|MemoryLow|CPUWeight)=")


def unit_settings(files):
    kept = []
    for file in files:
        section = ""
        for line in file.read_text().splitlines():
            if line.startswith("["):
                section = line
            elif section == "[Service]" and KEEP.match(line):
                if line.endswith("\\"):
                    raise ValueError("continued service environment directive requires manual qualification")
                kept.append(line)
    return "\n".join(kept)


def render(config, settings=""):
    prefix = config["prefix"]
    root = config["home"] + ".promotion"
    pre = f'/usr/bin/python3 -B "{ENTRY}"'
    invoke = lambda command: f'{pre} {command} "{root}"'
    resources = config.get("resources", "")
    runner = f"""[Service]
Type=exec
UMask=0077
KillMode=control-group
TimeoutStartSec=2s
TimeoutStopSec=3s
{resources}
"""
    retries = "[Unit]\nStartLimitIntervalSec=0\n"
    writer = retries + runner + f"""{settings}
ExecStart={invoke("writer")} %i
Restart=on-failure
RestartSec=1s
RestartPreventExitStatus=78
"""
    recover = retries + runner + f"""{settings}
ExecStart={invoke("recover")}
TimeoutStartSec=1s
RuntimeMaxSec={90 if config.get("first_cutover") is True else 15}s
TimeoutStopSec=2s
SuccessExitStatus=75
"""
    promote = retries + runner + f"""{settings}
ExecStart={invoke("promote")}
ExecStopPost=-{invoke("post")}
RuntimeMaxSec=70s
SuccessExitStatus=75
"""
    timer = f"""[Unit]
Description=Reopen the selected Dalan generation

[Timer]
Unit={prefix}-recover.service
OnBootSec=1s
OnCalendar=*-*-* *:*:00/3
AccuracySec=100ms
Persistent=true

[Install]
WantedBy=timers.target
"""
    # The existing real service name is retained as a stable dependency for
    # the socket proxy. It can start only recovery, never a retired runtime.
    front = f"""[Unit]
Wants={prefix}-recover.timer {prefix}-recover.service
[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=
ExecStartPre=
ExecStart=
ExecStart=/usr/bin/true
Restart=no
"""
    update = f"""[Unit]
Description=Reconcile Dalan using the managed generation journal
Wants={prefix}-recover.service
[Service]
ExecStartPre=
ExecStart=
ExecStart=/usr/bin/true
"""
    return {
        f"{prefix}-writer@.service":writer,
        f"{prefix}-recover.service":recover,
        f"{prefix}-promote.service":promote,
        f"{prefix}-recover.timer":timer,
        f"{prefix}.service.d/99-managed.conf":front,
        f"{prefix}-update.service.d/99-managed.conf":update,
    }


def exchange(left, right):
    libc = ctypes.CDLL(None, use_errno=True)
    args = (-100, os.fsencode(left), -100, os.fsencode(right), 2)
    if libc.renameat2(*args):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    for parent in {left.parent,right.parent}:
        sync(parent)


CLIENT_ENTRIES = {
    ".local/share/dalan/receipts": "receipts",
    ".local/share/dalan/artifact-index": "artifact-index",
    ".local/state/dalan/acp": "acp",
    ".config/dalan/acp-secret": "acp-secret",
}


def move_client_state(control, old, *, rollback=False):
    for relative,name in CLIENT_ENTRIES.items():
        original = old / relative
        client = control.root / "client" / name
        source, target = (client,original) if rollback else (original,client)
        if not os.path.lexists(source):
            continue
        if source.is_symlink() or os.path.lexists(target):
            raise ValueError(f"conflicting or indirect client entry: {name}")
        target.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        source.rename(target)
        sync(source.parent)
        sync(target.parent)


def switch_existing(control):
    # Execute only after the named old service, updater and cooperating
    # external entry points are stopped by the cutover operator.
    home = control.home
    old = control.generations / "old"
    bootstrap = control.root / "bootstrap.json"
    current = home / "current"
    with lease(control.root,"transition.lock"), lease(control.root,"writer.lock"):
        if not bootstrap.exists():
            if home.is_symlink() or not home.is_dir() or not current.is_symlink():
                raise ValueError("expected the original managed service home")
            atomic(bootstrap, {"current":os.readlink(current),
                               "writer":{"release":"old","home":str(old),"instance":uuid4().hex,"epoch":uuid4().hex}})
        handoff = read(bootstrap)
        if not home.is_symlink():
            if not old.is_symlink():
                old.symlink_to(old)
                sync(old.parent)
            exchange(home,old)
        if home.resolve(strict=True)!=old:
            raise ValueError("unexpected bootstrap generation")
        marker=old/".dalan-managed-home"
        if not marker.exists():
            marker.touch(mode=0o600)
            sync(marker)
        move_client_state(control,old)
        tmp=current.with_name(".current-"+uuid4().hex)
        tmp.symlink_to(control.config["releases"]["old"])
        tmp.replace(current)
        sync(old)
        if not control.journal.exists():
            atomic(control.journal,{"phase":"old","writer":handoff["writer"],"minimum_reader":0,"feature_writes":False})


def rollback_existing(control):
    # The operator must quiesce and stop all managed runtime instances and
    # their retry timer before using this before-candidate bootstrap rollback.
    home=control.home
    old=control.generations/"old"
    with lease(control.root,"transition.lock"), lease(control.root,"writer.lock"):
        if control.journal.exists():
            state=control.state()
        elif (control.root/"bootstrap.json").exists():
            # No managed writable boot can proceed without a journal.
            state={"phase":"old","writer":read(control.root/"bootstrap.json")["writer"]}
        elif not home.is_symlink():
            return
        else:
            raise ValueError("bootstrap record is missing")
        if state["phase"]!="old" or Path(state["writer"]["home"])!=old:
            raise ValueError("bootstrap rollback requires reconciled OLD")
        if not home.is_symlink():
            if not home.is_dir():
                raise ValueError("rollback destination is missing")
            if old.is_symlink():
                old.unlink()
                sync(old.parent)
            return
        move_client_state(control,old,rollback=True)
        current=old/"current"
        tmp=current.with_name(".current-"+uuid4().hex)
        tmp.symlink_to(read(control.root/"bootstrap.json")["current"])
        tmp.replace(current)
        (old/".dalan-managed-home").unlink(missing_ok=True)
        sync(old)
        if home.is_symlink():
            exchange(home,old)
        if old.is_symlink():
            old.unlink()
            sync(old.parent)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("mode",choices=["render","prepare","switch-existing","rollback-existing"])
    parser.add_argument("config",type=Path)
    parser.add_argument("--output",type=Path)
    parser.add_argument("--service-fragment",type=Path,action="append",default=[])
    args=parser.parse_args()
    os.umask(0o077)
    config=read(args.config)
    root=Path(config["home"]+".promotion")
    if args.mode=="render":
        if not args.output:
            parser.error("--output is required")
        for name, contents in render(config,unit_settings(args.service_fragment)).items():
            file=args.output/name
            file.parent.mkdir(parents=True,exist_ok=True)
            with file.open("x") as dest:
                dest.write(contents)
    elif args.mode=="prepare":
        root.mkdir(mode=0o700)
        for name in ("generations","client"):
            (root/name).mkdir(mode=0o700)
        for name in ("transition.lock","writer.lock","activation.lock"):
            (root/name).touch(mode=0o600,exist_ok=False)
            sync(root/name)
        atomic(root/"config.json",config)
        sync(root.parent)
    elif args.mode=="switch-existing":
        switch_existing(Installation(root))
    else:
        rollback_existing(Installation(root))


if __name__=="__main__":
    main()
