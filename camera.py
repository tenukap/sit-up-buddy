"""Thin wrapper around cv2.VideoCapture, plus a camera finder for the picker."""

import base64
import logging

import cv2

log = logging.getLogger(__name__)

# Capture size requested from the webcam. 640x480 is plenty for face detection
# and keeps Haar detection fast; raise it only if faces are too small to find.
FRAME_WIDTH = 640
FRAME_HEIGHT = 480

# Thumbnail size for list_cameras(), in px (4:3; wider frames are centre-cropped).
THUMB_WIDTH = 160
THUMB_HEIGHT = 120
THUMB_JPEG_QUALITY = 70

# Frames read per camera before giving up on it. Many webcams send a few dark
# frames while exposure settles, so one black frame doesn't mean a dead camera.
PROBE_FRAMES = 15

# Mean brightness (0-255) below which a frame counts as black. Covered lenses,
# privacy shutters and virtual cameras with no source land here.
BLACK_MEAN = 8


class Camera:
    def __init__(self):
        self._cap = None

    def open(self, index=0):
        self._cap = cv2.VideoCapture(index)
        if not self._cap.isOpened():
            self._cap = None
            raise RuntimeError(
                f"Could not open camera {index}. On macOS, allow camera access for the "
                "app running Python (Terminal, iTerm, VS Code, PyCharm...) in "
                "System Settings > Privacy & Security > Camera, then restart that app. "
                "Also check no other app is using the camera."
            )
        self._cap.set(cv2.CAP_PROP_FRAME_WIDTH, FRAME_WIDTH)
        self._cap.set(cv2.CAP_PROP_FRAME_HEIGHT, FRAME_HEIGHT)

    def read(self):
        """Return the next BGR frame, or None if no frame could be read."""
        if self._cap is None:
            return None
        ok, frame = self._cap.read()
        return frame if ok else None

    def release(self):
        if self._cap is not None:
            self._cap.release()
            self._cap = None


def list_cameras(max_index=5):
    """Probe camera indexes 0..max_index and return the ones that show a picture.

    Returns [{"index": i, "jpeg": <base64 JPEG thumbnail>}]. Each camera is
    released before the next is tried, and none is open when this returns.
    Slow (each open can take a moment, and may raise the macOS camera prompt),
    so call it off the asyncio loop.
    """
    found = []
    for index in range(max_index + 1):
        try:
            jpeg = _probe(index)
        except Exception:  # one broken driver shouldn't hide the other cameras
            log.warning("camera %d failed while probing, skipping", index, exc_info=True)
            continue
        if jpeg is not None:
            found.append({"index": index, "jpeg": base64.b64encode(jpeg).decode("ascii")})
    return found


def _probe(index):
    """JPEG bytes of one non-black frame from camera index, or None."""
    cap = cv2.VideoCapture(index)
    try:
        if not cap.isOpened():
            return None
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, FRAME_WIDTH)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, FRAME_HEIGHT)
        for _ in range(PROBE_FRAMES):
            ok, frame = cap.read()
            if ok and frame is not None and frame.mean() >= BLACK_MEAN:
                return _thumbnail(frame)
        return None
    finally:
        cap.release()  # always, so the camera (and its light) is free right away


def _thumbnail(frame):
    """Centre-crop frame to 4:3 and encode it as a THUMB_WIDTH x THUMB_HEIGHT JPEG."""
    h, w = frame.shape[:2]
    target = THUMB_WIDTH / THUMB_HEIGHT
    if w / h > target:  # too wide: trim the sides
        crop = round(h * target)
        x = (w - crop) // 2
        frame = frame[:, x : x + crop]
    elif w / h < target:  # too tall: trim top and bottom
        crop = round(w / target)
        y = (h - crop) // 2
        frame = frame[y : y + crop]
    small = cv2.resize(frame, (THUMB_WIDTH, THUMB_HEIGHT), interpolation=cv2.INTER_AREA)
    ok, jpeg = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, THUMB_JPEG_QUALITY])
    return jpeg.tobytes() if ok else None
