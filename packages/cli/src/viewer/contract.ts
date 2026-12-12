/**
 * Shared contract between the viewer bridge (loopback HTTP and WebSocket
 * server), the passive viewer page and the launcher (pickforge/pickforge#207).
 * The page mirrors these values in `page/viewer.js`; keep both in sync.
 */
import path from "node:path";

/** The bridge binds and is reached only on this address, never `localhost`. */
export const VIEWER_HOST = "127.0.0.1";

export type ViewerWindowMode = "thumbnail" | "expanded" | "hidden";

/** Bundled page assets (`page/`): `index.html` is served for `viewerPagePath`. */
export const VIEWER_ASSET_PREFIX = "/viewer-assets/";

/** Pinned noVNC files, served from `core/` and `vendor/` only. */
export const NOVNC_ASSET_PREFIX = "/novnc/";

/** WebSocket upgrade path. The page passes the token as `?token=`. */
export const VIEWER_WEBSOCKET_PATH = "/websockify";

/**
 * The page for one launch. The launch id is part of the path because Chromium
 * derives the Wayland app id from the URL host and path (not the port, the
 * fragment or `--class`), so a unique path is what makes the window identity
 * unique per launch.
 */
export function viewerPagePath(launchId: string): string {
  return `/viewer/${launchId}`;
}

/**
 * `POST` with `Authorization: Bearer <token>` and a JSON body
 * `{"mode":"thumbnail"|"expanded"}`. Responds `200` with
 * `{"applied": boolean, "size": {"width": number, "height": number}}`:
 * `applied` is true when a compositor adapter resized the window, otherwise
 * the page falls back to `window.resizeTo(size.width, size.height)`.
 */
export function viewerWindowApiPath(launchId: string): string {
  return `/api/launches/${launchId}/window`;
}

/**
 * `GET` with `Authorization: Bearer <token>`: `204` when the token is the
 * bridge's current token, `401` otherwise. The page calls it after an
 * abnormal WebSocket close, because a rejected upgrade looks the same to the
 * page as an outage.
 */
export const VIEWER_STATUS_API_PATH = "/api/status";

/**
 * `GET` with `Authorization: Bearer <token>`: `200` with
 * `{"title": string | null}`, the session's current title, `401` otherwise.
 * The page polls it to follow title changes.
 */
export const VIEWER_SESSION_API_PATH = "/api/session";

/** WebSocket close codes the bridge sends after a successful upgrade. */
export const VIEWER_CLOSE_CODES = {
  /** No usable read-only VNC server right now. The page retries with backoff. */
  vncUnavailable: 4001,
  /** VNC is writable (human control or `--vnc-control`). Passive view pauses and retries slowly. */
  vncWritable: 4002,
  /** The session is gone or not running. The page stops retrying. */
  sessionEnded: 4003,
  /** The bridge is stopping (idle or teardown). The page stops retrying. */
  shuttingDown: 4004,
} as const;

/** Longest viewer label in characters. The native viewer cuts longer ones. */
export const VIEWER_LABEL_MAX_CHARS = 256;
const PROJECT_NAME_MAX_CHARS = 128;
/** Control, format, bidi and line or paragraph separator characters. */
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * The viewer's title and thumbnail text: the session id, then the project
 * folder name. Sessions have no name of their own (pickforge/pickforge#367).
 */
export function viewerLabel(sessionId: string, projectDir: string): string {
  const name = [...path.basename(projectDir).replace(HIDDEN_CHARACTERS, "").trim()];
  if (name.length === 0) return sessionId;
  const shown = name.length > PROJECT_NAME_MAX_CHARS
    ? `${name.slice(0, PROJECT_NAME_MAX_CHARS - 1).join("")}\u2026`
    : name.join("");
  return `${sessionId} \u00b7 ${shown}`;
}

/**
 * The launch URL. The token, the label and the session title travel in the
 * fragment, so they are never sent in a page request.
 */
export function buildViewerUrl(
  port: number,
  launchId: string,
  token: string,
  label?: string,
  title?: string,
): string {
  let fragment = label === undefined ? "" : `&label=${encodeURIComponent(label)}`;
  if (title !== undefined && title !== "") fragment += `&title=${encodeURIComponent(title)}`;
  return `http://${VIEWER_HOST}:${port}${viewerPagePath(launchId)}#token=${token}${fragment}`;
}
