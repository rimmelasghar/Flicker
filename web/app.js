// Flick phone app: UI state, pairing, picking and upload.

import { attachSwipe, startWristFlick } from "./gesture.js";
import { angleDiff, normalize, startCompass } from "./heading.js";
import { createTile, updateTile } from "./strip.js";
import { createViewer } from "./viewer.js";

const TOKEN_KEY = "flick.token";
const TOKEN_HEADER = "X-Flick-Token";

const state = {
  token: null,
  // "checking" | "paired" | "unpaired" | "offline"
  pairing: "checking",
  host: "",
  // Every picked file, in order: { file, name, video, status, fraction, error, tile }.
  // status: "waiting" (needs a flick) | "queued" | "sending" | "saved" | "failed"
  items: [],
  // { item, url } for the photo on the card (the first waiting item), or null.
  photo: null,
  // The item open in the full-screen preview, or null.
  viewing: null,
  // The card is animating off screen.
  flying: false,
  // { total, done, saved, failed, error } while uploads run, or null.
  run: null,
  // Upload progress may not replace the status text before this time.
  statusHeldUntil: 0,
  // The picker is open, or the phone is still handing over picked files.
  preparing: false,
  // "off" | "on" | "denied" | "unsupported"
  compass: "off",
  // Latest heading in degrees, or null before the first reading.
  heading: null,
  // { heading, savedAt } saved when the user pointed at the laptop.
  calibration: null,
  calibrating: false,
  // Recent { t, heading } readings, to check direction from just before a
  // wrist flick (the flick itself swings the compass).
  headingLog: [],
  // Motion sensor: "off" | "on" | "denied" | "unsupported"
  motion: "off",
  // User setting: send by flicking the phone itself.
  wristEnabled: true,
  // User setting: one flick sends the whole stack, not just the top card.
  sendAll: true,
};

const WRIST_KEY = "flick.wrist";
const SEND_ALL_KEY = "flick.sendAll";
const HEADING_LOG_MS = 1500;
// Direction is judged from the heading this long before the jolt.
// The flick is reported ~350 ms after its peak, so look back past both.
const WRIST_LOOKBACK_MS = 900;

const CALIBRATION_KEY = "flick.calibration";
// ± degrees from the calibrated laptop heading that still count as
// pointing at it (design doc default).
const ANGLE_TOLERANCE = 35;

// How long to wait for a first reading before giving up on the compass.
const COMPASS_TIMEOUT_MS = 2000;
// Compass states in which Flick falls back to swipe-only sending.
const SWIPE_ONLY = new Set(["unsupported", "denied", "nodata"]);

// Why a flick may not send right now, or null when it may.
function directionProblem(heading = state.heading) {
  if (SWIPE_ONLY.has(state.compass)) return null;
  if (state.compass !== "on") return "Enable the compass first.";
  if (heading === null) return "Waiting for the compass…";
  if (!state.calibration) return "Calibrate first: point at the laptop and tap Calibrate.";
  const off = angleDiff(heading, state.calibration.heading);
  if (off > ANGLE_TOLERANCE) return `Point at the laptop (${Math.round(off)}° off).`;
  return null;
}

const $ = (id) => document.getElementById(id);

function storeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeSet(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private mode or storage blocked: the token lives for this page only.
  }
}

// The QR code opens https://<laptop>:8443/#t=<token>. The fragment never
// reaches the server; keep the token and remove it from the address bar.
function takeTokenFromLink() {
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get("t");
  if (token) {
    storeSet(TOKEN_KEY, token);
    history.replaceState(null, "", location.pathname + location.search);
  }
  return token;
}

export async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  headers.set(TOKEN_HEADER, state.token ?? "");
  return fetch(path, { ...options, headers, cache: "no-store" });
}

async function checkPairing() {
  if (!state.token) {
    state.pairing = "unpaired";
    return;
  }
  try {
    const res = await api("/api/ping");
    if (res.status === 401) {
      unpair();
    } else if (res.ok) {
      state.host = (await res.json()).host;
      state.pairing = "paired";
    } else {
      state.pairing = "offline";
    }
  } catch {
    state.pairing = "offline";
  }
}

