#!/usr/bin/env python3
"""Smoke test for the packaged posture server (standard library only).

Starts the PyInstaller bundle built by scripts/build-server.sh, waits for it to
print "READY ws://127.0.0.1:8765", then closes its stdin (which is how the app
tells it to quit) and checks that it exits cleanly with code 0.

Run from the repo root after scripts/build-server.sh:
    python3 scripts/smoke_test_server.py
"""
import queue
import subprocess
import sys
import threading
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SERVER = REPO_ROOT / "pet-window/src-tauri/resources/posture-server/posture-server"
READY_PREFIX = "READY ws://127.0.0.1:8765"
READY_TIMEOUT_S = 240
EXIT_TIMEOUT_S = 10


def fail(msg, proc=None):
    if proc is not None and proc.poll() is None:
        proc.kill()
        proc.wait()
    print(f"FAIL: {msg}", flush=True)
    sys.exit(1)


def read_stdout(proc, lines):
    """Forward every stdout line to the queue; None marks end of stream."""
    for line in proc.stdout:
        lines.put(line.rstrip("\n"))
    lines.put(None)


def main():
    if not SERVER.is_file():
        fail(f"{SERVER} not found; run scripts/build-server.sh first")

    print(f"Starting {SERVER.relative_to(REPO_ROOT)}", flush=True)
    start = time.monotonic()
    # stderr is not captured, so the server's log shows up in this output.
    proc = subprocess.Popen(
        [str(SERVER)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    lines = queue.Queue()
    threading.Thread(target=read_stdout, args=(proc, lines), daemon=True).start()

    # 1. Wait for the READY line.
    deadline = start + READY_TIMEOUT_S
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            fail(f"no READY line within {READY_TIMEOUT_S} s", proc)
        try:
            line = lines.get(timeout=remaining)
        except queue.Empty:
            continue
        if line is None:
            proc.wait()
            fail(f"server closed stdout before READY (exit code {proc.returncode})")
        print(f"  server stdout: {line}", flush=True)
        if line.startswith(READY_PREFIX):
            print(f"Got READY after {time.monotonic() - start:.1f} s", flush=True)
            break

    # 2. Close stdin and check for a clean exit.
    proc.stdin.close()
    try:
        code = proc.wait(timeout=EXIT_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        fail(f"server still running {EXIT_TIMEOUT_S} s after stdin was closed", proc)
    if code != 0:
        fail(f"server exited with code {code}, expected 0")

    print("PASS: server started, printed READY, and exited with code 0 after stdin closed", flush=True)


if __name__ == "__main__":
    main()
