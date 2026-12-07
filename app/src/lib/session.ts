// Work in progress, kept until the app is closed. iOS may reload the
// app's page while it is in the background (and the dev server reloads
// it after the phone sleeps), which would otherwise lose an unsaved
// painting. sessionStorage survives a reload but not closing the app.

const PREFIX = 'paint-ai-session-';

const pending = new Map<string, unknown>();
let timer: ReturnType<typeof setTimeout> | undefined;

function write(key: string, value: unknown) {
  try {
    sessionStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    // Full or unavailable: drop the old copy rather than bring back
    // outdated work after a reload.
    try {
      sessionStorage.removeItem(PREFIX + key);
    } catch {
      // Storage unavailable: the work just can't be brought back.
    }
  }
}

function flush() {
  clearTimeout(timer);
  timer = undefined;

  for (const [key, value] of pending) {
    write(key, value);
  }

  pending.clear();
}

// At once when the app goes to the background.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    flush();
  }
});
window.addEventListener('pagehide', flush);

/**
 * Keep `value` under `key` for this app session. Written a moment
 * later, so brushing doesn't save on every finger movement.
 */
export function saveSession(key: string, value: unknown) {
  pending.set(key, value);
  timer ??= setTimeout(flush, 400);
}

/** The value kept under `key`, if the page was reloaded. */
export function loadSession<T>(key: string): T | undefined {
  try {
    const saved = sessionStorage.getItem(PREFIX + key);
    return saved === null ? undefined : (JSON.parse(saved) as T);
  } catch {
    return undefined;
  }
}
