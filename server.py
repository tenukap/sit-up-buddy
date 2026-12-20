"""Headless posture server for the pet window. No windows, no cv2.imshow.

WebSocket on ws://127.0.0.1:8765, JSON text messages.

Client -> server:
    {"type": "start_calibration", "camera": <index>}
                                    open that camera (default 0) and calibrate
                                    (again); monitoring keeps using it
    {"type": "cancel"}              stop everything, release the camera
    {"type": "list_cameras"}        probe cameras for the picker (idle only)

Server -> client:
    {"type": "preview", "jpeg": <base64>, "box": [x, y, w, h] | null,
     "countdown": <seconds> | null, "message": <text>}
        ~10/s, only while calibrating. box is in preview-image pixels;
        countdown is set only before sampling starts.
    {"type": "calibration_result", "ok": bool, "reason": str}
    {"type": "state", "state": "happy" | "warning" | "mad"}
        on change, once right after calibration, and on connect while running.
    {"type": "cameras", "cameras": [{"index": i, "jpeg": <base64>}, ...],
     "error": <text>}
        answer to list_cameras. error is present only when the request was
        refused (calibrating or monitoring: cancel first); cameras is then [].

Threads: every cv2 call (camera, detection, JPEG encoding) runs in the
PostureWorker thread. Commands reach it through a queue.Queue; its messages
reach the event loop through loop.call_soon_threadsafe.

Run: python server.py    (Ctrl+C to stop)

Sidecar protocol (stdout carries only these lines; logs go to stderr):
    READY ws://127.0.0.1:8765   printed once the socket is listening
    PORT_IN_USE 8765            the port is taken; the process exits with code 2
The server exits when stdin reaches EOF (the parent app closed the pipe or
died), so it never outlives the app. Exit codes: 0 normal, 1 Haar cascade
missing, 2 port in use.
"""

import asyncio
import base64
import errno
import json
import logging
import math
import queue
import signal
import sys
import threading
import time

import cv2
from websockets.asyncio.server import broadcast, serve
from websockets.exceptions import ConnectionClosed

from calibration import COUNTDOWN, GuidedCalibration
from camera import Camera, list_cameras
from posture import SLOUCH_ASSUMED_SCORE, PostureDetector, PostureStateMachine

HOST = "127.0.0.1"
PORT = 8765
# Camera used when start_calibration names none (or an invalid one).
DEFAULT_CAMERA_INDEX = 0
# Highest index list_cameras probes; start_calibration accepts up to this too.
MAX_CAMERA_INDEX = 5

# Preview width in px; height follows the camera's aspect (240 for 4:3).
PREVIEW_WIDTH = 320
PREVIEW_JPEG_QUALITY = 60
# Seconds between previews (0.1 = about 10 per second).
PREVIEW_INTERVAL_S = 0.1

# With the camera open, this long without a frame means it is gone (unplugged,
# taken by another app): the run fails and the server goes idle.
CAMERA_TIMEOUT_S = 5.0

IDLE, CALIBRATING, MONITORING = "idle", "calibrating", "monitoring"

# Worker -> loop message that is never sent to clients: the worker went idle.
INTERNAL_IDLE = "_idle"

EXIT_PORT_IN_USE = 2

log = logging.getLogger("posture-server")


