// Entry point: one window, two modes.
//
//   setup  pick a pet and calibrate (every launch; the saved pet is preselected)
//   pet    the small always-on-top pet, driven by {"type":"state"} messages
//
// A single PostureSocket lives for the whole session and is shared by both modes.

import { loadSavedPet } from "./pets.js";
import { PostureSocket } from "./socket.js";
import { hideSetup, initSetup, showSetup } from "./setup.js";
import { hidePet, initPet, setMood, setPetNotice, showPet } from "./pet.js";
import { usePetLayout, useSetupLayout } from "./window-mode.js";

const socket = new PostureSocket();

let mode = null; // "setup" | "pet"
let currentPet = null;
// True while the server is tracking posture for us: set by a successful
// calibration, cleared when a run fails or is cancelled or the socket drops
// (the server goes idle once it has no clients).
let tracking = false;

// Mode switches await several window calls; run them one at a time so a quick
// double right-click can't interleave two of them.
let switchChain = Promise.resolve();
function switchMode(fn) {
  switchChain = switchChain.then(fn).catch((err) => console.error("Mode switch failed:", err));
  return switchChain;
}

function enterSetup() {
  return switchMode(async () => {
    if (mode === "setup") return;
    mode = "setup";
    // In setup a missing server is reported when you press Calibrate, not retried.
    socket.setAutoReconnect(false);
    await useSetupLayout(() => {
      hidePet();
      showSetup({ pet: currentPet ?? loadSavedPet(), canKeep: tracking && socket.connected });
    });
  });
}

function enterPet(pet) {
  return switchMode(async () => {
    mode = "pet";
    currentPet = pet;
    socket.setAutoReconnect(true);
    await usePetLayout(() => {
      hideSetup();
      showPet(pet);
      updateNotice();
    });
  });
}

// ---------- Server messages that matter in any mode ----------

socket.on("state", ({ state }) => {
  tracking = true;
  setMood(state);
  updateNotice();
});

socket.on("calibration_result", ({ ok }) => {
  tracking = ok;
  updateNotice();
});

socket.on("open", updateNotice);

socket.on("close", () => {
  tracking = false;
  setMood("happy"); // don't leave the pet stuck looking mad with no data
  updateNotice();
});

// In pet mode, say why the pet isn't reacting. Clicking the note opens setup.
function updateNotice() {
  if (!socket.connected) setPetNotice("Server offline, reconnecting…");
  else if (!tracking) setPetNotice("Not tracking. Click to recalibrate");
  else setPetNotice(null);
}

// ---------- Start ----------

initSetup({
  socket,
  onCalibrated: enterPet,
  onKeep: enterPet,
  onCancel: () => {
    tracking = false;
  },
});
initPet({ openSetup: enterSetup });

// Calibration is needed on every launch, so always start in setup.
enterSetup();
