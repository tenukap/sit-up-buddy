"""Guided calibration: a countdown to sit up straight, then sampling face boxes.

Shared by debug_view.py and server.py. It holds no camera and draws nothing:
feed it one detection per frame and it tells you when the run has ended.
"""

from typing import NamedTuple

# Seconds between starting calibration and sampling starting, to sit up
# straight. Nothing is recorded during the countdown.
CALIBRATION_COUNTDOWN_SECONDS = 3.0

# How long calibration collects upright face boxes. ~3 s at 30 fps gives ~90
# samples; raise it if calibration fails in poor light (fewer faces detected).
CALIBRATION_SECONDS = 3.0

COUNTDOWN = "countdown"
SAMPLING = "sampling"


class CalibrationResult(NamedTuple):
    ok: bool
    reason: str


class GuidedCalibration:
    """One calibration run at a time, advanced frame by frame.

    Call start(now), then update(box, frame_width, now) for every frame.
    update() returns None while the run goes on and a CalibrationResult when
    it ends. On success the detector holds the new baseline; on failure it
    keeps the previous one (see PostureDetector.calibrate).
    """

    def __init__(self, detector, countdown_s=CALIBRATION_COUNTDOWN_SECONDS,
                 sampling_s=CALIBRATION_SECONDS):
        self._detector = detector
        self._countdown_s = countdown_s
        self._sampling_s = sampling_s
        self.phase = None  # None, COUNTDOWN or SAMPLING
        self.phase_end = 0.0
        self.samples = []  # face boxes seen while sampling
        self.sample_frames = 0  # frames sampled, with or without a face

    @property
    def active(self):
        return self.phase is not None

    def start(self, now):
        """Begin (or restart) a run: countdown first, then sampling."""
        self.phase, self.phase_end = COUNTDOWN, now + self._countdown_s
        self.samples, self.sample_frames = [], 0

    def cancel(self):
        self.phase = None

    def seconds_left(self, now):
        """Seconds left in the current phase, or None when not running."""
        return max(0.0, self.phase_end - now) if self.active else None

    @property
    def seen_fraction(self):
        return len(self.samples) / self.sample_frames if self.sample_frames else 0.0

    def update(self, box, frame_width, now):
        """Feed one frame's face box (or None). Returns a result once the run ends."""
        if self.phase == COUNTDOWN:
            if now >= self.phase_end:
                self.phase, self.phase_end = SAMPLING, now + self._sampling_s
            return None
        if self.phase != SAMPLING:
            return None
        self.sample_frames += 1
        if box is not None:
            self.samples.append(box)
        if now < self.phase_end:
            return None
        self.phase = None
        try:
            self._detector.calibrate(self.samples, self.sample_frames, frame_width)
        except ValueError as err:
            return CalibrationResult(False, str(err))
        return CalibrationResult(
            True, f"Calibrated from {len(self.samples)}/{self.sample_frames} frames"
        )

    def status_message(self, now):
        """One line telling the user what to do right now."""
        left = self.seconds_left(now)
        if self.phase == COUNTDOWN:
            return f"Sit upright... sampling in {left:.1f}s"
        if self.phase == SAMPLING:
            return f"Hold still ({left:.1f}s), face seen {self.seen_fraction:.0%} of frames"
        return ""
