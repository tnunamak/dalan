"""User-systemd stop ownership and the local recovery barrier.

Use one adapter on one thread, under the activation owner's exclusive lock and
with external activation paths and writers excluded. All deadlines are absolute
CLOCK_MONOTONIC microseconds. Policy, persistence and restart belong to the caller.
"""
import os
import signal
import time
from dataclasses import dataclass
from pathlib import Path

import dbus
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib


SYSTEMD = "org.freedesktop.systemd1"
MANAGER_PATH = "/org/freedesktop/systemd1"
CGROUP = Path("/sys/fs/cgroup")
NO_JOB = "org.freedesktop.systemd1.NoSuchJob"


class Unconfirmed(RuntimeError):
    """The caller must hold activation and recovery."""


def monotonic_us():
    return time.monotonic_ns() // 1000


def remaining(deadline):
    seconds = (deadline - monotonic_us()) / 1_000_000
    if seconds <= 0:
        raise Unconfirmed("systemd barrier deadline elapsed")
    return seconds


@dataclass(frozen=True)
class Invocation:
    unit: str
    boot: str
    invocation: str
    pid: int
    started: int
    active_exit: int
    cgroup: str
    cgroup_identity: tuple[int, int]


@dataclass(frozen=True)
class StopRequest:
    old: Invocation
    requested: int
    job: str


@dataclass(frozen=True)
class StopReceipt:
    request: StopRequest
    active_exit: int
    main_exit: int
    inactive_enter: int
    job_result: str
    main_code: int
    main_status: int
    service_result: str