const PILL = {
  checking: ["Connecting…", ""],
  paired: ["Paired", "ok"],
  unpaired: ["Not paired", "err"],
  offline: ["Laptop unreachable", "err"],
};

function render() {
  const [label, tone] = PILL[state.pairing];
  const pill = $("pair-status");
  pill.textContent = label;
  pill.className = `pill ${tone}`;

  const unpaired = state.pairing === "unpaired";
  const calibrating = !unpaired && state.calibrating;
  const main = !unpaired && !calibrating;
  $("direction").hidden = unpaired;
  renderDirection();
  renderWrist();
  renderSendAll();
  renderStrip(main);
  $("unpaired").hidden = !unpaired;
  $("calibrate").hidden = !calibrating;
  const busy = state.preparing || state.run !== null;
  $("empty").hidden = !main || state.photo !== null || busy;
  $("busy").hidden = !main || state.photo !== null || !busy;
  renderBusy();
  $("card").hidden = !main || state.photo === null;
  $("pick").hidden = !main;
}

function renderBusy() {
  $("busy-title").textContent = state.preparing ? "Getting your files ready" : "Sending to your laptop";
  $("busy-text").textContent = state.preparing
    ? "Your phone is preparing the files. Videos and cloud photos can take a while."
    : "Keep this page open until everything is sent.";
  $("pick").classList.toggle("preparing", state.preparing);
  $("pick-label").textContent = state.preparing ? "Getting files ready…" : "Choose photos & videos";
}

const COMPASS_TEXT = {
  off: "Compass off",
  denied: "Compass not allowed: swipe-only, no direction check",
  unsupported: "No compass on this browser: swipe-only, no direction check",
  nodata: "No compass data: swipe-only, no direction check",
};

function renderDirection() {
  const on = state.compass === "on";
  const reading = state.heading === null ? null : Math.round(state.heading);
  let text = COMPASS_TEXT[state.compass];
  if (on && reading === null) text = "Waiting for compass…";
  else if (on && !state.calibration) text = "Not calibrated: tap Calibrate";
  else if (on) text = pointingText();
  const inRange = on && directionProblem() === null;
  $("dir-text").textContent = text;
  $("dir-dot").className = `dot ${inRange ? "ok" : ""}`;
  $("card").classList.toggle("in-range", inRange);
  $("direction").classList.toggle("in-range", inRange);
  // Needle points to where the laptop is, relative to where the phone points.
  const gauge = on && reading !== null && state.calibration !== null;
  $("dir-gauge").hidden = !gauge;
  if (gauge) {
    // Signed (-180..180) so the needle does not spin round when it jitters
    // across straight ahead.
    const clockwise = normalize(state.calibration.heading - state.heading);
    const turn = clockwise > 180 ? clockwise - 360 : clockwise;
    $("dir-gauge").style.setProperty("--turn", `${turn}deg`);
  }
  $("compass-btn").hidden = on || state.compass === "unsupported" || state.compass === "nodata";
  $("calibrate-btn").hidden = !on || state.calibrating;
  $("calibrate-btn").textContent = state.calibration ? "Re-calibrate" : "Calibrate";
  $("cal-heading").textContent = reading === null ? "–" : `${reading}°`;
  $("cal-save").disabled = reading === null;
}

function pointingText() {
  const off = angleDiff(state.heading, state.calibration.heading);
  if (off <= ANGLE_TOLERANCE) return "Pointing at the laptop";
  // Positive: the laptop is clockwise from where the phone points.
  const turn = normalize(state.calibration.heading - state.heading) <= 180 ? "right" : "left";
  return `Turn ${turn} ${Math.round(off)}° to the laptop`;
}

function headingBefore(ms) {
  const cutoff = performance.now() - ms;
  const older = state.headingLog.filter((r) => r.t <= cutoff);
  return (older.at(-1) ?? state.headingLog[0])?.heading ?? state.heading;
}

function onHeading(degrees) {
  state.heading = degrees;
  const now = performance.now();
  state.headingLog.push({ t: now, heading: degrees });
  state.headingLog = state.headingLog.filter((r) => now - r.t <= HEADING_LOG_MS);
  if (state.compass === "nodata") {
    // Readings arrived late after all: turn the direction check back on.
    state.compass = "on";
    render();
    return;
  }
  renderDirection();
}

