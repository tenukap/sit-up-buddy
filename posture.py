"""Face-box slouch detection and a happy/warning/mad state machine."""

import os
import sys
from collections import deque
from statistics import median

import cv2

# --- Detection -------------------------------------------------------------

# Haar cascade bundled with opencv-python. Frontal faces only. Always loaded
# from cv2.data.haarcascades (see load_cascade), never from a relative path.
CASCADE_FILE = "haarcascade_frontalface_default.xml"

# Image pyramid step for detectMultiScale. Smaller (1.05) finds more faces but is
# slower; larger (1.2) is faster but may miss faces.
SCALE_FACTOR = 1.1

# How many overlapping hits a face needs. Raise (7-8) if you get false boxes on
# background objects; lower (3-4) if your face keeps disappearing.
MIN_NEIGHBORS = 6

# Smallest face in pixels. At 640x480 a seated face is ~120-250 px wide; this
# filters tiny false positives. Lower it if you sit far from the camera.
MIN_FACE_SIZE = (80, 80)

# --- Scoring ---------------------------------------------------------------

# Weight for how far the face dropped, in face-widths. Slouching mostly moves
# the head down, so this is the main signal. Raise to react more to sinking.
DROP_WEIGHT = 1.0

# Weight for how much the face grew (you leaned toward the screen). Box width
# is noisy frame to frame, so keep this at or below DROP_WEIGHT.
GROW_WEIGHT = 0.8

# Number of recent scores averaged to remove jitter. Higher = steadier but
# slower to react (at ~30 fps, 8 frames is about a quarter second).
SMOOTHING_WINDOW = 8

# Fewest face boxes calibrate() accepts. Fewer means the median is unreliable.
MIN_CALIBRATION_SAMPLES = 15

# Share of calibration frames that must contain a face. Below this the run is
# rejected (face kept dropping out). Lower it only for very poor lighting.
MIN_FACE_SEEN_FRAC = 0.8

# The median face centre must lie in the middle this share of the frame width
# (0.6 = middle 60%). Off-centre faces are often turned, which skews the box.
CENTRE_ZONE_FRAC = 0.6

# Median face width must be at least this share of the frame width (0.12 of
# 640 = ~77 px). Tiny boxes are usually false detections, or you sit too far.
MIN_FACE_WIDTH_FRAC = 0.12

# --- State machine ---------------------------------------------------------

# Smoothed score above which you count as slouching. Lower = stricter pet.
ENTER_THRESHOLD = 0.25

# Smoothed score you must drop below to stop slouching. Keep it clearly below
# ENTER_THRESHOLD; the gap is what stops the state flickering at the edge.
EXIT_THRESHOLD = 0.15

# Seconds the smoothed score must stay below EXIT_THRESHOLD before a slouch
# ends. A shorter dip changes nothing (the slouch clock just pauses during it).
EXIT_GRACE_SECONDS = 1.5

# Seconds of continuous slouching before the pet goes "warning".
WARNING_SECONDS = 2.0

# Seconds of further slouching, counted from when "warning" began, before the
# pet goes "mad". Mad then lasts until the slouch ends (grace period passed).
MAD_AFTER_WARNING_SECONDS = 5.0

# Seconds without a face before you count as away. Shorter gaps are treated as
# detector flicker; after this the state is frozen and slouch time stops.
FACE_LOST_GRACE_S = 3.0

# --- Lost face during a slouch ---------------------------------------------

# Longest a lost face may be assumed to be a slouch. After this you count as
# away. Lower it if leaving the desk too often counts as slouching.
MAX_LOST_SLOUCH_SECONDS = 15.0

# If the last face's bottom edge was this close to the frame bottom (pixels),
# it probably slid out of the bottom. Raise it if your camera sits low.
EDGE_MARGIN_PX = 60

# Condition 3 looks at real detections from this many seconds before the face
# was lost. Longer catches slower sinks but also older, unrelated movement.
TREND_WINDOW_SECONDS = 1.5

# If the face top moved down by at least this many base face-widths across
# TREND_WINDOW_SECONDS, it was sinking. Lower = more sensitive to slow sinks.
DROP_TREND = 0.1

# Length of each of the two windows face_moving_up() compares (latest vs the
# one before). Shorter reacts faster to standing up but is noisier.
UP_WINDOW_SECONDS = 0.5

# Rise, in base face-widths, between those two windows that counts as moving
# up (standing up / sitting back). Raise it if jitter blocks real slouches.
UP_TREND = 0.05

# How long real detections are kept: enough for the longest window above.
HISTORY_SECONDS = max(TREND_WINDOW_SECONDS, 2 * UP_WINDOW_SECONDS)

