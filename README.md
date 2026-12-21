# Sit Up Buddy

A desktop pet that watches your posture through your webcam.

## What it does

Sit Up Buddy puts a small 3D pet on your desktop. It watches you through your webcam and is happy while you sit upright. When you slouch it first shows a warning and then gets mad. It cheers up again once you sit up straight.

## Install

macOS on Apple Silicon only for now.

Windows version: planned.

1. Download the `.dmg` from the [Releases](https://github.com/tenukap/sit-up-buddy/releases) page.
2. Open it and drag **Sit Up Buddy** to **Applications**.
3. The app is not signed, so the first time you open it, right-click the app, choose **Open**, then choose **Open** again.

If macOS says the app is damaged or blocked, go to **System Settings → Privacy & Security** and choose **Open Anyway**.

## First launch

- Allow camera access when macOS asks.
- It can take a minute or two on the very first start while macOS checks the app. Later starts take a few seconds.

## How to use it

1. Pick a pet and choose your camera.
2. Sit upright and press **Calibrate**. Hold still while it takes a few seconds of samples.
3. Slouch and watch the pet react.

## Privacy

Everything runs on your computer. No video is saved or sent anywhere.

## How it works

```
┌──────────────────────────┐   WebSocket (JSON)   ┌──────────────────────────┐
│  Python posture server   │ ◀──────────────────▶ │  Tauri window            │
│  OpenCV, Haar face       │  ws://127.0.0.1:8765 │  three.js pet            │
│  detection, headless     │                      │  setup and calibration   │
└──────────────────────────┘                      └──────────────────────────┘
```

A headless Python server (`server.py`) reads the webcam with OpenCV and uses Haar face detection to compare where your face is now with where it was during calibration. It sends the pet's state (`happy`, `warning` or `mad`) over a WebSocket on `127.0.0.1:8765`. The window (`pet-window/`) is a Tauri app that draws the pet with three.js. In the packaged app, the server is built with PyInstaller and bundled inside the app, and the app starts and stops it.

## Build from source

You need Python 3 (developed with 3.13), Node.js with npm, and the Rust toolchain for [Tauri](https://tauri.app/start/prerequisites/).

From the repo root:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
scripts/build-server.sh            # builds the server and copies it into pet-window/src-tauri/resources/
cd pet-window
npm install
npm run tauri build
```

The `.dmg` ends up in `pet-window/src-tauri/target/release/bundle/dmg/`.

### Dev mode

In dev mode the app does not start the server for you. Run it yourself in one terminal:

```sh
.venv/bin/python server.py
```

and start the window in another:

```sh
cd pet-window
npm install
npm run tauri dev
```

## Credits

Pets are [Cube Pets](https://kenney.nl) by Kenney (CC0).
