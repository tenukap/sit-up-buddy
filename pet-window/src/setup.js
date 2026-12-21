// Setup mode: pick a pet, then calibrate against the Python server.
//
// Views inside the card:
//   "pick"         pet grid + camera picker + Calibrate
//   "calibrating"  connecting, then the server's preview / countdown / message
//   "failed"       the reason, with Try again and Back

import { PETS, savePet } from "./pets.js";
import { SERVER_URL } from "./socket.js";
import { closeApp } from "./window-mode.js";

const $ = (id) => document.getElementById(id);

const root = $("setup");
const pickView = $("setup-pick");
const calibrateView = $("setup-calibrate");
const grid = $("pet-grid");
const selectedName = $("selected-name");
const calibrateButton = $("calibrate");
const keepButton = $("keep-calibration");

const previewImage = $("preview-image");
const previewBox = $("preview-box");
const previewPlaceholder = $("preview-placeholder");
const countdown = $("countdown");
const checklist = $("checklist");
const calibrationMessage = $("calibration-message");
const backButton = $("calibration-back");
const tryAgainButton = $("try-again");

const cameraList = $("camera-list");
const cameraStatus = $("camera-status");
const refreshButton = $("camera-refresh");

const SERVER_ADDRESS = SERVER_URL.replace("ws://", "");
const CAMERA_STORAGE_KEY = "posturePet.cameraIndex";

let socket = null;
let callbacks = null;
let view = "pick";
let selected = null; // the chosen pet
let cameras = []; // [{ index, jpeg }] from the last list_cameras answer
let selectedCamera = null; // camera index to calibrate with, or null (Calibrate disabled)
let listing = false; // a list_cameras request is waiting for its answer
let listRequest = 0; // bumped per request, so a stale connect attempt is ignored
let latestBox = null; // face box for the preview image being decoded

/**
 * socket: the shared PostureSocket.
 * onCalibrated(pet): calibration succeeded with this pet.
 * onKeep(pet): leave setup without recalibrating (server is still tracking).
 * onCancel(): a running calibration was cancelled (server is now idle).
 */
export function initSetup(options) {
  socket = options.socket;
  callbacks = options;

  for (const pet of PETS) grid.append(petButton(pet));

  refreshButton.addEventListener("click", refreshCameras);
  calibrateButton.addEventListener("click", startCalibration);
  tryAgainButton.addEventListener("click", startCalibration);
  backButton.addEventListener("click", backToPick);
  keepButton.addEventListener("click", () => {
    savePet(selected);
    callbacks.onKeep(selected);
  });
  $("setup-quit").addEventListener("click", () => closeApp());

  // Server messages are only meaningful while a calibration is on screen.
  socket.on("preview", (msg) => view === "calibrating" && showPreview(msg));
  socket.on("calibration_result", (msg) => view === "calibrating" && finish(msg));
  socket.on("cameras", onCameras);
  socket.on("close", () => {
    if (view === "calibrating") {
      fail("Lost the connection to the posture server. Check it's still running, then try again.");
    }
    if (listing) {
      listing = false;
      showCameraProblem("Lost the connection to the posture server. Check it's still running, then press Refresh.");
    }
  });

  previewImage.addEventListener("load", placeBox);
}

/** pet: the pet to preselect (or null). canKeep: offer "Back to pet" (server still tracking). */
export function showSetup({ pet, canKeep }) {
  root.hidden = false;
  select(pet);
  showPick(canKeep);
  requestCameras();
}

export function hideSetup() {
  root.hidden = true;
}

// ---------- Pick view ----------

function petButton(pet) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "pet-option";
  button.dataset.petId = pet.id;
  button.setAttribute("role", "radio");
  button.setAttribute("aria-checked", "false");
  button.setAttribute("aria-label", pet.label);
  button.title = pet.label;
  const img = document.createElement("img");
  img.src = pet.preview;
  img.alt = "";
  img.draggable = false;
  button.append(img);
  button.addEventListener("click", () => select(pet));
  return button;
}

