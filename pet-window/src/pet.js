// Pet mode: the 3D pet, its moods, dragging and the way back to setup.
//
// The renderer is created on the first showPet() and kept; switching pets swaps
// only the model. Rendering stops while setup mode is showing.
//
// Mood flow back to happy:
//   warning -> happy   cheer (gesture-positive once) -> playful cycle
//   mad     -> happy   calming (~2 s) -> cheer -> playful cycle
// Any mood change cancels whatever happy-side phase is running (stopHappyExtras).

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { PET_WINDOW_SIZE, startDragging } from "./window-mode.js";

// ---------- Mood config ----------
const MOODS = {
  happy: { clip: "idle", timeScale: 1, tint: 0, shake: false, bubble: false },
  warning: { clip: "gesture-negative", timeScale: 1, tint: 0, shake: false, bubble: true },
  mad: { clip: "run", timeScale: 1.6, tint: 0.35, shake: true, bubble: false },
};

const FADE_SECONDS = 0.3; // crossfade between any two clips
const TINT_COLOR = new THREE.Color(0xff2a2a);
const SHAKE_SPEED = 45; // radians per second (~7 shakes per second)

// ---------- Playful happy ----------
// While happy, the next clip is picked from this list every few seconds, with
// chance proportional to its weight, never repeating the current clip.
const PLAYFUL_CLIPS = [
  { clip: "idle", weight: 4 },
  { clip: "walk", weight: 2 },
  { clip: "dance", weight: 1 },
  { clip: "eat", weight: 1 },
  { clip: "gesture-positive", weight: 1 },
];
const PLAYFUL_MIN_SECONDS = 4;
const PLAYFUL_MAX_SECONDS = 8;

// Played once when the pet goes back to happy.
const CHEER_CLIP = "gesture-positive";

// ---------- Calming (mad -> happy) ----------
const CALM_SECONDS = 2; // how long the red fades and the run slows down
// Easing speed: the exponent of an ease-out curve 1 - (1 - t)^power. 1 is
// linear; higher drops the tint and speed faster at first, then settles.
const CALM_EASE_POWER = 2;
const CALM_SWAP_AT = 0.5; // share of CALM_SECONDS at which run crossfades to idle
const CALM_SWAP_CLIP = "idle";

// ---------- Size (everything scales from PET_WINDOW_SIZE) ----------
// The sizes below were tuned for a 260 px window; UI_SCALE shrinks them to fit.
const DESIGN_WINDOW_SIZE = 260;
const UI_SCALE = PET_WINDOW_SIZE / DESIGN_WINDOW_SIZE;

const SHAKE_PIXELS = 3 * UI_SCALE; // how far the pet shakes left/right, in screen pixels

// Space kept free around the model, in screen pixels: on the sides (plus the
// shake), and below. Above it, the bubble's height is reserved.
const FIT_MARGIN_PX = 10 * UI_SCALE;
// Extra room around the model's resting bounding box, as a share of its size,
// so poses that reach out (dance, gestures) stay inside the canvas.
const FIT_PADDING = 0.06;
// Perspective makes scaling and moving slightly non-linear on screen; a few
// passes of measure -> adjust converge on the target area.
const FIT_ITERATIONS = 3;

// Bubble text scales with the window, but never below a readable size. The
// whole bubble (padding, border, tail) scales with its text via --bubble-scale.
const BUBBLE_BASE_FONT_PX = 13; // must match font-size in #speech-bubble (styles.css)
const BUBBLE_MIN_FONT_PX = 10;
const BUBBLE_SCALE = Math.max(BUBBLE_MIN_FONT_PX, BUBBLE_BASE_FONT_PX * UI_SCALE) / BUBBLE_BASE_FONT_PX;
const BUBBLE_TAIL_PX = 7 * BUBBLE_SCALE; // must match the ::before tail height in styles.css
const BUBBLE_GAP_PX = 2; // between the tail tip and the top of the head
const BUBBLE_EDGE_PX = 4; // minimum gap between the bubble and the window edge
const BUBBLE_TEXT = "sit up!";
const BUBBLE_SHORT_TEXT = "up!"; // used if BUBBLE_TEXT is too wide for the window

