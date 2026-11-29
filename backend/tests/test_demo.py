import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pytest

from clipforge.demo import port


@pytest.mark.parametrize("value", ["", "0", "65536", "-1", " 8000", "8.0", "１２３", "abc"])
def test_demo_port_rejects_invalid_values(value):
    with pytest.raises(argparse.ArgumentTypeError):
        port(value)


def test_invalid_port_fails_before_child_startup():
    env = {**os.environ, "PORT": "invalid"}
    result = subprocess.run([sys.executable, "-m", "clipforge.demo"], env=env, capture_output=True, timeout=10)
    assert result.returncode == 2 and b"PORT must be" in result.stderr


def active(pid):
    if os.name == "nt":
        import ctypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = ctypes.c_void_p
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        code = ctypes.c_ulong()
        kernel.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        try:
            assert kernel.GetExitCodeProcess(handle, ctypes.byref(code))
            return code.value == 259
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


@pytest.mark.parametrize("exit_code", [0, 7, None])
def test_supervisor_stops_and_reaps_sibling_and_orphan_descendants(tmp_path, exit_code):
    fixture = Path(__file__).with_name("demo_process_fixture.py")
    commands = [
        (role, [sys.executable, str(fixture), role, str(tmp_path),
                f"exit-{exit_code}" if exit_code is not None and role == "worker" else "idle"])
        for role in ("api", "worker")
    ]
    script = (
        "import signal,sys,threading; from clipforge.demo import supervise; "
        "threading.Thread(target=lambda: signal.raise_signal(signal.SIGTERM) "
        "if sys.stdin.buffer.read(1)==b'S' else None,daemon=True).start(); "
        f"raise SystemExit(supervise({commands!r}, grace=0.3))"
    )
    process = subprocess.Popen([sys.executable, "-c", script], stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        deadline = time.monotonic() + 10
        while not all((tmp_path / f"{role}.json").exists() for role in ("api", "worker")):
            if process.poll() is not None or time.monotonic() > deadline:
                pytest.fail("Supervisor children did not start")
            time.sleep(0.05)
        records = [json.loads((tmp_path / f"{role}.json").read_text()) for role in ("api", "worker")]
        if exit_code is None:
            process.stdin.write(b"S")
            process.stdin.flush()
        _, stderr = process.communicate(timeout=10)
        assert process.returncode == (0 if exit_code is None else exit_code or 1), stderr.decode(errors="replace")
        assert all(not active(pid) for row in records for pid in row.values())
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)


def test_child_startup_failure_is_nonzero_without_secret_command_logging(tmp_path):
    script = (
        "from clipforge.demo import supervise; "
        f"raise SystemExit(supervise([('api',[{str(tmp_path / 'DO-NOT-LOG-THIS')!r}])]))"
    )
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, timeout=10)
    assert result.returncode == 1 and b"startup failed" in result.stderr
    assert b"DO-NOT-LOG-THIS" not in result.stderr


def test_real_missing_config_worker_exits_cleanly_without_daemon_stdin_abort():
    import socket
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listening_port = listener.getsockname()[1]
    env = {**os.environ, "PORT": str(listening_port)}
    for name in ("SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "GROQ_KEY", "GEMINI_API_KEY"):
        env[name] = ""
    result = subprocess.run(
        [sys.executable, "-m", "clipforge.demo"], env=env, capture_output=True, timeout=20,
    )
    assert result.returncode == 1
    assert b"Worker setup required:" in result.stderr
    assert b"Fatal Python error" not in result.stderr and b"_enter_buffered_busy" not in result.stderr
