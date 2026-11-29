"""Offline container benchmark: actual API/worker/export, local service fixtures only."""

import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time
from urllib.parse import parse_qs, unquote, urlsplit
from uuid import uuid4

import httpx

from clipforge.services.media import _probe, ffmpeg
from clipforge.domain.models import Range
from clipforge.domain.timeline import retained


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    args = parser.parse_args()
    source = args.source
    metadata = _probe(source, "/usr/bin/ffprobe")
    owner, project, job, token, version = [str(uuid4()) for _ in range(5)]
    source_key = f"{owner}/{project}/source.mp4"
    output_key = f"{owner}/{project}/exports/{job}/{token}.mp4"
    cuts = [Range(start_ms=1000, end_ms=2000)]
    if metadata.duration_ms > 7000:
        cuts.append(Range(start_ms=6000, end_ms=7000))
    expected_ms = sum(item.end_ms - item.start_ms for item in retained(cuts, metadata.duration_ms))
    state = {"claimed": False, "output_bytes": 0, "finished": None, "fixture_errors": 0}
    completed = threading.Event()

    class Fixture(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self, data, status=200):
            body = json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            parsed = urlsplit(self.path)
            path = unquote(parsed.path)
            if path == "/rest/v1/clipforge_projects":
                query = parse_qs(parsed.query)
                if query.get("owner_id") != [f"eq.{owner}"] or query.get("id") != [f"eq.{project}"]:
                    self.reply([], 404)
                    return
                self.reply([{
                    "id": project, "owner_id": owner, "source_key": source_key, "status": "ready",
                    "duration_ms": metadata.duration_ms, "deletion_requested_at": None,
                }])
            elif path == "/storage/v1/object/clipforge-media/" + source_key:
                self.send_response(200)
                self.send_header("Content-Length", str(source.stat().st_size))
                self.end_headers()
                with source.open("rb") as data:
                    while chunk := data.read(65536):
                        self.wfile.write(chunk)
            else:
                self.reply({}, 404)

        def do_POST(self):
            try:
                path = unquote(urlsplit(self.path).path)
                length = int(self.headers.get("Content-Length", "0"))
                if path == "/storage/v1/object/clipforge-media/" + output_key:
                    if self.headers.get("x-upsert") != "false":
                        raise ValueError
                    digest = hashlib.sha256()
                    remaining = length
                    while remaining:
                        chunk = self.rfile.read(min(65536, remaining))
                        if not chunk:
                            raise ValueError
                        digest.update(chunk)
                        remaining -= len(chunk)
                    state["output_bytes"] = length
                    self.reply({})
                    return
                body = json.loads(self.rfile.read(length) or "{}")
                name = path.rsplit("/", 1)[-1]
                if name == "clipforge_health":
                    self.reply({"ready": True})
                elif name == "clipforge_deletion_v2_schema":
                    self.reply(True)
                elif name == "clipforge_deletion_claim":
                    self.reply(None)
                elif name == "clipforge_claim":
                    if state["claimed"]:
                        self.reply(None)
                    else:
                        state["claimed"] = True
                        self.reply({
                            "id": job, "owner_id": owner, "project_id": project, "active_token": token,
                            "type": "export", "snapshot": {
                                "source_key": source_key, "duration_ms": metadata.duration_ms,
                                "version_id": version, "removals": [item.model_dump() for item in cuts],
                            },
                        })
                elif name in {"clipforge_stage", "clipforge_renew", "clipforge_finish"}:
                    if body.get("p_job") != job or body.get("p_token") != token:
                        raise ValueError
                    if name == "clipforge_finish":
                        state["finished"] = body
                        completed.set()
                    self.reply(True)
                else:
                    self.reply({}, 404)
            except (ValueError, KeyError):
                state["fixture_errors"] += 1
                self.reply({}, 400)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    environment = {
        **os.environ, "SUPABASE_URL": f"http://127.0.0.1:{server.server_port}",
        "SUPABASE_PUBLISHABLE_KEY": "offline-fixture-public", "SUPABASE_SECRET_KEY": "offline-fixture-private",
        "GROQ_KEY": "offline-fixture-only", "GEMINI_API_KEY": "offline-fixture-only",
        "PORT": "10000", "WORKER_POLL_SECONDS": "0.2",
    }
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        environment.pop(name, None)
    peaks = {}
    python_peak = 0
    combined_rss_peak = 0
    temp_peak = 0
    started = time.monotonic()
    demo = subprocess.Popen([sys.executable, "-m", "clipforge.demo"], env=environment)
    health_ok = False
    health_errors = {}
    health_elapsed = None
    shutdown_code = None
    sampling_stop = threading.Event()

    def sample():
        nonlocal python_peak, combined_rss_peak, temp_peak
        while not sampling_stop.is_set():
            python_total = 0
            combined = 0
            for item in Path("/proc").iterdir():
                if not item.name.isdigit():
                    continue
                try:
                    command = (item / "cmdline").read_bytes().split(b"\0")
                    status = (item / "status").read_text()
                    rss = next(int(line.split()[1]) * 1024 for line in status.splitlines() if line.startswith("VmRSS:"))
                except (FileNotFoundError, ProcessLookupError, StopIteration):
                    continue
                if int(item.name) == os.getpid():
                    role = "fixture_harness_python"
                elif int(item.name) == demo.pid:
                    role = "supervisor_python"
                elif b"--child" in command:
                    role = command[command.index(b"--child") + 1].decode() + "_python"
                elif command and b"ffprobe" in command[0]:
                    role = "ffprobe"
                elif command and b"ffmpeg" in command[0]:
                    role = "ffmpeg_render" if b"-c:v" in command else "ffmpeg_decode"
                else:
                    continue
                peaks[role] = max(peaks.get(role, 0), rss)
                combined += rss
                if role.endswith("_python"):
                    python_total += rss
            python_peak = max(python_peak, python_total)
            combined_rss_peak = max(combined_rss_peak, combined)
            temporary = 0
            for item in Path("/tmp").rglob("*"):
                try:
                    if item.is_file():
                        temporary += item.stat().st_size
                except FileNotFoundError:
                    pass
            temp_peak = max(temp_peak, temporary)
            sampling_stop.wait(0.1)

    sampler = threading.Thread(target=sample, daemon=True)
    sampler.start()
    try:
        with httpx.Client(timeout=5, trust_env=False) as client:
            while time.monotonic() - started < 120 and demo.poll() is None:
                try:
                    response = client.get("http://127.0.0.1:10000/health")
                    if response.status_code == 200 and response.json()["status"] == "ok":
                        health_ok = True
                        health_elapsed = round(time.monotonic() - started, 2)
                        break
                except httpx.TransportError as exc:
                    name = type(exc).__name__
                    health_errors[name] = health_errors.get(name, 0) + 1
                time.sleep(0.5)
        while not completed.wait(0.2) and demo.poll() is None and time.monotonic() - started < 720:
            pass
    finally:
        if demo.poll() is None:
            demo.send_signal(signal.SIGTERM)
        try:
            shutdown_code = demo.wait(timeout=15)
        except subprocess.TimeoutExpired:
            demo.kill()
            demo.wait(timeout=5)
            shutdown_code = -1
        server.shutdown()
        server.server_close()
        sampling_stop.set()
        sampler.join(timeout=5)
    cgroup = Path("/sys/fs/cgroup")
    finished = state["finished"]
    succeeded = bool(
        finished and finished.get("p_error") is None and state["output_bytes"] > 0
        and finished.get("p_result", {}).get("version_id") == version and health_ok and shutdown_code == 0
    )
    metrics = {
        "result": "succeeded" if succeeded else "failed",
        "error_code": finished.get("p_error", {}).get("code") if finished and finished.get("p_error") else None,
        "health_ok": health_ok, "supervisor_shutdown_code": shutdown_code,
        "api_health_ready_seconds": health_elapsed, "startup_transport_errors": health_errors,
        "input": {"bytes": source.stat().st_size, "width": metadata.width, "height": metadata.height,
                  "fps": metadata.fps, "duration_ms": metadata.duration_ms},
        "expected_retained_ms": expected_ms, "output_bytes": state["output_bytes"],
        "elapsed_seconds": round(time.monotonic() - started, 2),
        "cgroup_memory_peak_bytes": int((cgroup / "memory.peak").read_text()),
        "cgroup_memory_max": (cgroup / "memory.max").read_text().strip(),
        "cgroup_cpu_max": (cgroup / "cpu.max").read_text().strip(),
        "cgroup_memory_events": (cgroup / "memory.events").read_text().strip(),
        "rss_peak_bytes": peaks, "sampled_simultaneous_python_rss_peak_bytes": python_peak,
        "sampled_combined_rss_peak_bytes": combined_rss_peak, "peak_tmp_file_bytes": temp_peak,
        "fixture_errors": state["fixture_errors"],
        "qualification": "Offline fixtures included; RSS can double-count shared pages. Docker 512MiB versus advertised 512MB; local 0.1CPU quota does not establish Render throughput or every-file fit.",
    }
    print(json.dumps(metrics, sort_keys=True))
    return 0 if succeeded else 1


if __name__ == "__main__":
    raise SystemExit(main())
