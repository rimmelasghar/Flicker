// Thumbnail strip: one tile per picked file, with an upload ring while it
// sends, then a tick when saved or a red mark when it failed.

const THUMB_PX = 128;
const DECODE_TIMEOUT_MS = 8000;

const LABEL = {
  waiting: "ready to send",
  queued: "waiting to upload",
  sending: "sending",
  saved: "saved on the laptop",
  failed: "not sent",
};

const ICONS = `
  <svg class="tile-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg>
  <span class="tile-ring" aria-hidden="true"></span>
  <svg class="tile-mark tile-tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12.5l4 4 8-9"/></svg>
  <svg class="tile-mark tile-fail" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v7.5M12 17.5v.2"/></svg>`;

function once(el, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), DECODE_TIMEOUT_MS);
    const settle = (done) => () => {
      clearTimeout(timer);
      done();
    };
    el.addEventListener(event, settle(resolve), { once: true });
    el.addEventListener("error", settle(() => reject(new Error("cannot decode"))), { once: true });
  });
}

function drawCover(canvas, source, width, height) {
  const side = Math.min(width, height);
  if (!side) return;
  canvas
    .getContext("2d")
    .drawImage(source, (width - side) / 2, (height - side) / 2, side, side, 0, 0, THUMB_PX, THUMB_PX);
}

async function drawThumb(canvas, file, video) {
  const url = URL.createObjectURL(file);
  const source = video ? document.createElement("video") : new Image();
  try {
    if (video) {
      source.muted = true;
      source.playsInline = true;
      source.preload = "auto";
      const ready = once(source, "loadeddata");
      // The time fragment makes iPhone Safari load a frame without playing.
      source.src = `${url}#t=0.1`;
      source.load();
      await ready;
      drawCover(canvas, source, source.videoWidth, source.videoHeight);
    } else {
      const ready = once(source, "load");
      source.src = url;
      await ready;
      drawCover(canvas, source, source.naturalWidth, source.naturalHeight);
    }
  } catch {
    // This browser cannot decode the format: the tile stays plain.
  } finally {
    source.removeAttribute("src");
    if (video) source.load();
    URL.revokeObjectURL(url);
  }
}

// One full-size decode at a time: many at once can crash a phone browser.
let drawing = Promise.resolve();

// Returns the tile for a picked file; onTap runs when it is tapped.
export function createTile(file, video, onTap) {
  const tile = document.createElement("button");
  tile.type = "button";
  tile.innerHTML = ICONS;
  tile.classList.toggle("video", video);
  const canvas = document.createElement("canvas");
  canvas.width = THUMB_PX;
  canvas.height = THUMB_PX;
  tile.prepend(canvas);
  tile.addEventListener("click", onTap);
  drawing = drawing.then(() => drawThumb(canvas, file, video));
  return tile;
}

export function updateTile(tile, { name, status, fraction, error }) {
  const video = tile.classList.contains("video");
  tile.className = `tile ${status}${video ? " video" : ""}`;
  tile.style.setProperty("--done", `${Math.round(fraction * 100)}%`);
  let label = `${name}: ${LABEL[status]}`;
  if (status === "failed") label += `. ${error.message} Tap to ${error.permanent ? "remove" : "retry"}.`;
  tile.setAttribute("aria-label", label);
  // Only failed files do something when tapped.
  tile.setAttribute("aria-disabled", String(status !== "failed"));
}