class UserSystemd:
    def __init__(self, units, deadline):
        self.units = frozenset(units)
        self.boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        self.paths = {}
        self.results = {}
        self.pending = set()
        self.requests = {}
        DBusGMainLoop(set_as_default=True)
        self.context = GLib.MainContext.default()
        self.destination = SYSTEMD
        self.bus = dbus.SessionBus(private=True)
        self.bus.set_exit_on_disconnect(False)
        try:
            self.manager = dbus.Interface(
                self.bus.get_object(self.destination, MANAGER_PATH, introspect=False),
                SYSTEMD + ".Manager",
            )
            if self.destination:
                self.bus.add_signal_receiver(
                    self._job_removed, signal_name="JobRemoved", dbus_interface=SYSTEMD + ".Manager",
                    bus_name=self.destination, path=MANAGER_PATH,
                )
                self._call(self.manager.Subscribe, deadline)
        except BaseException:
            self.bus.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        # RefUnit references and subscriptions are owned by this connection.
        self.bus.close()

    @staticmethod
    def _call(method, deadline, *args, **kwargs):
        return method(*args, timeout=min(4, remaining(deadline)), **kwargs)

    def _job_removed(self, job_id, path, unit, result):
        if path in self.pending:
            self.results[str(path)] = (int(job_id), str(unit), str(result))

    def _dispatch(self, deadline):
        while self.context.pending():
            remaining(deadline)
            self.context.iteration(False)

    def _pause(self, deadline):
        time.sleep(min(0.01, remaining(deadline)))

    def _require_unit(self, unit):
        if unit not in self.units:
            raise Unconfirmed(f"unit outside activation scope: {unit}")

    def state(self, unit, deadline):
        self._require_unit(unit)
        if unit not in self.paths:
            if self.destination:
                self._call(self.manager.RefUnit, deadline, unit, signature="s")
            self.paths[unit] = self._call(self.manager.GetUnit, deadline, unit, signature="s")
        props = dbus.Interface(
            self.bus.get_object(self.destination, self.paths[unit], introspect=False),
            "org.freedesktop.DBus.Properties",
        )
        service = self._call(props.GetAll, deadline, SYSTEMD + ".Service", signature="s")
        status = self._call(props.GetAll, deadline, SYSTEMD + ".Unit", signature="s", byte_arrays=True)
        return {
            **service, **status,
            "InvocationID": bytes(status["InvocationID"]).hex(),
        }

    def jobs(self, deadline):
        return [
            (int(job[0]), str(job[1]), str(job[2]), str(job[3]), str(job[4]))
            for job in self._call(self.manager.ListJobs, deadline) if job[1] in self.units
        ]

    def _cancel_jobs(self, deadline):
        for job_id, _, _, _, _ in self.jobs(deadline):
            try:
                self._call(self.manager.CancelJob, deadline, dbus.UInt32(job_id), signature="u")
            except dbus.DBusException as error:
                if error.get_dbus_name() != NO_JOB:
                    raise
        self._dispatch(deadline)

    def capture(self, unit, deadline):
        status = self.state(unit, deadline)
        pid = int(status["MainPID"])
        cgroup = str(status["ControlGroup"])
        if (
            status["ActiveState"] != "active" or status["SubState"] != "running"
            or pid <= 0 or status["ExecMainPID"] != pid or not any(bytes.fromhex(status["InvocationID"]))
            or not 0 < status["ExecMainStartTimestampMonotonic"] <= monotonic_us()
            or status["ExecMainExitTimestampMonotonic"] != 0
            or not cgroup.startswith("/") or cgroup == "/" or ".." in Path(cgroup).parts
        ):
            raise Unconfirmed(f"no live invocation to capture: {unit}")
        group = CGROUP / cgroup.lstrip("/")
        stat = group.stat()
        if f"0::{cgroup}" not in Path(f"/proc/{pid}/cgroup").read_text().splitlines():
            raise Unconfirmed(f"main process outside captured cgroup: {unit}")
        invocation = Invocation(
            unit, self.boot, status["InvocationID"], pid,
            int(status["ExecMainStartTimestampMonotonic"]),
            int(status["ActiveExitTimestampMonotonic"]), cgroup, (stat.st_dev, stat.st_ino),
        )
        if not self.populated(invocation):
            raise Unconfirmed(f"captured cgroup already empty: {unit}")
        return invocation

    @staticmethod
    def populated(invocation):
        group = CGROUP / invocation.cgroup.lstrip("/")
        # Opening the directory pins the identity while reading cgroup.events.
        try:
            fd = os.open(group, os.O_DIRECTORY | os.O_CLOEXEC)
        except FileNotFoundError:
            # Loss of the unified mount or a missing events interface is an error.
            if not (CGROUP / "cgroup.controllers").is_file():
                raise Unconfirmed("unified cgroup mount unavailable")
            return False
        try:
            stat = os.fstat(fd)
            if (stat.st_dev, stat.st_ino) != invocation.cgroup_identity:
                raise Unconfirmed(f"cgroup replaced: {invocation.unit}")
            try:
                events = os.open("cgroup.events", os.O_RDONLY | os.O_CLOEXEC, dir_fd=fd)
            except FileNotFoundError:
                # When final processes exit, systemd can remove the directory
                # between open and openat. Recheck the captured pathname.
                if not group.exists() and (CGROUP / "cgroup.controllers").is_file():
                    return False
                raise
            with os.fdopen(events) as file:
                fields = dict(line.split() for line in file)
            if fields.get("populated") not in ("0", "1"):
                raise Unconfirmed(f"cgroup population unavailable: {invocation.unit}")
            return fields["populated"] == "1"
        finally:
            os.close(fd)

    def _stop(self, unit, deadline):
        self._require_unit(unit)
        job = str(self._call(self.manager.StopUnit, deadline, unit, "fail", signature="ss"))
        self.pending.add(job)
        return job

    def request_stop(self, old, deadline):
        if self.capture(old.unit, deadline) != old or self.jobs(deadline):
            raise Unconfirmed("old invocation or activation job queue changed")
        requested = monotonic_us()
        request = StopRequest(old, requested, self._stop(old.unit, deadline))
        self.requests[request.job] = request
        return request

    def _require_request(self, request):
        if self.requests.get(request.job) != request:
            raise Unconfirmed("stop job was not requested by this adapter")

    def _job_result(self, request):
        self._require_request(request)
        job = self.results.get(request.job)
        if job is None:
            return None
        job_id, unit, result = job
        if request.job != f"{MANAGER_PATH}/job/{job_id}" or unit != request.old.unit:
            raise Unconfirmed("stop job identity mismatch")
        return result

    def _receipt(self, request, deadline):
        old = request.old
        status = self.state(old.unit, deadline)
        active_exit = int(status["ActiveExitTimestampMonotonic"])
        main_exit = int(status["ExecMainExitTimestampMonotonic"])
        inactive_enter = int(status["InactiveEnterTimestampMonotonic"])
        result = self._job_result(request)
        code = int(status["ExecMainCode"])
        exit_status = int(status["ExecMainStatus"])
        service_result = str(status["Result"])
        if (
            result != "done"
            or status["InvocationID"] != old.invocation
            or status["ExecMainPID"] != old.pid or status["MainPID"] != 0
            or status["ExecMainStartTimestampMonotonic"] != old.started
            or status["ActiveState"] != "inactive" or status["SubState"] != "dead"
            or code != os.CLD_KILLED or exit_status != signal.SIGTERM
            or service_result != "success"
            or old.active_exit >= active_exit
            or not old.started <= request.requested <= active_exit <= main_exit <= inactive_enter <= monotonic_us()
            or self.populated(old) or self.jobs(deadline)
        ):
            raise Unconfirmed("stop job or invocation metadata does not attribute old exit")
        remaining(deadline)
        return StopReceipt(
            request, active_exit, main_exit, inactive_enter, result, code, exit_status, service_result,
        )

    def finish_stop(self, request, deadline):
        while True:
            self._dispatch(deadline)
            if self._job_result(request) is not None:
                return self._receipt(request, deadline)
            self._pause(deadline)

    def recovery_barrier(self, old, request, controllers, deadline):
        """Return attributable stop evidence, or None for the identical live old.

        Include every controller that could have written. A missing stop reply
        leaves the outcome unknown unless the original invocation is still live.
        The caller checks old ingress, or fresh holders before restarting old.
        """
        if request is not None:
            self._require_request(request)
            if request.old != old:
                raise Unconfirmed("stop request belongs to a different invocation")
        controllers = tuple(controllers)
        if old.unit in {controller.unit for controller in controllers}:
            raise Unconfirmed("old invocation cannot be a controller")
        self._cancel_jobs(deadline)
        for controller in controllers:
            status = self.state(controller.unit, deadline)
            if status["InvocationID"] != controller.invocation:
                raise Unconfirmed("controller invocation changed")
            if status["ActiveState"] not in ("inactive", "failed") or self.populated(controller):
                self._stop(controller.unit, deadline)
        while True:
            self._dispatch(deadline)
            quiet = True
            for controller in controllers:
                status = self.state(controller.unit, deadline)
                if status["InvocationID"] != controller.invocation:
                    raise Unconfirmed("controller invocation changed")
                if status["ActiveState"] not in ("inactive", "failed") or self.populated(controller):
                    quiet = False
            status = self.state(old.unit, deadline)
            if quiet and not self.jobs(deadline):
                if status["ActiveState"] == "active":
                    if self.capture(old.unit, deadline) != old:
                        raise Unconfirmed("old invocation changed during recovery")
                    if not self.jobs(deadline):
                        remaining(deadline)
                        return None
                if status["ActiveState"] in ("inactive", "failed") and not self.populated(old):
                    if request is None:
                        raise Unconfirmed("old stopped without an owned stop receipt")
                    return self._receipt(request, deadline)
            self._pause(deadline)