# Score fed to the state machine while a lost face is assumed to be a slouch.
# Must be above ENTER_THRESHOLD so the slouch timers start and keep running.
SLOUCH_ASSUMED_SCORE = 0.6


def load_cascade(filename):
    """Load a Haar cascade XML from cv2.data.haarcascades.

    If the file is missing or OpenCV can't parse it, print the full path tried
    to stderr and exit with code 1: without a cascade there is no detection.
    """
    path = os.path.join(cv2.data.haarcascades, filename)
    if not os.path.isfile(path):
        print(f"Haar cascade not found: {path}", file=sys.stderr, flush=True)
        sys.exit(1)
    cascade = cv2.CascadeClassifier(path)
    if cascade.empty():
        print(f"Haar cascade could not be loaded: {path}", file=sys.stderr, flush=True)
        sys.exit(1)
    return cascade


class PostureDetector:
    def __init__(self):
        self._cascade = load_cascade(CASCADE_FILE)
        self.base_x = None  # only used to draw the baseline box
        self.base_y = None
        self.base_w = None
        self.base_h = None
        self._recent = deque(maxlen=SMOOTHING_WINDOW)
        self._history = deque()  # (time, box) of real faces, last HISTORY_SECONDS
        self._last_smoothed = None  # smoothed score of the latest real face
        self._frame_h = None

    @property
    def calibrated(self):
        return self.base_w is not None

    def detect_face(self, frame, now=None):
        """Return (x, y, w, h) of the biggest face in the frame, or None.

        Pass now (seconds) to remember the detection for lost_face_is_slouch().
        """
        self._frame_h = frame.shape[0]
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        gray = cv2.equalizeHist(gray)  # helps in dim or uneven lighting
        faces = self._cascade.detectMultiScale(
            gray,
            scaleFactor=SCALE_FACTOR,
            minNeighbors=MIN_NEIGHBORS,
            minSize=MIN_FACE_SIZE,
        )
        if len(faces) == 0:
            return None
        x, y, w, h = max(faces, key=lambda f: f[2] * f[3])
        box = int(x), int(y), int(w), int(h)
        if now is not None:
            self._history.append((now, box))
            while now - self._history[0][0] > HISTORY_SECONDS:
                self._history.popleft()
        return box

    def calibrate(self, samples, total_frames=None, frame_width=None):
        """Store the median upright face box from a list of boxes.

        total_frames: frames sampled, faces or not (enables the seen-share check).
        frame_width: frame width in px (enables the centre and size checks).
        Raises ValueError with a short, displayable reason; on failure the
        previous baseline is kept.
        """
        if len(samples) < MIN_CALIBRATION_SAMPLES:
            raise ValueError(
                f"Too few faces ({len(samples)} < {MIN_CALIBRATION_SAMPLES}), try again"
            )
        if total_frames and len(samples) / total_frames < MIN_FACE_SEEN_FRAC:
            raise ValueError("Face lost too often, try again")
        x = median(s[0] for s in samples)
        y = median(s[1] for s in samples)
        w = median(s[2] for s in samples)
        h = median(s[3] for s in samples)
        if frame_width:
            margin = frame_width * (1 - CENTRE_ZONE_FRAC) / 2
            if not margin <= x + w / 2 <= frame_width - margin:
                raise ValueError("Face not centred, move to the middle and try again")
            if w < MIN_FACE_WIDTH_FRAC * frame_width:
                raise ValueError("Face too small (false detection?), move closer and try again")
        self.base_x, self.base_y, self.base_w, self.base_h = x, y, w, h
        self._recent.clear()
        self._history.clear()
        self._last_smoothed = None

    def score(self, box):
        """Raw slouch score for one box: 0 when upright, higher when slouched."""
        if not self.calibrated:
            raise RuntimeError("calibrate() must be called before score()")
        _, y, w, _ = box
        drop = (y - self.base_y) / self.base_w
        grow = (w - self.base_w) / self.base_w
        return DROP_WEIGHT * drop + GROW_WEIGHT * grow

    def smooth(self, score):
        """Add a raw score and return the average of the last SMOOTHING_WINDOW."""
        self._recent.append(score)
        self._last_smoothed = sum(self._recent) / len(self._recent)
        return self._last_smoothed

    def _ys_between(self, start, end):
        """Face-top y of real detections with start < time <= end."""
        return [box[1] for t, box in self._history if start < t <= end]

    def face_moving_up(self):
        """True if the face rose over the last UP_WINDOW_SECONDS of detections.

        Compares the average y of the latest window with the window before it,
        both measured back from the last real detection.
        """
        if not self.calibrated or not self._history:
            return False
        last = self._history[-1][0]
        recent = self._ys_between(last - UP_WINDOW_SECONDS, last)
        before = self._ys_between(last - 2 * UP_WINDOW_SECONDS, last - UP_WINDOW_SECONDS)
        if not recent or not before:
            return False
        rise = sum(before) / len(before) - sum(recent) / len(recent)  # y grows downward
        return rise > UP_TREND * self.base_w

    def bottom_gap(self):
        """Pixels between the last real face's bottom edge and the frame bottom."""
        if not self._history or self._frame_h is None:
            return None
        _, (_, y, _, h) = self._history[-1]
        return self._frame_h - (y + h)

    def near_bottom_edge(self):
        """Condition 2: the last real face was within EDGE_MARGIN_PX of the bottom."""
        gap = self.bottom_gap()
        return gap is not None and gap <= EDGE_MARGIN_PX

    def lost_face_is_slouch(self, now):
        """True if a currently missing face most likely slouched out of view.

        Only for the first MAX_LOST_SLOUCH_SECONDS since the last real face,
        and only if that face was heading down (any of the three checks).
        """
        if not self.calibrated or not self._history:
            return False
        last_time, (_, last_y, _, _) = self._history[-1]
        if now - last_time >= MAX_LOST_SLOUCH_SECONDS:
            return False
        # Conditions 1 and 2 are ignored while the face was rising (standing up).
        if not self.face_moving_up():
            # 1. Still scoring as a slouch.
            if self._last_smoothed is not None and self._last_smoothed > EXIT_THRESHOLD:
                return True
            # 2. It was touching the bottom of the frame.
            if self.near_bottom_edge():
                return True
        # 3. It sank over the last TREND_WINDOW_SECONDS of real detections.
        window = self._ys_between(last_time - TREND_WINDOW_SECONDS, last_time)
        return len(window) >= 2 and last_y - window[0] >= DROP_TREND * self.base_w


