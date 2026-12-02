#!/usr/bin/python3
"""Persistent user-systemd promotion and reconciliation for one managed home."""
import contextlib
import fcntl
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import time
from dataclasses import asdict
from uuid import uuid4

import dbus
from systemd_activation import PrivateUserSystemd, Unconfirmed, UserSystemd, monotonic_us, remaining

PHASES = {"old", "armed", "stop", "stage", "candidate"}
AUTHORITY_SECONDS = 70
RECOVERY_SECONDS = 14
GLOBAL_SECONDS = 120


def event(kind, **fields):
    print(json.dumps({"event": kind, **fields}), flush=True)


def read(file):
    with open(file) as source:
        return json.load(source)


def sync(file):
    fd = os.open(file, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def cut(point):
    # Only an installer-marked private test installation can request faults.
    faults = {os.environ.get("DALAN_PRIVATE_FAULT"),os.environ.get("DALAN_PRIVATE_SECOND_FAULT")}
    failure = point + "-fail"
    selected = point if point in faults else failure if failure in faults else None
    if selected and control.test:
        flag = control.root / ("used-" + selected)
        try:
            flag.touch(mode=0o600, exist_ok=False)
        except FileExistsError:
            return
        event("fault-cut", point=selected)
        if selected==failure:
            raise Unconfirmed("injected owner failure")
        os.kill(os.getpid(), signal.SIGKILL)


def atomic(file, value, label=None):
    if file.name == "journal.json":
        level = value.get("minimum_reader", 0)
        if type(level) is not int or level not in (0, 1) or (value.get("feature_writes", False) and level != 1):
            raise Unconfirmed("invalid vocabulary advance")
        if level==1 and value["writer"]["release"]!="candidate":
            raise Unconfirmed("OLD cannot be selected after L1")
        if file.exists() and level < read(file).get("minimum_reader", 0):
            raise Unconfirmed("minimum reader cannot decrease")
    temp = file.with_name(f".{file.name}.{uuid4().hex}")
    try:
        with temp.open("x") as stream:
            json.dump(value, stream)
            stream.flush()
            if label:
                cut(label + "-before-file-sync")
            os.fsync(stream.fileno())
            if label:
                cut(label + "-after-file-sync")
        temp.replace(file)
        if label:
            cut(label + "-after-rename")
        sync(file.parent)
        if label:
            cut(label + "-after-parent-sync")
    finally:
        temp.unlink(missing_ok=True)


@contextlib.contextmanager
def lease(root, name, deadline=None):
    fd = os.open(root / name, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if deadline is None:
                    raise
                try:
                    time.sleep(min(.05, remaining(deadline)))
                except Unconfirmed:
                    raise BlockingIOError("lease wait elapsed") from None
        held, fixed = os.fstat(fd), (root / name).lstat()
        if (held.st_dev, held.st_ino) != (fixed.st_dev, fixed.st_ino):
            raise Unconfirmed("managed lock inode replaced")
        yield fd
    finally:
        os.close(fd)


class Admin(http.client.HTTPConnection):
    def __init__(self, address, timeout):
        super().__init__("localhost", timeout=timeout)
        self.address = str(address)

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.address)


class Installation:
    def __init__(self, root):
        self.root = Path(root)
        st = self.root.lstat()
        if self.root != self.root.resolve() or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise Unconfirmed("managed control directory is not private and canonical")
        self.config = read(self.root / "config.json")
        self.home = Path(self.config["home"])
        self.generations = self.root / "generations"
        self.journal = self.root / "journal.json"
        self.marker = self.root / "marker.json"
        self.prefix = self.config["prefix"]
        if str(self.root) != str(self.home) + ".promotion" or not re.fullmatch(r"dalan-[a-z0-9-]+", self.prefix):
            raise Unconfirmed("invalid installation identity")
        self.test = ((self.root / "private-test").is_file()
                     and self.root.is_relative_to(Path(self.config["test_parent"]))
                     if self.config.get("test_parent") else False)

    def unit(self, instance):
        if not re.fullmatch(r"[0-9a-f]{32}", instance):
            raise Unconfirmed("invalid writer instance")
        return f"{self.prefix}-writer@{instance}.service"

    def state(self):
        state = read(self.journal)
        if state["phase"] not in PHASES:
            raise Unconfirmed("invalid journal phase")
        for key in ("writer", "old", "staged"):
            if key not in state:
                continue
            writer = state[key]
            self.unit(writer["instance"])
            if (Path(writer["home"]).parent != self.generations
                    or not re.fullmatch(r"[0-9a-f]{32}", writer["epoch"])
                    or writer["release"] not in {"old", "candidate"}):
                raise Unconfirmed("invalid journal writer")
        if state["phase"] == "candidate" and state["decision"]["epoch"] != state["writer"]["epoch"]:
            raise Unconfirmed("invalid candidate decision")
        level = state.get("minimum_reader", 0)
        if level not in (0, 1) or not isinstance(state.get("feature_writes", False), bool):
            raise Unconfirmed("invalid durable vocabulary")
        if state.get("feature_writes", False) and level != 1:
            raise Unconfirmed("feature writes require reader L1")
        if level == 1 and state["writer"]["release"] != "candidate":
            raise Unconfirmed("OLD is permanently retired after L1")
        return state

    def point(self, writer):
        target = Path(writer["home"])
        if target.resolve(strict=True) != target or not target.is_dir():
            raise Unconfirmed("invalid generation directory")
        current = target / "current"
        release = self.config["releases"][writer["release"]]
        if not current.is_symlink() or os.readlink(current) != release:
            link = target / (".current-" + uuid4().hex)
            try:
                link.symlink_to(release)
                link.replace(current)
                sync(target)
            finally:
                link.unlink(missing_ok=True)
        if self.home.is_symlink() and self.home.resolve() == target:
            return
        if self.home.exists() and not self.home.is_symlink():
            raise Unconfirmed("first cutover has not installed the logical home link")
        tmp = self.home.with_name(f".{self.home.name}-{uuid4().hex}")
        try:
            tmp.symlink_to(target)
            tmp.replace(self.home)
            sync(self.home.parent)
        finally:
            tmp.unlink(missing_ok=True)

    def require_runtime_ownership(self):
        # Durable first-install rollback ownership survives operator crashes.
        if os.path.lexists(self.root / "first-cutover-rollback.json"):
            raise Unconfirmed("first-install rollback owns runtime restoration")

    def launch(self, instance):
        with lease(self.root, "activation.lock"), lease(self.root, "writer.lock") as fd:
            self.require_runtime_ownership()
            state = self.state()
            writer = state["writer"]
            if (writer["instance"] != instance or state["phase"] == "stop"
                    or self.home.resolve(strict=True) != Path(writer["home"])):
                raise Unconfirmed("stale writer refused before opening Dalan state")
            node = self.config["node"]
            source = Path(self.config["releases"][writer["release"]])
            pin = self.config["release_refs"][writer["release"]]
            if (not re.fullmatch(r"[0-9a-f]{40}",pin) or source.resolve(strict=True)!=source
                    or (source/".dalan-managed-release").read_text().strip()!=pin):
                raise Unconfirmed("configured release does not match its pin")
            os.chdir(source)
            os.set_inheritable(fd, True)
            environment = dict(os.environ, HOME=str(self.home), DALAN_WRITER_ROOT=str(self.root),
                               DALAN_WRITER_INSTANCE=instance, DALAN_WRITER_EPOCH=writer["epoch"],
                               DALAN_WRITER_FD=str(fd))
            event("writer-lease", instance=instance, epoch=writer["epoch"])
            os.execve(node, [node, str(source / "src/server.mjs")], environment)

    def admin(self, route, deadline, body=None, *, preview=False):
        timeout = min(2.0, remaining(deadline))
        con = Admin(self.config["socket"], timeout)
        signal.setitimer(signal.ITIMER_REAL, timeout)
        try:
            # The owner key stays on its host and only goes to the local native admin socket.
            key = (self.home / self.config["config_dir"] / "operator.key").read_text().strip()
            headers = {"content-type": "application/json", "x-operator-key": key}
            if preview:
                headers["x-dalan-promotion-preview"] = "1"
            con.request("GET" if body is None else "POST", route,
                        None if body is None else json.dumps(body), headers)
            reply = con.getresponse()
            return reply.status, json.loads(reply.read(1024 * 1024))
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            con.close()

    def preview(self, deadline, request, *, staged=False):
        probe = {
            "owner_token": "noncredential-preview-value", "delivery": "none",
            "assignment": {"request_id": request, "schema_version": 1, "inputs": [],
                           "brief": "Read the deployment health status and summarize it.",
                           "expected_output": "A short plain text health status.",
                           "execution_scope": "Read-only health inspection"},
        }
        if worker := self.config.get("probe_worker"):
            probe["worker"] = worker
        code, result = self.admin("/submit-preview", deadline, probe, preview=staged)
        return (code == 200 and result.get("stored") is False and result.get("dry_run") is True
                and result.get("request_id") == request and result.get("verdict") == "admissible"
                and result.get("blocking") is not True)

    def ready(self, manager, instance, deadline, *, staged=False):
        unit = self.unit(instance)
        before = manager.capture(unit, deadline)
        code, health = self.admin("/service-check", deadline)
        if code != 200 or not health.get("self_check"):
            return None
        request = "promotion_preview_" + uuid4().hex
        if not self.preview(deadline, request, staged=staged):
            return None
        if not staged:
            code, proof = self.admin(f"/admission?id={request}", deadline)
            if code != 200 or proof.get("exists") is not False:
                return None
        return before if manager.capture(unit, deadline) == before else None

    def preflight(self, deadline):
        command([self.config["node"], str(Path(__file__).with_name("inspect-state.mjs")),
                 "preflight", str(self.root)], phase_deadline(deadline, 8))

    def drain_or_prove_absent(self, manager, writer, deadline):
        # Called under activation ownership: no replacement invocation can start during this proof.
        try:
            drain_by=phase_deadline(deadline,4)
            code, report=self.admin("/quiesce",drain_by,{"on":True})
            if code!=200 or not report.get("on"):
                raise Unconfirmed("committed writer did not accept drain")
            def drained():
                code, report=self.admin("/quiesce",drain_by)
                return code==200 and report.get("on") and all(report[key]==0 for key in
                    ("admitted_in_flight","delivery_in_flight","host_checks_unverified"))
            await_condition(drained,drain_by)
            return
        except (Unconfirmed,OSError,http.client.HTTPException,TimeoutError):
            pass
        unit=self.unit(writer["instance"])
        current=status(manager,unit,deadline)
        if current and (int(current.get("MainPID",0))!=0 or
                current["ActiveState"] not in {"inactive","failed"} and current.get("SubState")!="auto-restart"):
            raise Unconfirmed("live committed writer has no confirmed drain")
        if any(job[1]==unit for job in manager.jobs(deadline)):
            raise Unconfirmed("committed writer has a pending job")
        if not Path("/sys/fs/cgroup/cgroup.controllers").is_file():
            raise Unconfirmed("unified cgroup mount unavailable")
        group=str(current.get("ControlGroup","")) if current else ""
        if group:
            if not group.startswith("/") or group=="/" or ".." in Path(group).parts:
                raise Unconfirmed("invalid absent-writer cgroup")
            events=Path("/sys/fs/cgroup")/group.lstrip("/")/"cgroup.events"
            if events.exists() and dict(line.split() for line in events.read_text().splitlines()).get("populated")!="0":
                raise Unconfirmed("committed writer cgroup remains populated")
        # A dead bridge is not evidence that an independently hosted check stopped.
        file=Path(writer["home"])/self.config["data_dir"]/"bridge.db"
        with contextlib.closing(sqlite3.connect(file.as_uri()+"?mode=ro",uri=True)) as db:
            pending=db.execute("SELECT count(*) FROM check_jobs WHERE status='running' OR stop_verified IS NOT 1").fetchone()[0]
        if pending:
            raise Unconfirmed("host checks lack stop proof")

    def reconcile(self, manager, state, deadline):
        cut("restore-before-reconcile")
        phase = state["phase"]
        writer = state["writer"]
        if phase == "candidate":
            sync(self.journal)
            sync(self.root)
            try:
                ready_by=phase_deadline(deadline,2)
                live=await_condition(lambda:self.ready(manager,writer["instance"],ready_by),ready_by)
                if live:
                    if self.needs_resolution(live):
                        atomic(self.root/"resolution.json",{"phase":"candidate","writer":writer,
                            "unit":live.unit,"invocation":live.invocation,"recovery":os.environ.get("INVOCATION_ID"),
                            "elapsed_s":((monotonic_us()-state["began"])/1_000_000
                                if state.get("began") and state.get("boot")==manager.boot else None)})
                    return
            except (Unconfirmed, OSError, dbus.DBusException, TimeoutError):
                pass
            phase = "stage"
        if phase != "old":
            with lease(self.root,"activation.lock",deadline):
                if state["phase"]=="candidate":
                    self.drain_or_prove_absent(manager,writer,deadline)
                # Old intent may already have been delivered. Never reuse that name.
                for key in ("writer", "old", "staged"):
                    if key in state:
                        quiet(manager, self.unit(state[key]["instance"]), deadline)
                with lease(self.root, "writer.lock", deadline):
                    cut("restore-with-lock")
                    cut("restore-after-holder-scan")
                    if self.marker.exists():
                        self.marker.replace(self.root / ("quarantined-" + uuid4().hex + ".json"))
                        sync(self.root)
                    target = "candidate" if state.get("minimum_reader",0) == 1 else "old"
                    writer = dict(state["writer"], release=target, epoch=uuid4().hex, instance=uuid4().hex)
                    self.point(writer)
                    cut("restore-after-pointer")
                    state = dict(state, phase="candidate" if target=="candidate" else "old", writer=writer,
                                 feature_writes=False)
                    if target=="candidate":
                        state["decision"]={"epoch":writer["epoch"],"invocation":None,"unit":self.unit(writer["instance"])}
                    atomic(self.journal, state, "restore-journal")
                    manager.units |= {self.unit(writer["instance"])}
        if self.home.resolve() != Path(writer["home"]):
            with lease(self.root, "writer.lock", deadline):
                self.point(writer)
        unit = self.unit(writer["instance"])
        if phase in {"old", "candidate"}:
            try:
                if not self.needs_resolution(manager.capture(unit, deadline)):
                    return
            except (Unconfirmed, OSError, dbus.DBusException):
                pass
        cut("restore-before-start")
        start(manager, unit, deadline)
        cut("boot-after-start")
        live = await_condition(lambda: self.ready(manager, writer["instance"], deadline), deadline)
        cut("restore-after-preview")
        elapsed = ((monotonic_us() - state["began"]) / 1_000_000
                   if state.get("began") and state.get("boot") == manager.boot else None)
        if self.needs_resolution(live):
            result = {"phase": state["phase"], "writer": writer, "unit": unit, "invocation": live.invocation,
                      "recovery": os.environ.get("INVOCATION_ID"), "elapsed_s": elapsed}
            atomic(self.root / "resolution.json", result)
            event("admission-confirmed", **result)

    def needs_resolution(self, live):
        try:
            previous = read(self.root / "resolution.json")
        except FileNotFoundError:
            return True
        return previous.get("invocation") != live.invocation

    def transition(self, manager, state, deadline):
        if state["phase"] != "old" or self.marker.exists():
            raise Unconfirmed("an existing transition must reconcile first")
        self.preflight(deadline)
        old = state["writer"]
        live = manager.capture(self.unit(old["instance"]), deadline)
        # Fail before downtime if the configured probe cannot admit on OLD.
        if not self.ready(manager, old["instance"], phase_deadline(deadline, 4)):
            raise Unconfirmed("baseline admission preview did not qualify")
        cut("before-arm")
        new = dict(release="candidate", epoch=uuid4().hex, instance=uuid4().hex,
                   home=old["home"])
        manager.units |= {self.unit(new["instance"])}
        state = dict(state, phase="armed", writer=old, old=old, staged=new, boot=manager.boot,
                     began=monotonic_us(), minimum_reader=state.get("minimum_reader",0),
                     feature_writes=False)
        (self.root / "resolution.json").unlink(missing_ok=True)
        atomic(self.journal, state, "armed")
        cut("after-arm")
        if self.test and os.environ.get("DALAN_PRIVATE_FAULT") == "old-writer-crash":
            manager._call(manager.manager.KillUnit, deadline, live.unit, "all", signal.SIGKILL, signature="ssi")
            cut("old-writer-crash")
        drain_by = phase_deadline(deadline, 7)
        code, report = self.admin("/quiesce", drain_by, {"on": True})
        if code != 200 or not report.get("on"):
            raise Unconfirmed("could not quiesce old")
        def drained():
            code, report = self.admin("/quiesce", drain_by)
            return code == 200 and report.get("on") and all(report[key] == 0 for key in
                ("admitted_in_flight", "delivery_in_flight", "host_checks_unverified"))
        await_condition(drained, drain_by)
        cut("after-drain")
        state["phase"] = "stop"
        atomic(self.journal, state, "stop")
        cut("before-stop")
        stop_by = phase_deadline(deadline, 6)
        request = manager.request_stop(live, stop_by)
        cut("after-stop-ipc")
        if manager.destination:
            receipt = manager.finish_stop(request, stop_by)
            atomic(self.root / "controlled-stop.json", asdict(receipt), "receipt")
        else:
            # Private manager peer clients cannot hold a bus-name-owned RefUnit.
            # Use convergence and do not attribute a controlled-stop receipt.
            await_condition(lambda: not manager.populated(live) and not manager.jobs(stop_by), stop_by)
            event("private-peer-stop-converged", unit=live.unit)
        cut("after-receipt")
        with lease(self.root, "writer.lock", phase_deadline(deadline, 3)) as fd:
            cut("clearance-with-lock")
            cut("after-clearance")
            # Shared-store promotion: no snapshot, byte comparison or restore in this window.
            if new["home"] != old["home"]:
                raise Unconfirmed("shared-store inode root changed")
            cut("after-snapshot")
            self.point(new)
            cut("stage-after-pointer")
            state.update(phase="stage", writer=new)
            atomic(self.journal, state, "stage")
        cut("after-stage")
        start(manager, self.unit(new["instance"]), deadline)
        cut("after-candidate-start")
        ready_by = phase_deadline(deadline, 12)
        candidate = await_condition(lambda: self.ready(manager, new["instance"], ready_by, staged=True), ready_by)
        decision = {"epoch": new["epoch"], "invocation": candidate.invocation, "unit": candidate.unit}
        if self.test and os.environ.get("DALAN_PRIVATE_STAGE_CONTENTION") == "1":
            atomic(self.root / "test-staged.json", decision)
            await_condition(lambda: (self.root / "test-release-stage").exists(), ready_by)
        atomic(self.marker, decision, "marker")
        cut("after-marker")
        if self.ready(manager, new["instance"], ready_by, staged=True) != candidate:
            raise Unconfirmed("candidate invocation changed before selection")
        state.update(phase="candidate", decision=decision)
        atomic(self.journal, state, "commit")
        cut("after-commit")
        event("candidate-decision", epoch=new["epoch"], invocation=candidate.invocation)

    def vocabulary(self, manager, state, deadline, enable):
        if state["phase"] != "candidate":
            raise Unconfirmed("vocabulary release requires selected candidate")
        # Drain and named process settlement precede restart. The durable advance is irreversible.
        drain_by=phase_deadline(deadline,7)
        code, report=self.admin("/quiesce",drain_by,{"on":True})
        if code!=200 or not report.get("on"):
            raise Unconfirmed("could not quiesce candidate")
        def drained():
            code, report=self.admin("/quiesce",drain_by)
            return code==200 and report.get("on") and all(report[key]==0 for key in
                ("admitted_in_flight","delivery_in_flight","host_checks_unverified"))
        await_condition(drained,drain_by)
        quiet(manager,self.unit(state["writer"]["instance"]),deadline)
        with lease(self.root,"writer.lock",deadline):
            writer=dict(state["writer"],instance=uuid4().hex,epoch=uuid4().hex)
            state=dict(state,writer=writer,minimum_reader=1 if enable else state.get("minimum_reader",0),
                       feature_writes=enable,
                       decision={"epoch":writer["epoch"],"invocation":None,"unit":self.unit(writer["instance"])})
            atomic(self.journal,state,"vocabulary")
            manager.units |= {self.unit(writer["instance"])}
        start(manager,self.unit(writer["instance"]),deadline)
        await_condition(lambda:self.ready(manager,writer["instance"],deadline),deadline)


def phase_deadline(deadline, seconds):
    return min(deadline, monotonic_us() + round(seconds * 1_000_000))


def command(args, deadline, **kwargs):
    return subprocess.run(args, check=True, timeout=remaining(deadline), **kwargs)


def await_condition(check, deadline):
    while True:
        remaining(deadline)
        try:
            if result := check():
                return result
        except (Unconfirmed, OSError, dbus.DBusException, http.client.HTTPException):
            pass
        time.sleep(min(.06, remaining(deadline)))


def status(manager, unit, deadline):
    try:
        return manager.state(unit, deadline)
    except dbus.DBusException as error:
        if error.get_dbus_name() != "org.freedesktop.systemd1.NoSuchUnit":
            raise
        manager.paths.pop(unit, None)
        return None


def start(manager, unit, deadline):
    manager._require_unit(unit)
    state = status(manager, unit, deadline)
    if state and state["ActiveState"] == "failed":
        manager._call(manager.manager.ResetFailedUnit, deadline, unit, signature="s")
    if not state or state["ActiveState"] not in {"active", "activating"}:
        manager._call(manager.manager.StartUnit, deadline, unit, "replace", signature="ss")


def quiet(manager, unit, deadline):
    manager._require_unit(unit)
    state = status(manager, unit, deadline)
    cgroup = str(state["ControlGroup"]) if state else ""
    if state or any(job[1] == unit for job in manager.jobs(deadline)):
        manager._call(manager.manager.StopUnit, deadline, unit, "replace", signature="ss")
    def settled():
        state = status(manager, unit, deadline)
        if (state and state["ActiveState"] not in {"inactive", "failed"}) or any(job[1] == unit for job in manager.jobs(deadline)):
            return False
        current_group = str(state["ControlGroup"]) if state else ""
        if current_group or cgroup:
            group = Path("/sys/fs/cgroup") / (current_group or cgroup).lstrip("/")
            try:
                return "populated 0" in (group / "cgroup.events").read_text().splitlines()
            except FileNotFoundError:
                return not group.exists()
        return True
    await_condition(settled, deadline)


def dispatch_first_cutover(mode, root):
    # Dispatch before Installation: ROOT can already have been quarantined.
    # No transition lease is held across exec; the wrapper takes its own leases.
    binding = Path(__file__).resolve().parent.parent / "first-cutover-recovery.json"
    if mode != "recover" or not os.path.lexists(binding):
        return
    info = binding.lstat()
    if binding.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise Unconfirmed("invalid first-cutover recovery binding")
    saved = read(binding)
    record = read(binding.parent / "cutover.json")
    if saved != dict(record["recovery"], manifest=record["manifest"]):
        raise Unconfirmed("first-cutover recovery differs from original installation receipt")
    if set(saved) != {"stage", "receipt", "root", "manifest"} or saved["root"] != str(root):
        raise Unconfirmed("first-cutover recovery identity differs")
    stage = Path(saved["stage"])
    wrapper = stage / "cutover.py"
    receipt = Path(saved["receipt"])
    if (not stage.is_absolute() or stage.resolve(strict=True) != stage
            or not wrapper.is_file() or wrapper.is_symlink()
            or not receipt.is_absolute() or not re.fullmatch(r"[0-9a-f]{64}", saved["manifest"])):
        raise Unconfirmed("invalid first-cutover recovery paths")
    event("first-cutover-recovery-dispatch", manifest=saved["manifest"])
    os.execve("/usr/bin/python3", ["/usr/bin/python3", "-B", str(wrapper),
              "rollback-before-commit", "--manifest-sha256", saved["manifest"],
              "--owner-receipt", str(receipt)], dict(os.environ))


def alarm(*_):
    raise TimeoutError("admin IPC timed out")


if __name__ == "__main__":
    os.umask(0o077)
    signal.signal(signal.SIGALRM, alarm)
    mode, root, *extra = sys.argv[1:]
    dispatch_first_cutover(mode, root)
    control = Installation(root)
    try:
        if mode == "writer":
            control.launch(*extra)
        elif mode == "post":
            cut("post-before-dispatch")
            subprocess.run(["/usr/bin/systemctl", "--user", "--no-block", "start",
                            f"{control.prefix}-recover.service"], timeout=2, check=True)
        elif mode in {"promote", "recover", "preflight", "enable-l1", "feature-off"}:
            begin = monotonic_us()
            deadline = begin + (AUTHORITY_SECONDS if mode in {"promote","enable-l1","feature-off"} else RECOVERY_SECONDS) * 1_000_000
            lock_by = phase_deadline(deadline, 1) if mode == "promote" else None
            with lease(control.root, "transition.lock", lock_by):
                control.require_runtime_ownership()
                if mode == "preflight":
                    control.preflight(deadline)
                else:
                    state = control.state()
                    units = {control.unit(state[key]["instance"]) for key in ("writer", "old", "staged") if key in state}
                    if mode == "recover" and state.get("boot") and state.get("began"):
                        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
                        if (state["boot"] == boot and begin - state["began"] > GLOBAL_SECONDS * 1_000_000
                                and not (control.root / "resolution.json").exists()):
                            event("restoration-target-elapsed", phase=state["phase"])
                    adapter = PrivateUserSystemd if control.test and os.environ.get("DALAN_SYSTEMD_PEER") else UserSystemd
                    with adapter(units, deadline) as manager:
                        if mode in {"enable-l1","feature-off"}:
                            control.vocabulary(manager,state,deadline,mode=="enable-l1")
                        elif mode == "promote":
                            control.transition(manager, state, deadline)
                        else:
                            control.reconcile(manager, state, deadline)
        else:
            raise Unconfirmed("unknown operation")
    except BlockingIOError:
        event("lock-busy", mode=mode)
        sys.exit(75)
    except (Unconfirmed, OSError, subprocess.SubprocessError, dbus.DBusException) as error:
        if control.test:
            import traceback
            traceback.print_exc()
        event("operation-incomplete", mode=mode, error=type(error).__name__, detail=str(error))
        sys.exit(78 if mode == "writer" else 1)