// ---------- DOM ----------
const root = document.getElementById("pet");
const canvas = document.getElementById("pet-canvas");
const bubble = document.getElementById("speech-bubble");
const notice = document.getElementById("pet-notice");

root.style.setProperty("--bubble-scale", String(BUBBLE_SCALE));

// ---------- Scene (renderer is created lazily in ensureRenderer) ----------
let renderer = null;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
// Slightly above and in front, looking down at the pet.
camera.position.set(0, 1.2, 4);
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld(); // project() needs this before the first render

scene.add(new THREE.AmbientLight(0xffffff, 1.2));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(2, 4, 3);
scene.add(sun);

// The shake moves this wrapper group, so it never fights the fit offset on the
// model itself or any tracks inside the animation clips.
const petGroup = new THREE.Group();
scene.add(petGroup);

const clock = new THREE.Clock();
const loader = new GLTFLoader();
const scratch = new THREE.Vector3();

// ---------- Pet state ----------
let model = null; // the loaded gltf.scene
let loadedPetId = null;
let loadToken = 0; // ignores a slow load that a newer showPet() replaced
let mixer = null;
const actions = new Map(); // clip name -> AnimationAction
let tintMaterials = []; // our own cloned materials, with their original colors
let restBox = null; // padded bounding box of the unscaled model at rest, model-local
let headNdcY = 0; // screen top of the fitted model, in NDC (-1 bottom .. 1 top)

let currentMood = "happy";
let currentAction = null;

// Happy-side phases. At most one of these is active; stopHappyExtras() ends all.
let playfulTimer = null; // setTimeout handle for the next playful clip
let cheerAction = null; // the LoopOnce action whose "finished" resumes play
let calm = null; // { elapsed, fromTint, run, swapped } while calming

// Tint and shake ease toward these targets so they don't snap on/off.
let tintAmount = 0;
let shakeAmount = 0;
let shakeTime = 0;

let running = false;
let onOpenSetup = () => {};

// ---------- Public API ----------

/** Wire up input once. openSetup is called by right-click or the gear. */
export function initPet({ openSetup }) {
  onOpenSetup = openSetup;

  canvas.addEventListener("mousedown", (e) => {
    if (e.button === 0) startDragging();
  });
  root.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    onOpenSetup();
  });
  document.getElementById("pet-settings").addEventListener("click", () => onOpenSetup());
  notice.addEventListener("click", () => onOpenSetup());

  // The window changes size when the mode switches (and the scale factor can
  // change when dragged to another display), so keep the canvas in step.
  window.addEventListener("resize", resize);
}

/** Show pet mode with this pet (loading its model if it changed). */
export function showPet(pet) {
  ensureRenderer();
  root.hidden = false;
  resize();
  if (pet.id !== loadedPetId) loadModel(pet);
  if (!running) {
    running = true;
    clock.getDelta(); // drop the time spent hidden, or the first frame jumps
    requestAnimationFrame(animate);
  }
}

export function hidePet() {
  running = false;
  root.hidden = true;
}

export function setMood(mood) {
  if (!Object.hasOwn(MOODS, mood)) return; // ignore anything that isn't a known mood
  if (mood === currentMood) return;
  const previous = currentMood;
  currentMood = mood;
  enterMood(mood, previous, FADE_SECONDS);
}
window.setMood = setMood; // handy from the devtools console

/** A small clickable note under the pet (opens setup), or null to hide it. */
export function setPetNotice(text) {
  notice.hidden = !text;
  notice.textContent = text ?? "";
}

// ---------- Loading ----------

function ensureRenderer() {
  if (renderer) return;
  renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setClearColor(0x000000, 0); // fully transparent background
  renderer.outputColorSpace = THREE.SRGBColorSpace;
}

function loadModel(pet) {
  const token = ++loadToken;
  loadedPetId = pet.id;
  loader.load(
    pet.model,
    (gltf) => {
      if (token !== loadToken) return; // a different pet was picked meanwhile
      disposeModel();
      setupModel(gltf, pet);
    },
    undefined,
    (err) => {
      console.error(`Failed to load ${pet.model}:`, err);
      if (token === loadToken) loadedPetId = null; // allow a retry next time
    },
  );
}

