export {
  desktopWindows, selectDesktopWindow, focusWindow, MAX_FOCUS_TIMEOUT_MS,
  focusedWindowGeometry, FOCUSED_WINDOW_TIMEOUT_MS,
  type DesktopWindow, type WindowSelector, type FocusWindowOptions,
} from "./windows.js";

export {
  XvfbStartError,
  allocateDisplay,
  buildXvfbArgs,
  inspectDisplayRelease,
  isDisplayAlive,
  parseDisplayNumber,
  startXvfb,
  stopXvfb,
  type AllocateDisplayOptions,
  type DisplayReleasePostcondition,
  type StartXvfbOptions,
  type XvfbPartialStart,
  type XvfbStartFailureReason,
  type XvfbArgsOptions,
  type XvfbHandle,
} from "./display.js";

export {
  buildVncArgs,
  detectVncBinary,
  startVnc,
  VncStartError,
  type StartVncOptions,
  type VncArgsOptions,
  type VncHandle,
  type VncPartialStart,
  type VncStartFailureReason,
} from "./vnc.js";

export {
  buildVncViewerArgs,
  detectVncViewer,
  missingVncViewerGuidance,
  openVncViewer,
  SUPPORTED_VNC_CLIENTS,
  type DetectedVncViewer,
  type OpenVncViewerOptions,
  type OpenVncViewerResult,
  type VncViewerName,
} from "./viewer.js";

export {
  DEFAULT_EXEC_WINDOW_TIMEOUT_MS,
  execApp,
  launchApp,
  listWindows,
  noClientWindowsWarning,
  waitForWindow,
  type AppHandle,
  type ExecAppHandle,
  type ExecAppOptions,
  type LaunchAppOptions,
  type WindowInfo,
} from "./apps.js";

export {
  createIsolatedDesktopEnvironment,
  desktopEnvironmentRecipe,
  type DesktopEnvironmentOptions,
  type DesktopEnvironmentRecipe,
} from "./environment.js";

export {
  createDesktopRuntimeDir,
  desktopRuntimeLayout,
  DESKTOP_RUNTIME_DIR_NAME,
  removeDesktopRuntimeDir,
  type DesktopRuntimeLayout,
  type RuntimeDirRemoval,
} from "./runtime.js";

export {
  buildScreenshotCommand,
  detectScreenshotTool,
  IMAGE_PIXEL_COORDINATES,
  queryDisplaySize,
  SCREENSHOT_SCALE,
  screenshot,
  screenshotMetadata,
  sessionDisplaySize,
  type ScreenshotMetadata,
  type ScreenshotOptions,
  type ScreenshotResult,
  type ScreenshotStep,
  type ScreenshotTool,
} from "./screenshot.js";

export {
  boundDesktopWaitTimeoutMs,
  boundStableMs,
  DEFAULT_DESKTOP_WAIT_TIMEOUT_MS,
  DEFAULT_STABLE_MS,
  desktopWait,
  MAX_DESKTOP_WAIT_TIMEOUT_MS,
  MAX_STABLE_MS,
  WAIT_SUBPROCESS_KILL_GRACE_MS,
  type DesktopWaitMode,
  type DesktopWaitOptions,
  type DesktopWaitReason,
  type DesktopWaitResult,
} from "./wait.js";

export {
  buildClickArgs,
  buildDoubleClickArgs,
  buildDragArgs,
  buildKeyArgs,
  buildMoveArgs,
  buildScrollArgs,
  buildTypeArgs,
  click,
  doubleClick,
  drag,
  MAX_DOUBLE_CLICK_INTERVAL_MS,
  MAX_DRAG_DURATION_MS,
  MAX_SCROLL_STEPS,
  move,
  pressKey,
  scroll,
  typeText,
  type ClickArgsOptions,
  type ClickOptions,
  type DoubleClickArgsOptions,
  type DoubleClickOptions,
  type DragArgsOptions,
  type DragOptions,
  type MoveArgsOptions,
  type MoveOptions,
  type PressKeyOptions,
  type ScrollArgsOptions,
  type ScrollOptions,
  type TypeTextOptions,
} from "./input.js";

export {
  DesktopInputTargetError,
  DesktopPointerOutOfBoundsError,
  verifyOwnedDisplayTarget,
  type OwnedDisplayIdentity,
} from "./x11-target.js";

export {
  createDesktopSession,
  desktopSessionLogDir,
  destroyDesktopSession,
  ensureDesktopSessionIsolation,
  ensureSessionVnc,
  getDesktopSessionStatus,
  SESSION_VNC_LOCK_TIMEOUT_MS,
  startSessionVnc,
  stopOwnedSessionVnc,
  teardownDesktopSession,
  withSessionVncLock,
  type CreateDesktopSessionOptions,
  type DesktopSessionHandle,
  type DesktopSessionIsolation,
  type DesktopSessionStatus,
  type EnsureSessionVncOptions,
  type EnsuredSessionVnc,
  type RecoverStaleTakeoverOptions,
  type SessionVncLockOptions,
  type SessionTeardownOptions,
  type StartSessionVncOptions,
  type UnstoppedVncIdentity,
} from "./session.js";

export { findOnPath } from "./util.js";
export { DesktopTextPreparationError } from "./x11-wire.js";

export {
  endHumanTakeover,
  recoverStaleHumanLease,
  renewHumanTakeover,
  startHumanTakeover,
  type EndHumanTakeoverOptions,
  type EndHumanTakeoverResult,
  type HumanTakeoverHandle,
  type RollbackFailureRef,
  type StartHumanTakeoverOptions,
  type TakeoverEndReason,
  type TakeoverVncState,
} from "./takeover.js";

export {
  DEFAULT_TAKEOVER_WATCHDOG_POLL_MS,
  runTakeoverWatchdogLoop,
  type RunTakeoverWatchdogLoopOptions,
} from "./takeover-watchdog.js";

export {
  withViewerDir,
  readViewerPrivateFile,
  writeViewerPrivateFile,
  VIEWER_LAUNCH_ID_PATTERN,
  ViewerVncUnavailableError,
  connectSessionVncReadOnly,
  hasLiveBrowserViewerLaunch,
  prepareViewerLaunch,
  readViewerLaunchRecord,
  removeViewerLaunch,
  sessionViewerDir,
  stopSessionViewer,
  writeViewerLaunchRecord,
  lstatViewerSocket,
  viewerSocketIdentity,
  type ViewerSocketIdentity,
  type PreparedViewerLaunch,
  type ViewerBrowserKind,
  type ViewerHyprlandLaunch,
  type ViewerLaunchRecord,
  type BrowserViewerLaunchRecord,
  type ViewerVncUnavailableReason,
  type ViewerWindowSize,
} from "./viewer-state.js";

export * from "./viewer-host-protocol.js";
export * from "./viewer-host.js";
export { stopNativeViewerProcesses, type NativeViewerLaunchRecord } from "./viewer-state.js";

export { releaseStuckInput } from "./stuck-input.js";