function select(pet) {
  selected = pet;
  for (const button of grid.children) {
    const on = button.dataset.petId === pet?.id;
    button.classList.toggle("selected", on);
    button.setAttribute("aria-checked", String(on));
  }
  selectedName.textContent = pet ? pet.label : "Pick a pet to get started";
  updateButtons();
}

function updateButtons() {
  calibrateButton.disabled = !selected || selectedCamera === null;
  keepButton.disabled = !selected;
}

function showPick(canKeep) {
  view = "pick";
  pickView.hidden = false;
  calibrateView.hidden = true;
  keepButton.hidden = !canKeep;
  calibrateButton.textContent = canKeep ? "Recalibrate" : "Calibrate";
}

function backToPick() {
  if (view === "calibrating") {
    socket.send({ type: "cancel" }); // server goes idle and releases the camera
    callbacks.onCancel();
  }
  showPick(false); // the server is idle now, so there is no calibration to keep
}

// ---------- Camera picker ----------

/**
 * Ask the server for its cameras. With stopTracking, first cancel the running
 * tracker: the server refuses to probe cameras while one is in use.
 */
async function requestCameras({ stopTracking = false } = {}) {
  const request = ++listRequest;
  listing = true;
  cameras = [];
  selectedCamera = null;
  renderCameras();
  showCameraStatus("Looking for cameras…");
  refreshButton.disabled = true;
  updateButtons();

  try {
    await socket.connect();
  } catch {
    if (request !== listRequest) return; // a newer request took over
    listing = false;
    showCameraProblem(
      `Can't reach the posture server at ${SERVER_ADDRESS}. ` +
        "Start it with “python server.py”, then press Refresh.",
    );
    return;
  }
  if (request !== listRequest) return;

  if (stopTracking) {
    socket.send({ type: "cancel" }); // queued before list_cameras on the server
    callbacks.onCancel();
    showPick(false);
  }
  socket.send({ type: "list_cameras" });
}

function refreshCameras() {
  // "Back to pet" showing means the server is tracking, and would refuse.
  requestCameras({ stopTracking: !keepButton.hidden });
}

function onCameras({ cameras: found, error }) {
  if (!listing) return; // not ours (or setup was left meanwhile)
  listing = false;
  refreshButton.disabled = false;

  if (error) {
    if (!keepButton.hidden) {
      // Refused because the pet is tracking. Recalibrate can still use the
      // camera it is tracking with; Refresh stops tracking to look again.
      selectedCamera = loadSavedCamera() ?? 0;
      showCameraStatus(
        `In use for tracking: Camera ${selectedCamera}. Refresh stops tracking and looks for cameras.`,
      );
      updateButtons();
    } else {
      showCameraProblem(error);
    }
    return;
  }

  cameras = Array.isArray(found) ? found : [];
  if (cameras.length === 0) {
    showCameraProblem(
      "No working camera found. Check one is connected, not covered and not used by another app, then press Refresh.",
    );
    return;
  }
  // Preselect the saved camera; if it's gone, the first one (without saving it,
  // so a camera that's only unplugged for now comes back next time).
  const saved = loadSavedCamera();
  selectedCamera = cameras.some((c) => c.index === saved) ? saved : cameras[0].index;
  renderCameras();
  showCameraStatus("");
  updateButtons();
}

function renderCameras() {
  cameraList.replaceChildren(...cameras.map(cameraButton));
  cameraList.hidden = cameras.length === 0;
}

function cameraButton({ index, jpeg }) {
  const label = `Camera ${index}`;
  const on = index === selectedCamera;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "camera-option";
  button.classList.toggle("selected", on);
  button.setAttribute("role", "radio");
  button.setAttribute("aria-checked", String(on));
  const img = document.createElement("img");
  img.src = `data:image/jpeg;base64,${jpeg}`;
  img.alt = "";
  img.draggable = false;
  const caption = document.createElement("span");
  caption.textContent = label;
  button.append(img, caption);
  button.addEventListener("click", () => {
    selectedCamera = index;
    saveCamera(index);
    renderCameras();
    updateButtons();
  });
  return button;
}