function setupModel(gltf, pet) {
  model = gltf.scene;

  // Measure the model at rest and unscaled, with some padding for big poses.
  // fitModel() sizes and places it on screen from this box.
  restBox = new THREE.Box3().setFromObject(model);
  const size = restBox.getSize(new THREE.Vector3());
  // Starting point for fitModel(): largest side 2 world units, centred.
  const scale = 2 / Math.max(size.x, size.y, size.z);
  restBox.expandByVector(size.multiplyScalar(FIT_PADDING));

  model.scale.setScalar(scale);
  model.position.copy(restBox.getCenter(new THREE.Vector3())).multiplyScalar(-scale);

  // Give every mesh its own material copy so the mad tint only touches this pet.
  tintMaterials = [];
  model.traverse((obj) => {
    if (!obj.isMesh) return;
    const cloneOne = (mat) => {
      const copy = mat.clone();
      copy.userData.baseColor = copy.color.clone();
      copy.color.lerp(TINT_COLOR, tintAmount); // match the current tint right away
      tintMaterials.push(copy);
      return copy;
    };
    obj.material = Array.isArray(obj.material)
      ? obj.material.map(cloneOne)
      : cloneOne(obj.material);
  });

  petGroup.add(model);
  layout(); // skipped while hidden; showPet() -> resize() lays out later

  // ---------- Animation ----------
  mixer = new THREE.AnimationMixer(model);
  mixer.addEventListener("finished", onActionFinished);
  const names = new Set([
    ...Object.values(MOODS).map((m) => m.clip),
    ...PLAYFUL_CLIPS.map((p) => p.clip),
    CHEER_CLIP,
    CALM_SWAP_CLIP,
  ]);
  for (const name of names) {
    const clip = THREE.AnimationClip.findByName(gltf.animations, name);
    if (!clip) {
      console.warn(`No '${name}' clip in ${pet.model}`);
      continue;
    }
    actions.set(name, mixer.clipAction(clip));
  }

  // Start in whatever mood is current (setMood may have been called during loading).
  enterMood(currentMood, null, 0);
}

function disposeModel() {
  if (!model) return;
  stopHappyExtras(); // its timers and actions belong to this model
  mixer?.removeEventListener("finished", onActionFinished);
  mixer?.stopAllAction();
  mixer?.uncacheRoot(model);
  petGroup.remove(model);
  model.traverse((obj) => {
    if (obj.isMesh) obj.geometry.dispose();
  });
  for (const mat of tintMaterials) {
    mat.map?.dispose();
    mat.dispose();
  }
  model = null;
  mixer = null;
  actions.clear();
  tintMaterials = [];
  restBox = null;
  currentAction = null;
}

// ---------- Mood ----------

/** Switch the animation side to mood. previous decides how happy is entered. */
function enterMood(mood, previous, fadeSeconds) {
  stopHappyExtras();
  const config = MOODS[mood];
  bubble.classList.toggle("visible", config.bubble);
  if (!mixer) return; // model not loaded yet; setupModel() calls this again

  if (mood !== "happy") {
    playClip(config.clip, { timeScale: config.timeScale, fadeSeconds });
  } else if (previous === "mad") {
    startCalming();
  } else if (previous === "warning") {
    startCheer();
  } else {
    playClip(config.clip, { fadeSeconds }); // first load: straight into play
    schedulePlayful();
  }
}

/**
 * Crossfade from the current action to clip name. once plays it a single time
 * and holds the last frame (mixer fires "finished"); otherwise it loops.
 * Returns the action, or null if the model has no such clip.
 */
function playClip(name, { timeScale = 1, once = false, fadeSeconds = FADE_SECONDS } = {}) {
  const next = actions.get(name);
  if (!next) return null;

  next.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, once ? 1 : Infinity);
  next.clampWhenFinished = once;

  if (next === currentAction && !once) {
    next.timeScale = timeScale; // already looping this clip: just adjust speed
    return next;
  }

  const previous = currentAction;
  next.reset(); // from frame 0 at full, unfaded weight
  next.timeScale = timeScale;
  if (previous && previous !== next) {
    if (fadeSeconds > 0) {
      next.fadeIn(fadeSeconds);
      previous.fadeOut(fadeSeconds);
    } else {
      previous.stop();
    }
    // Back to normal speed for when that action is used again.
    previous.timeScale = 1;
  }
  next.play();
  currentAction = next;
  return next;
}

