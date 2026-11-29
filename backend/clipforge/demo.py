"""Opt-in trusted-file demo supervisor; not a decoder isolation boundary."""

import argparse
import ctypes
import logging
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import threading
import time
from dataclasses import dataclass


logger = logging.getLogger(__name__)


def port(value: str) -> int:
    if len(value) > 5 or not value.isascii() or not value.isdecimal() or not 1 <= int(value) <= 65535:
        raise argparse.ArgumentTypeError("PORT must be an integer from 1 to 65535.")
    return int(value)


class WindowsJob:
    def __init__(self):
        from ctypes import wintypes

        class Limits(ctypes.Structure):
            _fields_ = [
                ("process_time", ctypes.c_longlong), ("job_time", ctypes.c_longlong),
                ("flags", wintypes.DWORD), ("minimum_working_set", ctypes.c_size_t),
                ("maximum_working_set", ctypes.c_size_t), ("active_process_limit", wintypes.DWORD),
                ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                ("scheduling", wintypes.DWORD),
            ]

        class Counters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_ulonglong) for name in (
                "read_operations", "write_operations", "other_operations",
                "read_bytes", "write_bytes", "other_bytes",
            )]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("basic", Limits), ("io", Counters), ("process_memory", ctypes.c_size_t),
                ("job_memory", ctypes.c_size_t), ("peak_process_memory", ctypes.c_size_t),
                ("peak_job_memory", ctypes.c_size_t),
            ]

        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.kernel.CreateJobObjectW.restype = wintypes.HANDLE
        self.kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        self.kernel.SetInformationJobObject.restype = wintypes.BOOL
        self.kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.kernel.AssignProcessToJobObject.restype = wintypes.BOOL
        self.kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        self.kernel.TerminateJobObject.restype = wintypes.BOOL
        self.kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        self.kernel.CloseHandle.restype = wintypes.BOOL
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise OSError("Demo process job could not be created.")
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # Kill descendants when the owning job handle closes.
        if not self.kernel.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            self.kernel.CloseHandle(self.handle)
            raise OSError("Demo process job limits could not be set.")

    def assign(self, process: subprocess.Popen) -> None:
        if not self.kernel.AssignProcessToJobObject(self.handle, int(process._handle)):
            raise OSError("Demo child could not be assigned to its process job.")

    def terminate(self) -> None:
        if not self.kernel.TerminateJobObject(self.handle, 1):
            raise OSError("Demo process job could not be terminated.")

    def close(self) -> None:
        if not self.kernel.CloseHandle(self.handle):
            raise OSError("Demo process job handle could not be closed.")


@dataclass
class Child:
    role: str
    process: subprocess.Popen
    job: WindowsJob | None


def enable_reaping() -> None:
    if sys.platform == "linux":
        if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
            raise OSError("Reliable Linux descendant cleanup requires pidfd support.")
        libc = ctypes.CDLL(None, use_errno=True)
        libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
        libc.prctl.restype = ctypes.c_int
        if libc.prctl(36, 1, 0, 0, 0) != 0:  # Adopt orphan descendants, also when not PID 1.
            raise OSError("Demo descendant reaping could not be enabled.")
    elif os.name != "nt":
        raise OSError("Demo process supervision supports Linux and Windows.")


def start(role: str, command: list[str]) -> Child:
    job = WindowsJob() if os.name == "nt" else None
    process = None
    try:
        process = subprocess.Popen(
            command, stdin=subprocess.PIPE,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
            start_new_session=os.name != "nt",
        )
        if job:
            job.assign(process)
        # Child cannot start the application or spawn descendants before assignment.
        process.stdin.write(b"G")
        process.stdin.flush()
        return Child(role, process, job)
    except BaseException:
        if process is not None:
            process.kill()
            process.wait(timeout=5)
        if job:
            job.close()
        raise