class PrivateUserSystemd(UserSystemd):
    """Private-manager fixture transport. systemctl connects directly to its peer socket."""

    def __init__(self, units, deadline):
        import subprocess
        self.subprocess = subprocess
        self.units = frozenset(units)
        self.boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        self.destination = None
        self.manager = self
        self.paths = {}
        runtime = os.environ["XDG_RUNTIME_DIR"]
        if not Path(runtime, "systemd/private").is_socket() or Path(runtime).parent.name[:3] != "dp.":
            raise Unconfirmed("private control requires the isolated systemd peer socket")
        if os.environ.get("DBUS_SESSION_BUS_ADDRESS") != f"unix:path={runtime}/bus":
            raise Unconfirmed("private control requires the isolated session address")

    def __exit__(self, *_):
        pass

    def _ctl(self, deadline, *args):
        try:
            result = self.subprocess.run(
                ["/usr/bin/systemctl", "--user", "--no-pager", *args],
                timeout=min(4, remaining(deadline)), check=True, stdout=self.subprocess.PIPE,
                stderr=self.subprocess.PIPE, text=True,
            )
        except self.subprocess.CalledProcessError as error:
            raise Unconfirmed("private systemctl command failed: " + error.stderr.strip()) from error
        return result.stdout.strip()

    def state(self, unit, deadline):
        self._require_unit(unit)
        strings = ("LoadState", "ActiveState", "SubState", "InvocationID", "ControlGroup", "Result")
        integers = ("MainPID", "ExecMainPID", "ExecMainStartTimestampMonotonic",
                    "ExecMainExitTimestampMonotonic", "ActiveExitTimestampMonotonic")
        raw = self._ctl(deadline, "show", "--property="+",".join(strings+integers), unit)
        values = dict(line.split("=",1) for line in raw.splitlines() if "=" in line)
        return {key:int(value or "0") if key in integers else value for key,value in values.items()}

    def jobs(self, deadline):
        result = self._ctl(deadline, "list-jobs", "--no-legend", "--plain")
        jobs = []
        for line in result.splitlines():
            columns = line.split()
            if len(columns) >= 4 and columns[0].isdigit() and columns[1] in self.units:
                jobs.append((int(columns[0]),columns[1],columns[2],columns[3],""))
        return jobs

    def request_stop(self, old, deadline):
        if self.capture(old.unit, deadline) != old or self.jobs(deadline):
            raise Unconfirmed("old invocation or activation job queue changed")
        self._ctl(deadline,"--no-block","--job-mode=fail","stop",old.unit)

    def StartUnit(self, unit, mode, timeout, **_):
        self._ctl(monotonic_us()+int(timeout*1_000_000),"--no-block","--job-mode="+mode,"start",unit)

    def StopUnit(self, unit, mode, timeout, **_):
        self._ctl(monotonic_us()+int(timeout*1_000_000),"--no-block","--job-mode="+mode,"stop",unit)

    def ResetFailedUnit(self, unit, timeout, **_):
        self._ctl(monotonic_us()+int(timeout*1_000_000),"reset-failed",unit)

    def KillUnit(self, unit, who, sig, timeout, **_):
        self._ctl(monotonic_us()+int(timeout*1_000_000),"kill","--kill-whom="+who,"--signal="+str(sig),unit)