// auto: tried on page load without a tap. iPhone refuses that, which is
// not a real "denied", so the button stays available.
async function enableCompass({ auto = false } = {}) {
  const result = await startCompass(onHeading);
  if (auto && result === "denied") return;
  state.compass = result === "ok" ? "on" : result;
  // First time with a working compass: go straight to calibration.
  if (state.compass === "on" && !state.calibration && !auto) state.calibrating = true;
  render();
  if (state.compass === "on") {
    // Some browsers accept the listener but never deliver a heading
    // (laptops, no magnetometer): fall back to swipe-only.
    setTimeout(() => {
      if (state.compass === "on" && state.heading === null) {
        state.compass = "nodata";
        state.calibrating = false;
        render();
      }
    }, COMPASS_TIMEOUT_MS);
  }
}

async function enableMotion({ auto = false } = {}) {
  const result = await startWristFlick(onWristFlick);
  if (auto && result === "denied") return;
  state.motion = result === "ok" ? "on" : result;
  render();
}

function renderWrist() {
  const btn = $("wrist-btn");
  btn.hidden = state.pairing === "unpaired" || state.motion !== "on" || state.calibrating;
  btn.setAttribute("aria-checked", String(state.wristEnabled));
}

function toggleWrist() {
  state.wristEnabled = !state.wristEnabled;
  storeSet(WRIST_KEY, state.wristEnabled ? "on" : "off");
  renderWrist();
}

// The "send all" switch only matters, so only shows, with 2+ files picked.
function renderSendAll() {
  const btn = $("sendall-btn");
  const count = waiting().length;
  const stacked = state.photo !== null && count > 1;
  btn.hidden = state.pairing === "unpaired" || state.calibrating || !stacked;
  btn.setAttribute("aria-checked", String(state.sendAll));
  $("sendall-label").textContent = `Send all ${count} with one flick`;
}

function toggleSendAll() {
  state.sendAll = !state.sendAll;
  storeSet(SEND_ALL_KEY, state.sendAll ? "on" : "off");
  renderSendAll();
}

// The whole phone was flicked. Only sends with a working compass that
// pointed at the laptop just before, so putting the phone down cannot send.
function onWristFlick() {
  if (!state.wristEnabled || !state.photo || state.flying || state.calibrating) return;
  if (state.viewing) return;
  if (state.pairing === "unpaired" || document.hidden) return;
  const problem =
    state.compass === "on"
      ? directionProblem(headingBefore(WRIST_LOOKBACK_MS))
      : "Flicking the phone needs the compass. Swipe the photo up instead.";
  if (problem) {
    setStatus(problem, "err");
    return;
  }
  onFlick(0);
}

function loadCalibration() {
  try {
    const saved = JSON.parse(storeGet(CALIBRATION_KEY));
    return Number.isFinite(saved?.heading) ? saved : null;
  } catch {
    return null;
  }
}

function setCalibrating(on) {
  state.calibrating = on;
  render();
}

function saveCalibration() {
  if (state.heading === null) return;
  state.calibration = { heading: state.heading, savedAt: new Date().toISOString() };
  storeSet(CALIBRATION_KEY, JSON.stringify(state.calibration));
  setStatus("Laptop direction saved.", "ok");
  setCalibrating(false);
}

const withStatus = (status) => state.items.filter((item) => item.status === status);
const waiting = () => withStatus("waiting");

const isVideo = (file) => file.type.startsWith("video/");

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return "Video";
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// Show a photo or video on the card (a muted, looping preview for videos).
function setPhoto(item) {
  if (state.photo) URL.revokeObjectURL(state.photo.url);
  state.photo = item ? { item, url: URL.createObjectURL(item.file) } : null;
  const img = $("card-img");
  const video = $("card-video");
  const showVideo = item !== null && item.video;
  img.hidden = showVideo;
  video.hidden = !showVideo;
  $("video-badge").hidden = !showVideo;
  if (showVideo) {
    img.removeAttribute("src");
    $("video-duration").textContent = "Video";
    video.src = state.photo.url;
    video.onloadedmetadata = () => {
      $("video-duration").textContent = formatDuration(video.duration);
    };
    video.play().catch(() => {});
  } else {
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (state.photo) img.src = state.photo.url;
    else img.removeAttribute("src");
  }
  renderStack();
  render();
}