function showCameraStatus(text) {
  cameraStatus.textContent = text;
  cameraStatus.classList.remove("error");
}

/** No usable camera list: say why, and keep Calibrate off until Refresh works. */
function showCameraProblem(text) {
  cameras = [];
  selectedCamera = null;
  renderCameras();
  cameraStatus.textContent = text;
  cameraStatus.classList.add("error");
  refreshButton.disabled = false;
  updateButtons();
}

function loadSavedCamera() {
  const value = Number.parseInt(localStorage.getItem(CAMERA_STORAGE_KEY), 10);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function saveCamera(index) {
  localStorage.setItem(CAMERA_STORAGE_KEY, String(index));
}

// ---------- Calibrate view ----------

async function startCalibration() {
  if (!selected || selectedCamera === null) return;
  const camera = selectedCamera;
  saveCamera(camera);
  view = "calibrating";
  pickView.hidden = true;
  calibrateView.hidden = false;
  resetPreview("Connecting to the posture server…");
  calibrationMessage.textContent = "";
  calibrationMessage.classList.remove("error");
  checklist.hidden = false;
  tryAgainButton.hidden = true;
  backButton.textContent = "Cancel";

  try {
    await socket.connect();
  } catch {
    if (view === "calibrating") {
      fail(
        `Can't reach the posture server at ${SERVER_ADDRESS}. ` +
          "Start it with “python server.py”, then try again.",
      );
    }
    return;
  }
  if (view !== "calibrating") return; // cancelled while connecting

  socket.send({ type: "start_calibration", camera });
  previewPlaceholder.textContent = "Opening the camera…";
}

function showPreview({ jpeg, box, countdown: secondsLeft, message }) {
  latestBox = box;
  previewImage.src = `data:image/jpeg;base64,${jpeg}`;
  previewImage.hidden = false;
  previewPlaceholder.hidden = true;

  const counting = typeof secondsLeft === "number";
  countdown.hidden = !counting;
  if (counting) countdown.textContent = String(Math.max(1, Math.ceil(secondsLeft)));
  // The checklist is up until sampling starts; then only the server's message.
  checklist.hidden = !counting;
  calibrationMessage.textContent = message ?? "";
}

// The box is in preview-image pixels; place it as percentages of that image so
// it lines up whatever size the image is drawn at.
function placeBox() {
  const { naturalWidth: w, naturalHeight: h } = previewImage;
  if (!latestBox || !w || !h) {
    previewBox.hidden = true;
    return;
  }
  const [x, y, bw, bh] = latestBox;
  Object.assign(previewBox.style, {
    left: `${(x / w) * 100}%`,
    top: `${(y / h) * 100}%`,
    width: `${(bw / w) * 100}%`,
    height: `${(bh / h) * 100}%`,
  });
  previewBox.hidden = false;
}

// The server's wording for a run that saw too few faces, e.g.
// "Too few faces (12 < 30), try again" (posture.py).
const TOO_FEW_FACES = /^Too few faces/;

function finish({ ok, reason }) {
  if (!ok) {
    if (TOO_FEW_FACES.test(reason ?? "")) fail("Face the camera in good light, then try again.");
    else fail(reason || "Calibration failed, try again.");
    return;
  }
  view = "done";
  savePet(selected);
  callbacks.onCalibrated(selected);
}

function fail(reason) {
  view = "failed";
  resetPreview("Calibration didn't work");
  checklist.hidden = true;
  calibrationMessage.textContent = reason;
  calibrationMessage.classList.add("error");
  tryAgainButton.hidden = false;
  backButton.textContent = "Back";
  tryAgainButton.focus();
}

function resetPreview(placeholderText) {
  latestBox = null;
  previewImage.hidden = true;
  previewImage.removeAttribute("src");
  previewBox.hidden = true;
  countdown.hidden = true;
  previewPlaceholder.hidden = false;
  previewPlaceholder.textContent = placeholderText;
}
