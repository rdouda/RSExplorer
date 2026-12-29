// The bridge to the native window (src/shell.rs). In a plain browser these do nothing.

export const inApp = !!window.ipc;

export function native(cmd, extra) {
  if (inApp) window.ipc.postMessage(JSON.stringify({ cmd, ...extra }));
}

/** Ask the window where dropped files live; the answer arrives as a `dropped` message. */
export function askDropPaths(target, files) {
  const wv = window.chrome?.webview;
  if (!inApp || !wv?.postMessageWithAdditionalObjects) return false;
  try { wv.postMessageWithAdditionalObjects(`drop:${target}`, files); return true; } catch (_) { return false; }
}