/** End every happy-side phase: playful timer, cheer and calming. Safe to repeat. */
function stopHappyExtras() {
  clearTimeout(playfulTimer);
  playfulTimer = null;
  cheerAction = null; // onActionFinished ignores the old one from now on
  if (calm) {
    if (calm.run) calm.run.timeScale = 1;
    calm = null; // updateMoodEffects goes back to easing the tint toward the mood's
  }
}

// --- Playful cycle ---

/** Pick a clip by weight, never exclude (the clip playing now). */
function pickPlayfulClip(exclude) {
  const options = PLAYFUL_CLIPS.filter((o) => o.clip !== exclude && actions.has(o.clip));
  if (options.length === 0) return null;
  const total = options.reduce((sum, o) => sum + o.weight, 0);
  let roll = Math.random() * total;
  for (const o of options) {
    roll -= o.weight;
    if (roll < 0) return o.clip;
  }
  return options[options.length - 1].clip; // only reached through float rounding
}

function schedulePlayful() {
  clearTimeout(playfulTimer); // never more than one pending timer
  const seconds = PLAYFUL_MIN_SECONDS + Math.random() * (PLAYFUL_MAX_SECONDS - PLAYFUL_MIN_SECONDS);
  playfulTimer = setTimeout(playfulStep, seconds * 1000);
}

function playfulStep() {
  playfulTimer = null;
  if (currentMood !== "happy" || calm || cheerAction || !mixer) return;
  const name = pickPlayfulClip(currentAction?.getClip().name);
  if (name) playClip(name);
  schedulePlayful();
}

// --- Cheer ---

function startCheer() {
  cheerAction = playClip(CHEER_CLIP, { once: true });
  if (!cheerAction) playfulStep(); // no such clip: go straight to play
}

function onActionFinished(e) {
  if (e.action !== cheerAction) return; // a cancelled cheer, or another action
  cheerAction = null;
  playfulStep(); // picks something other than the cheer clip, then schedules
}

// --- Calming ---

function startCalming() {
  // Shake stops at once rather than easing out.
  shakeAmount = 0;
  shakeTime = 0;
  petGroup.position.x = 0;

  const run = actions.get(MOODS.mad.clip);
  calm = {
    elapsed: 0,
    fromTint: tintAmount,
    run: run === currentAction ? run : null, // only ease it if it is what's playing
    swapped: false,
  };
}

/** Advance calming by delta seconds. Runs inside the render loop. */
function updateCalming(delta) {
  calm.elapsed += delta;
  const t = Math.min(1, calm.elapsed / CALM_SECONDS);
  const k = 1 - Math.pow(1 - t, CALM_EASE_POWER);

  setTint(calm.fromTint * (1 - k));
  if (calm.run) calm.run.timeScale = THREE.MathUtils.lerp(MOODS.mad.timeScale, 1, k);

  if (!calm.swapped && t >= CALM_SWAP_AT) {
    calm.swapped = true;
    playClip(CALM_SWAP_CLIP);
  }

  if (t >= 1) {
    if (calm.run) calm.run.timeScale = 1;
    calm = null;
    startCheer();
  }
}

// ---------- Per-frame effects ----------

/** Recolor every material from its saved base color, so red never compounds. */
function setTint(amount) {
  tintAmount = amount;
  for (const mat of tintMaterials) {
    mat.color.copy(mat.userData.baseColor).lerp(TINT_COLOR, tintAmount);
  }
}

function updateMoodEffects(delta) {
  const config = MOODS[currentMood];

  if (calm) {
    updateCalming(delta);
  } else if (tintAmount !== config.tint) {
    // Ease the tint toward the mood's target.
    let next = THREE.MathUtils.damp(tintAmount, config.tint, 10, delta);
    if (Math.abs(next - config.tint) < 0.001) next = config.tint;
    setTint(next);
  }

  // Shake: a sine wave on the wrapper group's x, faded in and out with shakeAmount.
  shakeAmount = THREE.MathUtils.damp(shakeAmount, config.shake ? 1 : 0, 10, delta);
  if (shakeAmount < 0.001 && !config.shake) {
    shakeAmount = 0;
    shakeTime = 0;
    petGroup.position.x = 0;
  } else {
    shakeTime += delta;
    petGroup.position.x =
      Math.sin(shakeTime * SHAKE_SPEED) * SHAKE_PIXELS * worldUnitsPerPixel() * shakeAmount;
  }
}

