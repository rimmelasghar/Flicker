// Full-screen preview of one picked file, in a <dialog>.

const NOTE = {
  waiting: "Not sent yet",
  queued: "Waiting to upload",
  sending: "Sending…",
  saved: "Saved on the laptop",
};

// Callbacks: onStep(-1 | 1), onRemove(), onRetry(), onClose().
export function createViewer(dialog, { onStep, onRemove, onRetry, onClose }) {
  const find = (name) => dialog.querySelector(`[data-viewer="${name}"]`);
  const img = find("img");
  const video = find("video");
  const missing = find("missing");
  let file = null;
  let url = null;

  const unload = () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    img.removeAttribute("src");
    if (url) URL.revokeObjectURL(url);
    file = null;
    url = null;
  };

  const load = (item) => {
    unload();
    file = item.file;
    url = URL.createObjectURL(file);
    img.hidden = item.video;
    video.hidden = !item.video;
    missing.hidden = true;
    (item.video ? video : img).src = url;
  };

  const failed = (el) => () => {
    // Clearing the source also fires "error"; only a real file counts.
    if (!el.hasAttribute("src")) return;
    el.hidden = true;
    missing.hidden = false;
  };
  img.addEventListener("error", failed(img));
  video.addEventListener("error", failed(video));

  find("close").addEventListener("click", () => dialog.close());
  find("prev").addEventListener("click", () => onStep(-1));
  find("next").addEventListener("click", () => onStep(1));
  find("remove").addEventListener("click", onRemove);
  find("retry").addEventListener("click", onRetry);
  dialog.addEventListener("close", () => {
    unload();
    onClose();
  });

  return {
    // Show an item, or refresh its status when it is already on screen.
    show(item, index, count) {
      if (item.file !== file) load(item);
      const isFailed = item.status === "failed";
      find("count").textContent = `${index + 1} of ${count}`;
      find("note").textContent = isFailed ? `Not sent. ${item.error.message}` : NOTE[item.status];
      find("note").className = `viewer-note ${isFailed ? "err" : ""}`;
      find("prev").disabled = index === 0;
      find("next").disabled = index === count - 1;
      // A file on its way or already on the laptop cannot be taken back.
      find("remove").hidden = item.status === "sending" || item.status === "saved";
      find("retry").hidden = !isFailed || item.error.permanent;
      if (!dialog.open) dialog.showModal();
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
