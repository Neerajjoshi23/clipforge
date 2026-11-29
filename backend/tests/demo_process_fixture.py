import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


role, directory, behavior = sys.argv[1:]
directory = Path(directory)
if role != "descendant" and sys.stdin.buffer.read(1) != b"G":
    raise SystemExit(2)
if os.name != "nt":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if role != "descendant":
    descendant = subprocess.Popen(
        [sys.executable, __file__, "descendant", str(directory), "idle"],
        start_new_session=os.name != "nt",
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0,
    )
    (directory / f"{role}.json").write_text(json.dumps({"pid": os.getpid(), "descendant": descendant.pid}))
else:
    (directory / f"descendant-{os.getpid()}").write_text("ready")
if behavior.startswith("exit-"):
    time.sleep(0.5)
    raise SystemExit(int(behavior.split("-")[1]))
while True:
    time.sleep(0.1)