class PostureWorker(threading.Thread):
    """Owns the camera, the detector and the state machine.

    The public methods only put a command on a queue.Queue, so the event loop
    can call them without blocking. Outgoing messages are handed to emit(msg),
    which must be safe to call from this thread.
    """

    def __init__(self, detector, emit):
        super().__init__(name="posture-camera", daemon=True)
        self._emit = emit
        self._commands = queue.Queue()
        self._camera = Camera()
        self._detector = detector
        self._calibration = GuidedCalibration(detector)
        self._machine = None
        self._mode = IDLE
        self._camera_index = None  # index of the open camera, None while closed
        self._last_state = None
        self._last_preview = -math.inf
        self._last_frame_time = 0.0

    # --- called from the event loop thread ----------------------------------

    # Commands are (name, argument) tuples.

    def start_calibration(self, camera_index):
        self._commands.put(("start", camera_index))

    def cancel(self):
        self._commands.put(("cancel", None))

    def list_cameras(self):
        self._commands.put(("list", None))

    def stop(self):
        """Go idle without telling anyone (no clients left)."""
        self._commands.put(("stop", None))

    def shutdown(self):
        self._commands.put(("shutdown", None))

    # --- worker thread ------------------------------------------------------

    def run(self):
        try:
            while True:
                try:
                    # Idle: sleep until a command arrives. Running: only peek,
                    # so commands are handled between frames.
                    command = self._commands.get(block=self._mode == IDLE)
                except queue.Empty:
                    command = None
                if command is not None and command[0] == "shutdown":
                    return
                try:
                    if command is None:
                        self._step()
                    else:
                        self._run_command(command)
                except Exception:
                    log.exception("camera thread error, going idle")
                    self._fail("Internal error, see the server log")
        finally:
            self._camera.release()
            log.info("camera released")

    def _run_command(self, command):
        name, arg = command
        if name == "start":
            self._start(arg)
        elif name == "cancel":
            self._fail("Calibration cancelled")
        elif name == "list":
            self._list_cameras()
        elif name == "stop":
            self._go_idle()

    def _start(self, index):
        if self._mode != IDLE and index != self._camera_index:
            # Recalibrating with another camera: let go of the current one first.
            self._go_idle()
        if self._mode == IDLE:
            try:
                self._camera.open(index)
            except RuntimeError as err:
                self._emit({"type": "calibration_result", "ok": False, "reason": str(err)})
                return
            self._camera_index = index
            self._last_frame_time = time.monotonic()
            log.info("camera %d opened", index)
        self._mode = CALIBRATING
        self._calibration.start(time.monotonic())
        self._last_preview = -math.inf

    def _list_cameras(self):
        """Answer list_cameras. Only while idle: the probe opens every camera,
        including the one a running calibration or monitor is reading from."""
        if self._mode == MONITORING:
            error = "Posture tracking is running. Cancel it first, then look for cameras."
        elif self._mode == CALIBRATING:
            error = "A calibration is running. Cancel it first, then look for cameras."
        else:
            error = None
        if error is not None:
            self._emit({"type": "cameras", "cameras": [], "error": error})
            return
        log.info("looking for cameras (0-%d)", MAX_CAMERA_INDEX)
        try:
            cameras = list_cameras(MAX_CAMERA_INDEX)
        except Exception:
            log.exception("camera probe failed")
            self._emit({"type": "cameras", "cameras": [], "error": "Looking for cameras failed, see the server log"})
            return
        log.info("found cameras: %s", [c["index"] for c in cameras] or "none")
        self._emit({"type": "cameras", "cameras": cameras})

    def _fail(self, reason):
        """Report a failed calibration if one is running, then go idle."""
        if self._mode == CALIBRATING:
            self._emit({"type": "calibration_result", "ok": False, "reason": reason})
        self._go_idle()

    def _go_idle(self):
        if self._mode == IDLE:
            return
        self._calibration.cancel()
        self._camera.release()
        self._camera_index = None
        self._mode = IDLE
        self._machine = None
        self._last_state = None
        self._emit({"type": INTERNAL_IDLE})
        log.info("idle, camera released")

    def _step(self):
        frame = self._camera.read()  # blocks until the next frame (~33 ms)
        now = time.monotonic()
        if frame is None:
            if now - self._last_frame_time > CAMERA_TIMEOUT_S:
                log.warning("no frames for %.0fs, giving up", CAMERA_TIMEOUT_S)
                self._fail("Camera stopped sending frames")
            else:
                time.sleep(0.01)  # warming up or a hiccup
            return
        self._last_frame_time = now
        box = self._detector.detect_face(frame, now)
        if self._mode == CALIBRATING:
            self._calibration_step(frame, box, now)
        else:
            self._monitor_step(box, now)

    def _calibration_step(self, frame, box, now):
        result = self._calibration.update(box, frame.shape[1], now)
        if result is None:
            if now - self._last_preview >= PREVIEW_INTERVAL_S:
                self._last_preview = now
                preview = self._preview(frame, box, now)
                if preview is not None:
                    self._emit(preview)
            return
        log.info("calibration %s: %s", "ok" if result.ok else "failed", result.reason)
        self._emit({"type": "calibration_result", "ok": result.ok, "reason": result.reason})
        if not result.ok:
            self._go_idle()
            return
        self._mode = MONITORING
        self._machine = PostureStateMachine()
        self._last_state = self._machine.state
        self._emit({"type": "state", "state": self._last_state})

    def _monitor_step(self, box, now):
        if box is not None:
            self._machine.update(self._detector.smooth(self._detector.score(box)), now)
        elif self._detector.lost_face_is_slouch(now):
            self._machine.update(SLOUCH_ASSUMED_SCORE, now, assumed=True)
        else:
            self._machine.update(None, now)
        if self._machine.state != self._last_state:
            self._last_state = self._machine.state
            self._emit({"type": "state", "state": self._last_state})

    def _preview(self, frame, box, now):
        h, w = frame.shape[:2]
        scale = PREVIEW_WIDTH / w
        size = (PREVIEW_WIDTH, round(h * scale))
        small = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
        ok, jpeg = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, PREVIEW_JPEG_QUALITY])
        if not ok:
            return None
        countdown = None
        if self._calibration.phase == COUNTDOWN:
            countdown = round(self._calibration.seconds_left(now), 1)
        return {
            "type": "preview",
            "jpeg": base64.b64encode(jpeg.tobytes()).decode("ascii"),
            "box": None if box is None else [round(v * scale) for v in box],
            "countdown": countdown,
            "message": self._calibration.status_message(now),
        }