// Photos waiting under the top card.
function renderStack() {
  const under = waiting().length - 1;
  $("card").classList.toggle("stacked", under > 0);
  $("stack-count").hidden = under <= 0;
  $("stack-count").textContent = `+${under}`;
  renderSendAll();
}

// Put the first waiting file on the card (or none).
function syncCard() {
  if (state.flying) return;
  const next = waiting()[0] ?? null;
  if (next !== (state.photo?.item ?? null)) {
    setPhoto(next);
  } else {
    renderStack();
    render();
  }
}

function addItem(file) {
  const video = isVideo(file);
  const item = { file, name: file.name, video, status: "waiting", fraction: 0, error: null };
  item.tile = createTile(file, video, () => viewItem(item));
  updateTile(item.tile, item);
  state.items.push(item);
  $("strip").append(item.tile);
}

function removeItems(status) {
  for (const item of withStatus(status)) item.tile.remove();
  state.items = state.items.filter((item) => item.status !== status);
}

function setItem(item, changes) {
  Object.assign(item, changes);
  updateTile(item.tile, item);
  if (item === state.viewing) viewItem(item);
}

function renderStrip(main) {
  const show = main && state.items.length > 0;
  $("strip").hidden = !show;
  document.body.classList.toggle("has-strip", show);
  const selected = waiting().length;
  $("selection").hidden = !show || selected < 2;
  $("selected-count").textContent = `${selected} selected`;
  const failed = withStatus("failed");
  $("error-actions").hidden = !main || state.run !== null || failed.length === 0;
  $("retry-btn").hidden = failed.every((item) => item.error.permanent);
}

// The browser fires "change" only once the phone has prepared every picked
// file (cloud download, video export). It reports nothing in between, so show
// the wait from the moment the picker opens until "change" or "cancel".
function setPreparing(on) {
  state.preparing = on;
  render();
}

function onPick(event) {
  setPreparing(false);
  const files = [...event.target.files];
  // Reset so picking the same photo again still fires "change".
  event.target.value = "";
  if (!files.length) return;
  // A new pick starts fresh: files already on the laptop leave the strip.
  removeItems("saved");
  files.forEach(addItem);
  syncCard();
  if (state.run) return;
  const wrist = state.wristEnabled && state.motion === "on" && state.compass === "on";
  setStatus(
    wrist ? "Point at the laptop, then swipe up or flick the phone." : "Point at the laptop and swipe up.",
  );
}

function moveCard(dx, dy) {
  if (state.flying) return;
  const card = $("card");
  card.style.transition = "none";
  // Follow the finger upwards; resist downward and sideways drags.
  const y = dy < 0 ? dy : dy * 0.25;
  card.style.transform = `translate(${dx * 0.3}px, ${y}px) rotate(${dx * 0.03}deg)`;
}

function resetCard() {
  if (state.flying) return;
  const card = $("card");
  card.style.transition = "transform 200ms ease-out";
  card.style.transform = "";
}

const FLY_MS = 220;

// Animate the card up and off the screen; resolves when it is gone.
function flyAway(dx) {
  const card = $("card");
  const distance = window.innerHeight + card.offsetHeight;
  card.style.transition = `transform ${FLY_MS}ms cubic-bezier(.3,.6,.4,1), opacity ${FLY_MS}ms`;
  card.style.transform = `translate(${dx * 0.5}px, ${-distance}px) rotate(${dx * 0.05}deg)`;
  card.style.opacity = "0";
  return new Promise((resolve) => setTimeout(resolve, FLY_MS));
}

function clearCard() {
  const card = $("card");
  card.style.transition = "none";
  card.style.transform = "";
  card.style.opacity = "";
}

const UPLOAD_ERRORS = {
  401: "Not paired any more. Scan the QR code again.",
  413: "File is too large.",
  415: "Not a supported photo or video.",
  429: "Too many photos at once. Wait a moment.",
  507: "Laptop disk is full.",
};

