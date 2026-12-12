/** Native viewer stdio and private host socket protocol. */
export const VIEWER_MESSAGE_MAX_BYTES = 64 * 1024;
export type NativeViewerMode = "thumbnail" | "expanded";
export type NativeViewerCommand =
  | { cmd: "setMode"; mode: NativeViewerMode; width?: number; height?: number }
  | { cmd: "status"; code: "connecting" | "sessionEnded" | "stopping" }
  | { cmd: "sessionEnded" }
  | { cmd: "shutdown" }
  | { cmd: "attention"; message: string }
  | { cmd: "clearAttention" }
  | { cmd: "setTitle"; title: string }
  | { cmd: "setHidden"; hidden: boolean }
  | { cmd: "setStackInfo"; count: number; fanned: boolean; front: boolean }
  | { cmd: "pulse"; x: number; y: number }
  | { cmd: "control"; state: "granted"; leaseId: string; grantMs: number }
  | { cmd: "control"; state: "revoked"; leaseId: string; reason: ControlRevokeReason };
export type ControlRevokeReason = "returned" | "lease-lost" | "session-ended" | "stopping" | "unavailable";
export type NativeViewerEvent =
  | { event: "ready"; version: string; pid: number; backend: "wayland" | "x11"; scale: number }
  | { event: "mode"; mode: NativeViewerMode | "fullscreen" }
  | { event: "expandRequested" | "collapseRequested" | "closed" }
  | { event: "sessionEnded"; reason: "x11-eof" | "xvfb-gone" }
  | { event: "takeRequested" }
  /** Thumbnail mode only. Hover never grants control or reaches the session. */
  | { event: "hover"; inside: boolean }
  /** Thumbnail mode only. Hide/show pauses capture and never grants control (#534). */
  | { event: "hidden"; hidden: boolean }
  /** Thumbnail mode only. Group hide/show for the collapsed stack (#534). */
  | { event: "stackHiddenRequested"; hidden: boolean }
  | { event: "returnRequested"; reason: "button" | "closed" }
  | { event: "controlAck"; leaseId: string; state: "granted" | "revoked" }
  | { event: "error"; code: string; message: string };

/** Attention requests never authorize control.
 * No operation may grant control or carry keyboard or pointer input.
 * A pulse only draws a ring in the viewer window after an agent click.
 */
export interface ViewerHostOperations {
  status: Record<never, never>;
  expand: Record<never, never>;
  collapse: Record<never, never>;
  hide: Record<never, never>;
  show: Record<never, never>;
  hideStack: Record<never, never>;
  showStack: Record<never, never>;
  shutdown: Record<never, never>;
  requestTakeover: { message: string; timeoutMs: number };
  cancelRequest: { requestId: string };
  subscribe: { requestId?: string };
  pulse: { x: number; y: number; xvfbPid: number; xvfbStartTicks: number };
}
export type ViewerHostRequest = {
  [K in keyof ViewerHostOperations]: { op: K } & ViewerHostOperations[K]
}[keyof ViewerHostOperations];
export interface NativeViewerHostIdentity {
  version: string;
  sessionId: string;
  launchId: string;
  pid: number;
  startTicks: number;
  viewerPid: number;
  viewerStartTicks: number;
  socket: string;
  socketIno: number;
  socketDev: number;
  /** Missing in readiness from a host before #404, which no request trusts. */
  socketCtimeNs?: string;
}
export type ViewerHostResponse =
  | { ok: true; host: NativeViewerHostIdentity; mode: NativeViewerMode | "fullscreen"; hidden?: boolean; sessionEnded: boolean; requestId?: string; requestState?: ViewerControlEvent }
  | { ok: false; error: "unknown-operation" | "invalid-request" | "operation-failed" };

export type ViewerRequestOutcome = "returned" | "timeout" | "cancelled" | "viewer_closed";
export type ViewerControlEvent =
  | { event: "controlTaken"; requestId?: string }
  | { event: "controlReturned"; reason: ControlRevokeReason; requestId?: string; outcome: "returned" }
  | { event: "viewerClosed"; requestId?: string; outcome: "viewer_closed" }
  | { event: "requestEnded"; requestId: string; outcome: "timeout" | "cancelled" };

export function validTakeoverMessage(message: unknown): message is string {
  return typeof message === "string" && Array.from(message).length <= 500 && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(message);
}
export function validTakeoverTimeout(timeoutMs: unknown): timeoutMs is number {
  return Number.isSafeInteger(timeoutMs) && (timeoutMs as number) >= 0 && (timeoutMs as number) <= 3_600_000;
}
