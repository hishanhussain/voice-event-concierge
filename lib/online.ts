/**
 * Whether the browser has a network connection, for the kiosk's offline
 * banner. Read with useSyncExternalStore(subscribeOnline, getOnline,
 * getServerOnline). navigator.onLine can say "online" on a network with no
 * internet, so a failed request still shows its own error; this banner covers
 * the plain case of a dropped connection, before the visitor tries.
 */

export function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export function getOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/** The server renders as online; the client corrects it on hydration. */
export function getServerOnline(): boolean {
  return true;
}