const STATUS_HOLD_MS = 2500;

function setStatus(text, tone = "") {
  const el = $("status");
  el.textContent = text;
  el.className = `status ${tone}`;
  // Leave errors readable while uploads keep reporting progress.
  state.statusHeldUntil = tone === "err" ? performance.now() + STATUS_HOLD_MS : 0;
}

// An explicit tap: send failed files again without another flick.
function retryFailed() {
  enqueue(withStatus("failed").filter((item) => !item.error.permanent));
}

function removeFailed() {
  removeItems("failed");
  setStatus("Removed.");
  render();
}

function removeItem(item) {
  // The file being uploaded, or already saved, cannot be taken back.
  if (item.status === "sending" || item.status === "saved") return;
  if (item.status === "queued") state.run.total -= 1;
  // Its error message no longer applies.
  if (item.status === "failed" && !state.run) setStatus("");
  item.tile.remove();
  state.items = state.items.filter((other) => other !== item);
  syncCard();
}

function removeSelected() {
  removeItems("waiting");
  setStatus("");
  syncCard();
}

const viewer = createViewer($("viewer"), {
  onStep: stepViewer,
  onRemove: removeViewed,
  onRetry: () => enqueue([state.viewing]),
  onClose: () => {
    state.viewing = null;
  },
});

function viewItem(item) {
  state.viewing = item;
  viewer.show(item, state.items.indexOf(item), state.items.length);
}

function stepViewer(by) {
  const next = state.items[state.items.indexOf(state.viewing) + by];
  if (next) viewItem(next);
}

// Remove the previewed file and move on to its neighbour.
function removeViewed() {
  const index = state.items.indexOf(state.viewing);
  removeItem(state.viewing);
  const next = state.items[Math.min(index, state.items.length - 1)];
  if (next) viewItem(next);
  else viewer.close();
}

// Give up when an upload makes no progress for this long. There is no
// overall time limit: a 2 GB video on slow Wi-Fi may take many minutes.
const STALL_MS = 60_000;

function offlineError(name) {
  const error = new Error("Laptop unreachable. Same Wi-Fi?");
  error.name = name;
  error.offline = true;
  return error;
}

// XMLHttpRequest rather than fetch: only XHR reports upload progress.
// onProgress(fraction) is called as bytes leave the phone.
function upload(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let stall;
    const watch = () => {
      clearTimeout(stall);
      stall = setTimeout(() => {
        xhr.abort();
        reject(offlineError("TimeoutError"));
      }, STALL_MS);
    };
    xhr.open("POST", "/api/upload");
    xhr.setRequestHeader(TOKEN_HEADER, state.token ?? "");
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => {
      watch();
      if (event.lengthComputable) onProgress?.(event.loaded / event.total);
    };
    // All bytes sent: the laptop is now saving, which can take a while for
    // a big video, so stop the stall timer.
    xhr.upload.onload = () => clearTimeout(stall);
    xhr.onload = () => {
      clearTimeout(stall);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response ?? {});
        return;
      }
      const error = new Error(UPLOAD_ERRORS[xhr.status] ?? `Upload failed (${xhr.status}).`);
      error.status = xhr.status;
      // Too large or wrong type: sending it again can never help.
      error.permanent = xhr.status === 413 || xhr.status === 415;
      reject(error);
    };
    xhr.onerror = () => {
      clearTimeout(stall);
      reject(offlineError("NetworkError"));
    };
    const body = new FormData();
    body.append("file", file, file.name);
    watch();
    xhr.send(body);
  });
}

function showProgress(fraction) {
  if (performance.now() < state.statusHeldUntil) return;
  const { done, total } = state.run;
  const label = total > 1 ? `Sending ${done + 1} of ${total}` : "Sending";
  setStatus(`${label}… ${Math.round(fraction * 100)}%`);
}

// A real flick while not pointing at the laptop: spring back and say why.
function onBlocked() {
  resetCard();
  setStatus(directionProblem() ?? "Try again.", "err");
  navigator.vibrate?.([20, 60, 20]);
}