def stop(children: list[Child], grace: float) -> bool:
    success = True
    for child in children:
        if child.process.poll() is None:
            try:
                # Signal only Python, not FFmpeg: interrupted work must retain its
                # durable lease rather than publish a false permanent media failure.
                child.process.stdin.write(b"T")
                child.process.stdin.flush()
            except (BrokenPipeError, OSError):
                logger.warning("Demo %s shutdown control pipe closed", child.role)
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline and any(child.process.poll() is None for child in children):
        time.sleep(0.05)
    for child in children:
        try:
            if child.job:
                child.job.terminate()
            else:
                try:
                    os.killpg(child.process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            child.process.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            logger.error("Demo %s process-tree cleanup failed", child.role)
            success = False
        finally:
            child.process.stdin.close()
            if child.job:
                try:
                    child.job.close()
                except OSError:
                    logger.error("Demo %s job-handle cleanup failed", child.role)
                    success = False
    if os.name != "nt":
        deadline = time.monotonic() + 5
        while True:
            # Subreaper adoption also covers descendants that create new sessions.
            for value in Path(f"/proc/self/task/{os.getpid()}/children").read_text().split():
                pid = int(value)
                try:
                    handle = os.pidfd_open(pid)
                except ProcessLookupError:
                    continue
                try:
                    try:
                        waited, _ = os.waitpid(pid, os.WNOHANG)
                    except ChildProcessError:
                        continue
                    if waited == 0:
                        signal.pidfd_send_signal(handle, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                finally:
                    os.close(handle)
            try:
                pid, _ = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                break
            if pid == 0:
                if time.monotonic() >= deadline:
                    logger.error("Demo descendant reap deadline exceeded")
                    success = False
                    break
                time.sleep(0.02)
    return success


def supervise(commands: list[tuple[str, list[str]]], *, grace: float = 5) -> int:
    children = []
    stopped = threading.Event()
    previous = {name: signal.getsignal(name) for name in (signal.SIGINT, signal.SIGTERM)}
    if os.name == "nt":
        previous[signal.SIGBREAK] = signal.getsignal(signal.SIGBREAK)
    for name in previous:
        signal.signal(name, lambda *_: stopped.set())
    result = 0
    try:
        enable_reaping()
        for role, command in commands:
            if stopped.is_set():
                break
            children.append(start(role, command))
        while not stopped.wait(0.1):
            for child in children:
                code = child.process.poll()
                if code is not None:
                    logger.error("Demo %s exited unexpectedly (status %s)", child.role, code)
                    result = code if code > 0 else 1
                    stopped.set()
                    break
    except (OSError, ValueError) as exc:
        logger.error("Demo startup failed (%s)", type(exc).__name__)
        result = 1
    finally:
        if not stop(children, grace):
            result = 1
        for name, handler in previous.items():
            signal.signal(name, handler)
    return result


def run_child(role: str, listening_port: int) -> None:
    control_fd = sys.stdin.fileno()
    if os.read(control_fd, 1) != b"G":
        raise SystemExit("Demo startup gate was not released.")

    def control():
        # Raw descriptor IO holds no BufferedReader lock during Python shutdown.
        if os.read(control_fd, 1) == b"T":
            signal.raise_signal(signal.SIGTERM)

    threading.Thread(target=control, daemon=True).start()
    if role == "api":
        sys.argv = [
            "uvicorn", "clipforge.main:app", "--host", "0.0.0.0",
            "--port", str(listening_port), "--workers", "1",
        ]
        runpy.run_module("uvicorn", run_name="__main__")
    else:
        runpy.run_module("clipforge.worker", run_name="__main__")


def main() -> None:
    parser = argparse.ArgumentParser(description="Opt-in API + durable-worker trusted-file demo.")
    parser.add_argument("--child", choices=["api", "worker"], help=argparse.SUPPRESS)
    parser.add_argument("--port", type=port, default=os.environ.get("PORT", "10000"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.child:
        run_child(args.child, args.port)
        return
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    raise SystemExit(supervise([
        (role, [sys.executable, "-m", "clipforge.demo", "--child", role, "--port", str(args.port)])
        for role in ("api", "worker")
    ]))


if __name__ == "__main__":
    main()
