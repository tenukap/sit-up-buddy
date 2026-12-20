"""Live debug window. Press 'c' to calibrate (sit upright), 'q' to quit."""

import time

import cv2

from calibration import COUNTDOWN, SAMPLING, GuidedCalibration
from camera import Camera
from posture import EDGE_MARGIN_PX, SLOUCH_ASSUMED_SCORE, PostureDetector, PostureStateMachine

# How long the new baseline box and its numbers are highlighted after a
# successful calibration, so you can check it sits on your upright face.
BASELINE_CONFIRM_SECONDS = 3.0

WINDOW = "posture debug"
# BGR colours for the overlay.
FACE_COLOUR = (0, 255, 0)
CALIBRATION_FACE_COLOUR = (255, 0, 255)  # magenta: box being measured
BASELINE_COLOUR = (255, 128, 0)
TEXT_COLOUR = (200, 200, 200)
CALIBRATION_TEXT_COLOUR = (0, 255, 255)
ERROR_COLOUR = (0, 0, 255)
LOST_SLOUCH_COLOUR = (0, 165, 255)  # orange
LOST_AWAY_COLOUR = (160, 160, 160)  # gray
STATE_COLOURS = {"happy": (0, 200, 0), "warning": (0, 200, 255), "mad": (0, 0, 255)}


def draw_text(frame, text, row, colour=(255, 255, 255)):
    y = 30 + row * 28
    cv2.putText(frame, text, (10, y), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 0), 4)
    cv2.putText(frame, text, (10, y), cv2.FONT_HERSHEY_SIMPLEX, 0.7, colour, 2)


def draw_box(frame, box, colour, thickness):
    x, y, w, h = (int(v) for v in box)
    cv2.rectangle(frame, (x, y), (x + w, y + h), colour, thickness)


def main():
    camera = Camera()
    camera.open(0)
    detector = PostureDetector()
    machine = PostureStateMachine()
    calibration = GuidedCalibration(detector)

    confirm_until = 0.0
    message = "press 'c' and sit upright to calibrate"
    message_colour = TEXT_COLOUR
    smoothed = None
    lost_slouch = False

    try:
        while True:
            frame = camera.read()
            if frame is None:
                time.sleep(0.01)  # camera warming up or hiccup; try again
                continue
            now = time.monotonic()
            box = detector.detect_face(frame, now)

            if calibration.active:
                result = calibration.update(box, frame.shape[1], now)
                if result is not None and result.ok:
                    machine = PostureStateMachine()
                    smoothed = None
                    confirm_until = now + BASELINE_CONFIRM_SECONDS
                    message, message_colour = "", TEXT_COLOUR
                elif result is not None:
                    message, message_colour = result.reason, ERROR_COLOUR
            elif detector.calibrated:
                if box is not None:
                    smoothed = detector.smooth(detector.score(box))
                    machine.update(smoothed, now)
                else:
                    smoothed = None
                    lost_slouch = detector.lost_face_is_slouch(now)
                    if lost_slouch:
                        machine.update(SLOUCH_ASSUMED_SCORE, now, assumed=True)
                    else:
                        machine.update(None, now)

            confirming = not calibration.active and now < confirm_until
            if detector.calibrated:
                base = (detector.base_x, detector.base_y, detector.base_w, detector.base_h)
                draw_box(frame, base, BASELINE_COLOUR, 3 if confirming else 1)
            if box is not None:
                colour = CALIBRATION_FACE_COLOUR if calibration.active else FACE_COLOUR
                draw_box(frame, box, colour, 2)

            if calibration.phase == COUNTDOWN:
                left = calibration.seconds_left(now)
                draw_text(frame, f"Sit upright... sampling in {left:.1f}s", 0, CALIBRATION_TEXT_COLOUR)
            elif calibration.phase == SAMPLING:
                left = calibration.seconds_left(now)
                draw_text(frame, f"CALIBRATING... hold still ({left:.1f}s)", 0, CALIBRATION_TEXT_COLOUR)
                draw_text(frame, f"face seen {calibration.seen_fraction:.0%} of frames", 1,
                          CALIBRATION_TEXT_COLOUR)
            elif confirming:
                ratio = detector.base_h / detector.base_w
                draw_text(frame, f"Calibrated from {len(calibration.samples)}/"
                                 f"{calibration.sample_frames} frames", 0, BASELINE_COLOUR)
                draw_text(frame, f"baseline y={detector.base_y:.0f}px  w={detector.base_w:.0f}px  "
                                 f"h/w={ratio:.2f}", 1, BASELINE_COLOUR)
                draw_text(frame, "Is the blue box on your upright face? If not, press 'c'", 2, BASELINE_COLOUR)
            elif detector.calibrated:
                if smoothed is not None:
                    draw_text(frame, f"score: {smoothed:+.2f}", 0)
                elif lost_slouch:
                    draw_text(frame, "LOST (slouch assumed)", 0, LOST_SLOUCH_COLOUR)
                else:
                    draw_text(frame, "LOST (away)", 0, LOST_AWAY_COLOUR)
                draw_text(frame, f"state: {machine.state}", 1, STATE_COLOURS[machine.state])
                gap = detector.bottom_gap()
                if gap is not None:
                    edge = "YES" if detector.near_bottom_edge() else "no"
                    colour = LOST_SLOUCH_COLOUR if edge == "YES" else TEXT_COLOUR
                    draw_text(frame, f"near bottom: {edge} (gap {gap}px, margin {EDGE_MARGIN_PX})", 2, colour)
                up = "yes" if detector.face_moving_up() else "no"
                draw_text(frame, f"moving up: {up}", 3, TEXT_COLOUR)
            if not calibration.active and not confirming and message:
                draw_text(frame, message, 4 if detector.calibrated else 0, message_colour)

            cv2.imshow(WINDOW, frame)
            key = cv2.waitKey(1) & 0xFF
            if key == ord("q"):
                break
            if key == ord("c") and not calibration.active:
                calibration.start(now)
                confirm_until = 0.0
                message = ""
    finally:
        camera.release()
        cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
