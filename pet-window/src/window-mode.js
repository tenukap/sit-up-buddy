// Size, place and flag the one app window for each mode.
//
// The window is hidden while it changes, so you never see it resize in its old
// spot and then jump, or one mode's page squeezed into the other's size:
// hide -> swap the page (the swap callback) -> resize -> move -> set flags -> show.

import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";

const appWindow = getCurrentWindow();

const SETUP_SIZE = { width: 440, height: 600 };

// Width and height of the square pet-mode window, in logical pixels. pet.js
// scales the model, shake and speech bubble from this too.
export const PET_WINDOW_SIZE = 160;

// Gap between the pet window and the work-area edges, as a share of
// PET_WINDOW_SIZE (0.06 of 160 = 10 logical pixels).
const PET_MARGIN_RATIO = 0.06;
const PET_MARGIN = Math.round(PET_WINDOW_SIZE * PET_MARGIN_RATIO);

export async function useSetupLayout(swap) {
  await appWindow.hide();
  swap();
  await appWindow.setAlwaysOnTop(false);
  await setSkipTaskbar(false);
  await appWindow.setSize(new LogicalSize(SETUP_SIZE.width, SETUP_SIZE.height));
  await appWindow.center(); // centre of the monitor the window is on
  await appWindow.show();
  await appWindow.setFocus();
}

export async function usePetLayout(swap) {
  await appWindow.hide();
  swap();
  await appWindow.setSize(new LogicalSize(PET_WINDOW_SIZE, PET_WINDOW_SIZE));

  // Bottom-right of the work area (the screen minus menu bar / Dock / taskbar)
  // of the monitor the setup window was on. Monitor values are physical pixels,
  // so convert the logical size and margin with that monitor's scale factor.
  const monitor = await currentMonitor();
  if (monitor) {
    const { position, size } = monitor.workArea;
    const scale = monitor.scaleFactor;
    const margin = Math.round(PET_MARGIN * scale);
    const petPx = Math.round(PET_WINDOW_SIZE * scale);
    const x = position.x + size.width - petPx - margin;
    const y = position.y + size.height - petPx - margin;
    await appWindow.setPosition(new PhysicalPosition(x, y));
  }

  await appWindow.setAlwaysOnTop(true);
  await setSkipTaskbar(true);
  await appWindow.show();
}

export function closeApp() {
  return appWindow.close();
}

export function startDragging() {
  return appWindow.startDragging();
}

// Hides the taskbar entry on Windows and Linux. macOS has no per-window Dock
// entry, so it does nothing there; don't let that stop the mode switch.
async function setSkipTaskbar(skip) {
  try {
    await appWindow.setSkipTaskbar(skip);
  } catch (err) {
    console.warn("setSkipTaskbar not supported here:", err);
  }
}