class PostureStateMachine:
    def __init__(self):
        self.state = "happy"
        self._slouching = False
        # Slouch clock: runs while slouching; paused while away or during a dip
        # below EXIT_THRESHOLD. Only reset when a new slouch starts.
        self._slouch_time = 0.0
        self._warning_at = None  # slouch-clock reading when "warning" began
        self._below = False  # latest score was under EXIT_THRESHOLD
        self._below_time = 0.0  # how long it has stayed under, mid-slouch
        self._last_time = None
        self._last_face_time = None

    def _away(self, now):
        return self._last_face_time is None or now - self._last_face_time >= FACE_LOST_GRACE_S

    def _start_slouch(self):
        self._slouching = True
        self._slouch_time = 0.0
        self._warning_at = None
        self._below = False
        self._below_time = 0.0

    def _advance(self, dt):
        """Run the clocks for dt seconds spent in the latest observed posture."""
        if not self._slouching:
            return
        if self._below:
            self._below_time += dt
            if self._below_time >= EXIT_GRACE_SECONDS:
                self._slouching = False
                self._below = False
                self._below_time = 0.0
            return
        self._slouch_time += dt
        if self._warning_at is None and self._slouch_time >= WARNING_SECONDS:
            self._warning_at = self._slouch_time

    def _current_state(self):
        if not self._slouching or self._warning_at is None:
            return "happy"
        if self._slouch_time - self._warning_at >= MAD_AFTER_WARNING_SECONDS:
            return "mad"
        return "warning"

    def update(self, score, now, assumed=False):
        """Feed a smoothed score (or None if no face) and a time in seconds.

        assumed=True marks a synthetic score for a face that slouched out of
        view. It drives the slouch timers but is not a sighting, so once those
        scores stop, the dropout allowance has already run out and None means
        away immediately.
        """
        dt = 0.0 if self._last_time is None else now - self._last_time
        self._last_time = now

        if score is None:
            # Brief dropout: assume you're still sitting the same way.
            # Longer: you're away, so hold the state and stop the clocks.
            if not self._away(now):
                self._advance(dt)
                self.state = self._current_state()
            return self.state

        was_away = self._away(now)
        if not assumed:
            self._last_face_time = now

        # The time since the last update was spent in the previous posture.
        if assumed or not was_away:
            self._advance(dt)

        if self._slouching:
            # Only a run of scores under EXIT_THRESHOLD counts towards the exit
            # grace; anything at or above it (hysteresis band too) restarts it.
            self._below = score < EXIT_THRESHOLD
            if not self._below:
                self._below_time = 0.0
        elif score > ENTER_THRESHOLD:
            self._start_slouch()

        self.state = self._current_state()
        return self.state