// ---------- Layout: fit the model and the bubble into the window ----------

// World height visible at the pet's distance from the camera.
function visibleWorldHeight() {
  const distance = camera.position.distanceTo(petGroup.position);
  return 2 * distance * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
}

// How many world units one screen pixel covers at the pet's distance.
function worldUnitsPerPixel() {
  return visibleWorldHeight() / window.innerHeight;
}

/** Screen rectangle (NDC) of restBox at the model's current scale and offset. */
function projectedBounds() {
  const s = model.scale.x;
  const p = model.position; // petGroup sits at the origin apart from the shake
  const b = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (const x of [restBox.min.x, restBox.max.x]) {
    for (const y of [restBox.min.y, restBox.max.y]) {
      for (const z of [restBox.min.z, restBox.max.z]) {
        scratch.set(x * s + p.x, y * s + p.y, z * s + p.z).project(camera);
        b.x0 = Math.min(b.x0, scratch.x);
        b.x1 = Math.max(b.x1, scratch.x);
        b.y0 = Math.min(b.y0, scratch.y);
        b.y1 = Math.max(b.y1, scratch.y);
      }
    }
  }
  return b;
}

/** If the full text would touch the window edges, use the short one. */
function fitBubbleText(width) {
  bubble.textContent = BUBBLE_TEXT;
  if (bubble.offsetWidth > width - 2 * BUBBLE_EDGE_PX) bubble.textContent = BUBBLE_SHORT_TEXT;
}

/** Pixels kept free above the model: edge gap + bubble + tail + gap to head. */
function bubbleReservePx() {
  return BUBBLE_EDGE_PX + bubble.offsetHeight + BUBBLE_TAIL_PX + BUBBLE_GAP_PX;
}

/**
 * Scale and move the model so its padded box fills the area left over after
 * the bubble reserve (top), the margin (bottom) and margin + shake (sides).
 */
function fitModel() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const side = FIT_MARGIN_PX + SHAKE_PIXELS;
  const target = {
    x0: -1 + (2 * side) / w,
    x1: 1 - (2 * side) / w,
    y0: -1 + (2 * FIT_MARGIN_PX) / h,
    y1: 1 - (2 * bubbleReservePx()) / h,
  };
  const ndcToWorldY = visibleWorldHeight() / 2;
  const ndcToWorldX = ndcToWorldY * camera.aspect;

  for (let i = 0; i < FIT_ITERATIONS; i++) {
    let b = projectedBounds();
    const s = Math.min((target.x1 - target.x0) / (b.x1 - b.x0), (target.y1 - target.y0) / (b.y1 - b.y0));
    model.scale.multiplyScalar(s);
    model.position.multiplyScalar(s); // scale about the origin, which the camera looks at
    b = projectedBounds();
    model.position.x += ((target.x0 + target.x1) / 2 - (b.x0 + b.x1) / 2) * ndcToWorldX;
    model.position.y += ((target.y0 + target.y1) / 2 - (b.y0 + b.y1) / 2) * ndcToWorldY;
  }
  headNdcY = projectedBounds().y1;
}

// Put the bubble's tail tip just above the top of the pet's (padded) head.
function placeBubble() {
  const headPx = ((1 - headNdcY) / 2) * window.innerHeight;
  const top = headPx - BUBBLE_GAP_PX - BUBBLE_TAIL_PX - bubble.offsetHeight;
  bubble.style.top = `${Math.max(BUBBLE_EDGE_PX, top)}px`;
}

function layout() {
  // Sizes are only measurable while pet mode is showing.
  if (!model || root.hidden || !window.innerWidth || !window.innerHeight) return;
  fitBubbleText(window.innerWidth);
  fitModel();
  placeBubble();
}

// ---------- Render loop ----------

function resize() {
  if (!renderer || root.hidden) return;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  layout();
}

function animate() {
  if (!running) return;
  const delta = clock.getDelta();
  mixer?.update(delta);
  updateMoodEffects(delta);
  renderer.render(scene, camera);
  requestAnimationFrame(animate);
}