class PostureServer:
    """The event-loop side: WebSocket clients, and the last state for late joiners."""

    def __init__(self, loop):
        self._loop = loop
        self._clients = set()
        self._state = None  # last state sent; None while idle or never calibrated
        self.worker = None

    def emit_threadsafe(self, msg):
        """Called from the worker thread: hand msg to the event loop."""
        try:
            self._loop.call_soon_threadsafe(self._dispatch, msg)
        except RuntimeError:
            pass  # loop already closed during shutdown

    def _dispatch(self, msg):
        """Runs on the event loop thread."""
        kind = msg["type"]
        if kind == INTERNAL_IDLE:
            self._state = None
            return
        if kind == "state":
            self._state = msg["state"]
        # broadcast() writes to each connection without awaiting.
        broadcast(self._clients, json.dumps(msg))

    async def handler(self, ws):
        self._clients.add(ws)
        log.info("client connected (%d)", len(self._clients))
        try:
            if self._state is not None:
                await ws.send(json.dumps({"type": "state", "state": self._state}))
            async for raw in ws:
                self._on_message(raw)
        except ConnectionClosed:
            pass
        finally:
            self._clients.discard(ws)
            log.info("client disconnected (%d left)", len(self._clients))
            if not self._clients:
                self.worker.stop()

    def _on_message(self, raw):
        try:
            msg = json.loads(raw)
            kind = msg.get("type")
        except (ValueError, AttributeError):
            log.warning("ignoring malformed message: %.80r", raw)
            return
        if kind == "start_calibration":
            self.worker.start_calibration(_camera_index(msg.get("camera")))
        elif kind == "cancel":
            self.worker.cancel()
        elif kind == "list_cameras":
            self.worker.list_cameras()  # slow: runs in the worker thread
        else:
            log.warning("ignoring unknown message type: %r", kind)


def _camera_index(value):
    """The camera index from a message, or DEFAULT_CAMERA_INDEX if missing or invalid."""
    if value is None:
        return DEFAULT_CAMERA_INDEX
    # bool is an int subclass; reject it along with floats, strings and out-of-range values.
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_CAMERA_INDEX:
        return value
    log.warning("invalid camera index %r, using %d", value, DEFAULT_CAMERA_INDEX)
    return DEFAULT_CAMERA_INDEX


def watch_stdin(loop, stop):
    """Start a daemon thread that sets stop once stdin reaches EOF.

    The parent app holds the write end of our stdin. When it quits, or is
    killed, the OS closes that pipe and the read returns EOF, so the server
    shuts down (releasing the camera) instead of running on as an orphan.
    """
    if sys.stdin is None:
        log.warning("no stdin; the server will not exit when its parent does")
        return

    def run():
        try:
            for _ in sys.stdin.buffer:  # discard input; we only care about EOF
                pass
        except (OSError, ValueError):
            pass  # stdin closed or broken: same meaning as EOF
        log.info("stdin closed, shutting down")
        try:
            loop.call_soon_threadsafe(stop.set)
        except RuntimeError:
            pass  # loop already closed

    threading.Thread(target=run, name="stdin-watch", daemon=True).start()


async def run_server(detector):
    """Serve until a signal or stdin EOF. Returns the process exit code."""
    loop = asyncio.get_running_loop()
    server = PostureServer(loop)
    worker = PostureWorker(detector, server.emit_threadsafe)
    server.worker = worker

    # Bind first, so a taken port fails before any thread starts.
    try:
        ws_server = await serve(server.handler, HOST, PORT)
    except OSError as err:
        if err.errno != errno.EADDRINUSE:
            raise
        print(f"PORT_IN_USE {PORT}", flush=True)
        return EXIT_PORT_IN_USE

    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:
            pass  # Windows: Ctrl+C arrives as KeyboardInterrupt instead

    worker.start()
    try:
        async with ws_server:
            log.info("listening on ws://%s:%d (idle, camera closed)", HOST, PORT)
            print(f"READY ws://{HOST}:{PORT}", flush=True)
            watch_stdin(loop, stop)
            await stop.wait()
            log.info("shutting down")
    finally:
        worker.shutdown()  # the worker releases the camera as it exits
        await asyncio.to_thread(worker.join, 5.0)
    return 0


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    detector = PostureDetector()  # loads the Haar cascade; exits 1 if it's missing
    try:
        code = asyncio.run(run_server(detector))
    except KeyboardInterrupt:
        code = 0
    sys.exit(code)


if __name__ == "__main__":
    main()
