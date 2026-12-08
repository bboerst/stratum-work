// What the redesign's connection dot shows (#438), from the stream status.
export type ConnectionState = "live" | "paused" | "reconnecting" | "connecting";

/**
 * Live while connected, grey while paused, reconnecting once a connection was lost (or never came within the grace
 * period after the page loaded); "connecting" before that, so a page load doesn't flash the reconnecting colour.
 */
export function connectionState(isConnected: boolean, paused: boolean, everConnected: boolean, graceOver: boolean): ConnectionState {
  if (!isConnected) return everConnected || graceOver ? "reconnecting" : "connecting";
  return paused ? "paused" : "live";
}