// Sends the top card, or with "send all" every waiting file. Uploads carry
// on in the background, so the next file can be flicked meanwhile.
async function onFlick(dx) {
  if (state.flying || !state.photo) return;
  state.flying = true;
  enqueue(state.sendAll ? waiting() : [state.photo.item]);
  await flyAway(dx);
  state.flying = false;
  clearCard();
  syncCard();
}

function enqueue(items) {
  if (!items.length) return;
  for (const item of items) setItem(item, { status: "queued", fraction: 0, error: null });
  if (state.run) state.run.total += items.length;
  else runUploads();
}

// Uploads queued files one after another until none are left.
async function runUploads() {
  const run = { total: withStatus("queued").length, done: 0, saved: [], failed: 0, error: null };
  state.run = run;
  state.statusHeldUntil = 0;
  render();
  let item;
  while ((item = withStatus("queued")[0])) {
    await sendItem(item, run);
    run.done += 1;
  }
  state.run = null;
  syncCard();
  reportRun(run);
}

async function sendItem(item, run) {
  setItem(item, { status: "sending" });
  item.tile.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
  showProgress(0);
  try {
    const { saved } = await upload(item.file, (fraction) => {
      setItem(item, { fraction });
      showProgress(fraction);
    });
    setItem(item, { status: "saved" });
    run.saved.push(saved);
  } catch (error) {
    run.error = error;
    // Unpaired or offline: the rest would fail the same way.
    const stop = error.status === 401 || error.offline;
    const hit = stop ? [item, ...withStatus("queued")] : [item];
    run.failed += hit.length;
    // After pairing again, unsent files need a new flick.
    const status = error.status === 401 ? "waiting" : "failed";
    for (const other of hit) setItem(other, { status, fraction: 0, error });
    if (error.status === 401) unpair();
  }
}

function unpair() {
  state.token = null;
  storeSet(TOKEN_KEY, null);
  state.pairing = "unpaired";
}

function reportRun({ saved, failed, error }) {
  if (failed) {
    const partly = saved.length ? `${saved.length} sent, ${failed} not sent. ` : "";
    setStatus(`${partly}${error.message}`, "err");
    return;
  }
  const left = waiting().length;
  const what = saved.length > 1 ? `Sent all ${saved.length}` : `Sent: ${saved[0]}`;
  setStatus(`${what}${left ? ` (${left} to go)` : ""}`, "ok");
  navigator.vibrate?.(30);
}

async function init() {
  $("file-input").addEventListener("click", () => setPreparing(true));
  $("file-input").addEventListener("cancel", () => setPreparing(false));
  $("file-input").addEventListener("change", onPick);
  $("clear-btn").addEventListener("click", removeSelected);
  $("card-remove").addEventListener("click", () => {
    if (!state.flying && state.photo) removeItem(state.photo.item);
  });
  // A press on the button must not start a swipe of the card.
  $("card-remove").addEventListener("pointerdown", (event) => event.stopPropagation());
  $("retry-btn").addEventListener("click", retryFailed);
  $("skip-btn").addEventListener("click", removeFailed);
  // One tap asks for both sensors: on iPhone each requestPermission call
  // must start inside the tap, before any await.
  $("compass-btn").addEventListener("click", () => {
    enableMotion();
    enableCompass();
  });
  $("wrist-btn").addEventListener("click", toggleWrist);
  state.wristEnabled = storeGet(WRIST_KEY) !== "off";
  $("sendall-btn").addEventListener("click", toggleSendAll);
  state.sendAll = storeGet(SEND_ALL_KEY) !== "off";
  enableMotion({ auto: true });
  $("calibrate-btn").addEventListener("click", () => setCalibrating(true));
  $("cal-save").addEventListener("click", saveCalibration);
  $("cal-cancel").addEventListener("click", () => setCalibrating(false));
  state.calibration = loadCalibration();
  // Android grants orientation without a tap, so try straight away.
  enableCompass({ auto: true });
  attachSwipe($("card"), {
    onDrag: moveCard,
    onFlick,
    onCancel: resetCard,
    allow: () => directionProblem() === null,
    onBlocked,
  });
  state.token = takeTokenFromLink() ?? storeGet(TOKEN_KEY);
  render();
  await checkPairing();
  render();
}

init();
