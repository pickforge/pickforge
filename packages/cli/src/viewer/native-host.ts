import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { getSession, sessionDataDir, readProcessIdentity, processIdentityMatches, sanitizeSessionTitle, SESSION_TITLE_MAX_CHARS } from "@pickforge/lab-core";
import {
  prepareViewerLaunch, writeViewerLaunchRecord, verifyOwnedDisplayTarget,
  withViewerDir, writeViewerPrivateFile, sessionViewerDir, withSessionVncLock, lstatViewerSocket, viewerSocketIdentity,
  VIEWER_MESSAGE_MAX_BYTES, validTakeoverMessage, validTakeoverTimeout,
  type StartHumanTakeoverOptions,
  type NativeViewerCommand, type NativeViewerHostIdentity, type NativeViewerLaunchRecord,
  type NativeViewerMode, type ViewerHostResponse,
} from "@pickforge/lab-desktop-linux";
import { NativeControl } from "./native-control.js";
import { NativeRequests } from "./native-requests.js";
import type { SpawnWatchdogFn } from "../commands/takeover-hold.js";
import { viewerWindowSizes, viewerWindowClass } from "./launch.js";
import { viewerLabel } from "./contract.js";
import {
  detectHyprland, hyprlandRuleName, viewerClassPattern, installViewerRule,
  disableViewerRule, disableViewerOpacityRule, waitForViewerWindow, applyHyprlandWindowMode,
  moveHyprlandViewerWindow, queryHyprlandViewerMonitor, resizeHyprlandViewerWindow,
  type HyprlandClient, type Rect,
} from "./hyprland.js";
import {
  StackMembership, groupSupersedes, stackCards, stackLayout, FOLD_COOLDOWN_MS, LEAVE_DEBOUNCE_MS, STACK_PEEK,
  type StackMember, type StackUpdate,
} from "./stack.js";

/** The session title as the viewer shows it: cleaned and at most 80 characters. */
function viewerTitle(raw: string | undefined): string {
  return [...sanitizeSessionTitle(raw ?? "")].slice(0, SESSION_TITLE_MAX_CHARS).join("");
}

function sameRect(a: Rect, b: Rect | undefined): boolean {
  return b !== undefined && (["x", "y", "width", "height"] as const).every((key) => a[key] === b[key]);
}

/** One bounded JSON object per line. Unknown discriminants are ignored by the caller. */
export function readViewerLines(stream: NodeJS.ReadableStream, onMessage: (message: Record<string, unknown>) => void, onError: () => void): void {
  let pending = Buffer.alloc(0);
  let failed = false;
  stream.on("data", (value: Buffer | string) => {
    if (failed) return;
    pending = Buffer.concat([pending, Buffer.from(value)]);
    while (pending.includes(10)) {
      const end = pending.indexOf(10);
      if (end > VIEWER_MESSAGE_MAX_BYTES) { failed = true; onError(); return; }
      const line = pending.subarray(0, end);
      pending = pending.subarray(end + 1);
      try {
        const message: unknown = JSON.parse(line.toString("utf8"));
        if (typeof message !== "object" || message === null || Array.isArray(message)) throw new Error("Invalid message");
        onMessage(message as Record<string, unknown>);
      } catch { failed = true; onError(); return; }
    }
    if (pending.length > VIEWER_MESSAGE_MAX_BYTES) { failed = true; onError(); }
  });
}

function validReadyScale(scale: unknown): boolean {
  return typeof scale === "number" && Number.isFinite(scale) && scale > 0;
}

function validReady(message: Record<string, unknown>, record: NativeViewerLaunchRecord, version: string): boolean {
  if (message.version !== version || message.pid !== record.viewerPid) return false;
  if (!["wayland", "x11"].includes(String(message.backend)) || !validReadyScale(message.scale)) return false;
  return processIdentityMatches({ pid: record.viewerPid, startTicks: record.viewerStartTicks });
}

interface HostOperation {
  valid(request: Record<string, unknown>): boolean;
  run(request: Record<string, unknown>): Promise<void>;
  serial: boolean;
}

function sessionPoint(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 32_767;
}

function positive(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function validPulse(request: Record<string, unknown>): boolean {
  const keys = Object.keys(request).every((key) => ["op", "x", "y", "xvfbPid", "xvfbStartTicks"].includes(key));
  return keys && [request.x, request.y].every(sessionPoint) && [request.xvfbPid, request.xvfbStartTicks].every(positive);
}

function watchOperation(run: () => Promise<void>, serial = false): HostOperation {
  return { valid: (request) => Object.keys(request).every((key) => key === "op"), run, serial };
}

/** The session's Xvfb, and the title the viewer got at launch. */
interface ShownSession {
  xvfb: { pid: number; startTicks: number };
  title: string;
}

const SESSION_WATCH_DEBOUNCE_MS = 30;
const SESSION_FALLBACK_POLL_MS = 4_000;
const SESSION_UNWATCHED_POLL_MS = 500;

class NativeHost {
  private readonly control: NativeControl;
  private readonly requests: NativeRequests;
  private exited = false;
  private stopped = false;
  private ended = false;
  private mode: NativeViewerMode | "fullscreen" = "thumbnail";
  /** The mode of the host's last placement; the launch rule places a thumbnail. */
  private placedMode: NativeViewerMode = "thumbnail";
  private userHidden = false;
  private windowHidden = false;
  private stackGroupMonitor?: number;
  private pendingGroupShow?: { monitor: number; epoch: number; key: string };
  private pendingGroupShowTimer?: NodeJS.Timeout;
  private appliedGroupMonitor?: number;
  private appliedGroupEpoch = 0;
  private appliedGroupKey = "";
  private pendingGroupBaseline = false;
  private receivedReady = false;
  private timer?: NodeJS.Timeout;
  private sessionWatchDebounce?: NodeJS.Timeout;
  private sessionWatcher?: fs.FSWatcher;
  private readonly sessionMonitor = new AbortController();
  private server?: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private host?: NativeViewerHostIdentity;
  private stopping?: Promise<void>;
  private actions = Promise.resolve();
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readonly ready = new Promise<void>((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
  private readonly exit: Promise<void>;
  private readonly onSignal = (): void => { void this.stop(); };
  // Stack of collapsed viewers; set only under Hyprland after the window mapped.
  private stack?: StackMembership;
  private unwatchStack?: () => void;
  private ownRect?: Rect;
  private restackQueued = false;
  private stackFailed = false;
  private fanned = false;
  private foldedAt = Number.NEGATIVE_INFINITY;
  private hovering = false;
  private hoverTimer?: NodeJS.Timeout;
  private sentStackInfo?: { count: number; fanned: boolean; front: boolean };
  private readonly xvfb: { pid: number; startTicks: number };
  private sentTitle: string;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly record: NativeViewerLaunchRecord,
    private readonly version: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly options: NativeHostOptions,
    shown: ShownSession,
  ) {
    this.xvfb = shown.xvfb;
    this.sentTitle = shown.title;
    // A request expands from inside the serial requestTakeover operation. Its
    // end collapses from a timer or the cancelRequest operation, so it queues,
    // and decides again when its turn comes: a newer request or a take keeps
    // the viewer expanded.
    this.requests = new NativeRequests({ env, send: (command) => this.send(command),
      mode: (mode) => mode === "expanded" ? this.setMode(mode) : this.queued(async () => {
        if (this.requests.idle() && !this.control.active) await this.setMode(mode);
      }),
      currentMode: () => this.mode, controlling: () => this.control.active });
    this.control = new NativeControl({ sessionId: record.sessionId, env, send: (command) => this.send(command),
      kill: () => { if (!this.exited) this.child.kill("SIGKILL"); },
      taken: () => this.requests.taken(), returned: (reason) => this.requests.returned(reason),
      takeoverOptions: { ...options._takeoverOptions, viewerPid: record.viewerPid, viewerStartTicks: record.viewerStartTicks }, spawnWatchdog: options._spawnWatchdog });
    this.exit = new Promise<void>((resolve) => child.once("exit", () => { this.exited = true; this.control.viewerExited(); resolve(); }));
    child.stderr.resume(); // Logs never enter socket responses or persisted state.
    child.stdin.on("error", () => {});
    process.on("SIGTERM", this.onSignal);
    process.on("SIGINT", this.onSignal);
  }

  private send(command: NativeViewerCommand): void {
    if (!this.exited && !this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify(command)}\n`);
  }

  /** Runs after every queued operation, so placements never interleave. */
  private queued(operation: () => Promise<void>): Promise<void> {
    const run = this.actions.then(operation);
    this.actions = run.catch(() => { console.error("Native viewer operation failed"); });
    return run;
  }

  private enqueue(operation: () => Promise<void>): void {
    this.queued(operation).catch(() => {});
  }

  private clearPendingGroupShow(): void {
    this.pendingGroupShow = undefined;
    if (this.pendingGroupShowTimer !== undefined) {
      clearTimeout(this.pendingGroupShowTimer);
      this.pendingGroupShowTimer = undefined;
    }
  }

  private schedulePendingGroupShowRetry(pending: { monitor: number; epoch: number; key: string }): void {
    this.pendingGroupShow = pending;
    if (this.pendingGroupShowTimer !== undefined || this.stopped) return;
    this.pendingGroupShowTimer = setTimeout(() => {
      this.pendingGroupShowTimer = undefined;
      this.scheduleRestack();
    }, 100);
    this.pendingGroupShowTimer.unref();
  }

  private resetGroupMonitor(monitor: number | undefined): void {
    if (monitor === undefined || monitor === this.appliedGroupMonitor) return;
    if (this.appliedGroupMonitor !== undefined) this.pendingGroupBaseline = true;
    this.appliedGroupMonitor = monitor;
    this.appliedGroupEpoch = 0;
    this.appliedGroupKey = "";
    // A card that moved to another monitor must not inherit group-hide ownership
    // from its old monitor (or restore other cards on the destination monitor) (#534).
    this.stackGroupMonitor = undefined;
    this.clearPendingGroupShow();
  }

  /** The single choke point for host placement, and for the card's place in the stack. */
  private async setMode(next: NativeViewerMode): Promise<void> {
    let size: Rect | undefined;
    let monitor: number | undefined;
    const was = this.mode;
    // A repeated collapse keeps the card's slot and its window order. The
    // viewer's mode echo can lag, so the host's own last placement decides too.
    if (next === "thumbnail" && was === "thumbnail" && this.placedMode === "thumbnail") return;
    // The card leaves the stack first, so the others close the gap.
    if (next === "expanded" && was === "thumbnail") await this.markAway();
    if (this.record.hyprland !== undefined && !await applyHyprlandWindowMode(this.record, next, (placed, on) => { size = placed; monitor = on; })) {
      if (next === "expanded" && this.mode === "thumbnail") await this.stackWrite({ mode: "thumbnail" });
      throw new Error("Native viewer window could not be placed");
    }
    this.send({ cmd: "setMode", mode: next, ...(size === undefined ? {} : { width: size.width, height: size.height }) });
    this.mode = next;
    this.placedMode = next;
    if (next === "expanded") {
      this.userHidden = false;
      this.windowHidden = false;
      this.stackGroupMonitor = undefined;
      this.clearPendingGroupShow();
    }
    if (next === "thumbnail" && size !== undefined) {
      // The compositor raised the placed window, so it becomes the front card.
      const placed: Rect = size;
      this.ownRect = placed;
      this.userHidden = false;
      this.windowHidden = false;
      this.stackGroupMonitor = undefined;
      this.clearPendingGroupShow();
      this.resetGroupMonitor(monitor);
      await this.stackWrite({ mode: "thumbnail", stackedAt: new Date().toISOString(), hover: false,
        width: placed.width, height: placed.height, ...(monitor === undefined ? {} : { monitor }) });
    }
  }

  private hiddenStateSynced(hidden: boolean): boolean {
    return this.userHidden === hidden && (this.record.hyprland === undefined || this.windowHidden === hidden);
  }

  private async syncLiveMonitor(
    self: StackMember,
  ): Promise<{ member: StackMember; liveMonitor: number | undefined }> {
    if (this.record.hyprland === undefined) return { member: self, liveMonitor: self.monitor };
    const liveMonitor = await queryHyprlandViewerMonitor(this.record);
    if (liveMonitor === undefined || liveMonitor === self.monitor) {
      return { member: self, liveMonitor };
    }
    // Card moved to another monitor: switch membership and reset group baseline
    // before applying or publishing any stack toggle (#534).
    this.resetGroupMonitor(liveMonitor);
    this.ownRect = undefined;
    await this.stackWrite({ monitor: liveMonitor });
    return { member: this.stack?.current ?? { ...self, monitor: liveMonitor }, liveMonitor };
  }

  /** Hide or show the thumbnail card without closing the viewer (#534). Never grants control. */
  private async setHidden(hidden: boolean): Promise<void> {
    if (hidden && this.control.busy) throw new Error("Cannot hide viewer during active control");
    if (hidden && this.mode !== "thumbnail") await this.setMode("thumbnail");
    if (hidden && this.control.busy) throw new Error("Cannot hide viewer during active control");
    if (this.hiddenStateSynced(hidden)) return;
    // Pause or resume capture immediately before compositor placement so a failed
    // resize never leaves a hidden card streaming or disables its restore button (#534).
    this.userHidden = hidden;
    if (!hidden) this.stackGroupMonitor = undefined;
    this.send({ cmd: "setHidden", hidden });
    if (hidden) {
      this.clearPendingGroupShow();
      this.clearHover();
      // Always clear hover in the stack file so a failed resize cannot leave the stack fanned (#534).
      await this.stackWrite({ hover: false });
    }
    if (this.record.hyprland !== undefined) {
      await this.syncHiddenWindow(hidden).catch(() => {});
    }
    if (hidden && this.control.busy) {
      this.userHidden = false;
      this.send({ cmd: "setHidden", hidden: false });
      if (this.record.hyprland !== undefined) await this.syncHiddenWindow(false).catch(() => {});
      throw new Error("Cannot hide viewer during active control");
    }
  }

  private async publishStackGroup(
    stack: StackMembership,
    monitor: number,
    hidden: boolean,
    expected?: { epoch: number; key: string },
  ): Promise<boolean> {
    const group = await stack.publishGroup(monitor, hidden, expected).catch(() => {
      this.stackFailure();
      return undefined;
    });
    if (group === undefined) return false;
    this.stackGroupMonitor = hidden ? monitor : undefined;
    this.appliedGroupMonitor = monitor;
    this.appliedGroupEpoch = group.epoch;
    this.appliedGroupKey = group.key;
    this.pendingGroupBaseline = false;
    return true;
  }

  private deferGroupShow(monitor: number, expected?: { epoch: number; key: string }): void {
    this.stackGroupMonitor = undefined;
    // Keep one-click Show pending until monitor verification recovers (#534).
    this.schedulePendingGroupShowRetry({
      monitor,
      epoch: expected?.epoch ?? this.appliedGroupEpoch,
      key: expected?.key ?? this.appliedGroupKey,
    });
  }

  /** Hide or show all thumbnail cards in this monitor's stack (#534). Never grants control. */
  private async setStackHidden(hidden: boolean, expectedMonitor?: number): Promise<void> {
    const expected = !hidden && expectedMonitor !== undefined
      ? { epoch: this.appliedGroupEpoch, key: this.appliedGroupKey }
      : undefined;
    await this.setHidden(hidden);
    const stack = this.stack;
    const current = stack?.current;
    if (stack === undefined || current === undefined) return;
    // Verify the window's live monitor independently of resize success so a
    // failed resize after moving monitors cannot publish Hide/Show to the wrong stack (#534).
    const { member: self, liveMonitor } = await this.syncLiveMonitor(current);
    if (liveMonitor === undefined) {
      if (!hidden) this.deferGroupShow(expectedMonitor ?? current.monitor, expected);
      return;
    }
    if (!hidden && expectedMonitor !== undefined && liveMonitor !== expectedMonitor) {
      this.stackGroupMonitor = undefined;
      this.clearPendingGroupShow();
      return;
    }
    this.clearPendingGroupShow();
    const published = await this.publishStackGroup(stack, self.monitor, hidden, expected);
    if (!published && expected !== undefined) this.scheduleRestack();
  }

  private async applyViewerHidden(hidden: boolean): Promise<void> {
    if (this.stopped) return;
    // One-click Show after a group hide restores the entire hidden stack on that monitor (#534).
    if (!hidden && this.stackGroupMonitor !== undefined) {
      const originMonitor = this.stackGroupMonitor;
      await this.setStackHidden(false, originMonitor).catch(() => {
        this.send({ cmd: "setHidden", hidden: this.userHidden });
      });
      return;
    }
    if (hidden && (this.control.busy || this.mode !== "thumbnail")) {
      this.send({ cmd: "setHidden", hidden: false });
      return;
    }
    if (this.hiddenStateSynced(hidden)) {
      this.send({ cmd: "setHidden", hidden });
      return;
    }
    this.userHidden = hidden;
    if (!hidden) this.stackGroupMonitor = undefined;
    // Reconcile the accepted local toggle back to the viewer so an earlier
    // queued host Hide/Show cannot leave Rust capture out of sync (#534).
    this.send({ cmd: "setHidden", hidden });
    if (hidden) {
      this.clearPendingGroupShow();
      this.clearHover();
      await this.stackWrite({ hover: false });
    }
    if (this.record.hyprland !== undefined) {
      await this.syncHiddenWindow(hidden).catch(() => {});
    }
    if (hidden && this.control.busy) {
      this.userHidden = false;
      this.send({ cmd: "setHidden", hidden: false });
      if (this.record.hyprland !== undefined) await this.syncHiddenWindow(false).catch(() => {});
    }
  }

  private async syncHiddenWindow(hidden: boolean): Promise<boolean> {
    if (this.record.hyprland === undefined || this.mode !== "thumbnail") return true;
    const size = hidden ? { width: this.record.thumbnail.width, height: STACK_PEEK } : this.record.thumbnail;
    let placed: Rect | undefined;
    let monitor: number | undefined;
    if (!await resizeHyprlandViewerWindow(this.record, size, (rect, on) => { placed = rect; monitor = on; }) || placed === undefined) {
      return false;
    }
    this.windowHidden = hidden;
    this.ownRect = placed;
    this.resetGroupMonitor(monitor);
    await this.stackWrite({
      width: placed.width,
      height: placed.height,
      ...(hidden ? { hover: false } : {}),
      ...(monitor === undefined ? {} : { monitor }),
    });
    return true;
  }

  private clearHover(): void {
    if (this.hoverTimer !== undefined) clearTimeout(this.hoverTimer);
    this.hoverTimer = undefined;
    this.hovering = false;
  }

  private syncStackInfo(count: number, fanned: boolean, front: boolean): void {
    const clamped = Math.min(256, Math.max(1, Math.trunc(count)));
    const prev = this.sentStackInfo;
    if (prev !== undefined && prev.count === clamped && prev.fanned === fanned && prev.front === front) return;
    this.sentStackInfo = { count: clamped, fanned, front };
    this.send({ cmd: "setStackInfo", count: clamped, fanned, front });
  }

  private async markAway(): Promise<void> {
    this.clearHover();
    this.ownRect = undefined;
    this.syncStackInfo(1, false, true);
    await this.stackWrite({ mode: "away", hover: false });
  }

  /** Stacking is cosmetic: a failed write never fails a mode change. */
  private async stackWrite(patch: StackUpdate): Promise<void> {
    await this.stack?.update(patch).catch(() => { this.stackFailure(); });
  }

  private stackFailure(): void {
    if (!this.stackFailed) console.error("Native viewer stack update failed");
    this.stackFailed = true;
  }

  private async joinStack(client: HyprlandClient): Promise<void> {
    const hyprland = this.record.hyprland!;
    const stack = new StackMembership(hyprland);
    try {
      await stack.join({ launchId: this.record.launchId, sessionId: this.record.sessionId,
        hostPid: this.record.hostPid, hostStartTicks: this.record.hostStartTicks, monitor: client.monitor,
        mode: "thumbnail", stackedAt: new Date().toISOString(), hover: false, ...this.record.thumbnail });
    } catch {
      this.stackFailure();
      await stack.leave().catch(() => {});
      return;
    }
    this.stack = stack;
    this.unwatchStack = stack.watch(() => this.scheduleRestack());
    this.scheduleRestack();
  }

  private scheduleRestack(): void {
    if (this.restackQueued || this.stopped) return;
    this.restackQueued = true;
    this.enqueue(async () => {
      this.restackQueued = false;
      await this.restack().catch(() => { this.stackFailure(); });
    });
  }

  private prepareGroupMonitor(monitor: number): boolean {
    if (this.appliedGroupMonitor === undefined) {
      this.appliedGroupMonitor = monitor;
    } else if (this.appliedGroupMonitor !== monitor) {
      this.resetGroupMonitor(monitor);
    }
    const adoptBaselineOnly = this.pendingGroupBaseline;
    this.pendingGroupBaseline = false;
    return adoptBaselineOnly;
  }

  private async syncStackGroup(self: StackMember): Promise<StackMember> {
    const adoptBaselineOnly = this.prepareGroupMonitor(self.monitor);
    const group = await this.stack?.readGroup(self.monitor).catch(() => undefined);
    if (group === undefined || group.epoch < this.appliedGroupEpoch || group.key === this.appliedGroupKey) {
      return self;
    }
    if (adoptBaselineOnly || this.mode !== "thumbnail" || this.control.busy) {
      // Adopt the destination monitor's current group epoch as baseline so a
      // moved card only follows future toggles on the destination monitor and
      // restoring it never shows unrelated cards there (#534).
      this.appliedGroupEpoch = group.epoch;
      this.appliedGroupKey = group.key;
      return self;
    }
    if (!this.hiddenStateSynced(group.hidden)) {
      await this.setHidden(group.hidden).catch(() => {});
    }
    const updated = this.stack?.current ?? self;
    if (updated.monitor !== self.monitor || this.appliedGroupMonitor !== self.monitor) {
      // Resizing discovered a monitor move; preserve the destination baseline reset (#534).
      return updated;
    }
    this.stackGroupMonitor = group.hidden ? self.monitor : undefined;
    this.appliedGroupEpoch = group.epoch;
    this.appliedGroupKey = group.key;
    return updated;
  }

  private async flushPendingGroupShow(stack: StackMembership, liveMonitor: number): Promise<void> {
    const pending = this.pendingGroupShow;
    if (pending === undefined) return;
    this.clearPendingGroupShow();
    if (liveMonitor !== pending.monitor || this.userHidden) return;
    const latest = await stack.readGroup(pending.monitor).catch(() => undefined);
    if (groupSupersedes(latest, pending)) {
      return;
    }
    if (!this.hiddenStateSynced(false)) {
      await this.setHidden(false).catch(() => {});
    }
    const current = this.stack?.current;
    if (
      current === undefined ||
      current.monitor !== pending.monitor ||
      this.appliedGroupMonitor !== pending.monitor
    ) {
      return;
    }
    await this.publishStackGroup(stack, pending.monitor, false, {
      epoch: pending.epoch,
      key: pending.key,
    });
  }

  private async syncRestackGroup(stack: StackMembership, self: StackMember): Promise<StackMember> {
    const synced = await this.syncLiveMonitor(self);
    let current = synced.member;
    if (synced.liveMonitor === undefined) {
      if (this.pendingGroupShow !== undefined) {
        this.schedulePendingGroupShowRetry(this.pendingGroupShow);
      }
      return current;
    }
    await this.flushPendingGroupShow(stack, synced.liveMonitor);
    current = this.stack?.current ?? current;
    current = await this.syncStackGroup(current);
    if (this.mode === "thumbnail" && !this.control.busy && !this.hiddenStateSynced(this.userHidden)) {
      // Reconcile local Hide/Show window geometry without rewriting stack files
      // on failure so a persistent resize error cannot spin the stack watcher (#534).
      await this.syncHiddenWindow(this.userHidden).catch(() => {});
      current = this.stack?.current ?? current;
    }
    return current;
  }

  /**
   * Read the stack and move only this host's own window to its card. Runs in
   * the host's action queue, so it never interleaves with setMode.
   */
  private async restack(): Promise<void> {
    const stack = this.stack;
    let self = stack?.current;
    if (stack === undefined || self === undefined || this.stopped) return;
    const members = await stack.read();
    const recorded = members.find((member) => member.launchId === self!.launchId);
    if (recorded === undefined) {
      await stack.update({});
      members.push(self);
    } else self = recorded;
    self = await this.syncRestackGroup(stack, self);
    const nextMembers = members.map((member) => (member.launchId === self.launchId ? self : member));
    const cards = stackCards(nextMembers, self);
    const fanned = cards.some((member) => member.hover);
    if (this.fanned && !fanned) this.foldedAt = Date.now();
    this.fanned = fanned;
    const inStack = this.mode === "thumbnail" && self.mode === "thumbnail";
    const front = inStack && cards[0]?.launchId === self.launchId;
    this.syncStackInfo(inStack ? cards.length : 1, inStack && fanned, front);
    if (!inStack) return;
    await this.moveThumbnailCard(nextMembers, self);
  }

  private async moveThumbnailCard(members: StackMember[], self: StackMember): Promise<void> {
    const monitor = self.monitor;
    let target: Rect | undefined;
    let observedMonitor: number | undefined;
    const moved = await moveHyprlandViewerWindow(this.record, (area, on) => {
      observedMonitor = on;
      if (on !== monitor) return undefined;
      target = stackLayout(members, self.launchId, area);
      return target === undefined || sameRect(target, this.ownRect) ? undefined : target;
    });
    if (observedMonitor !== undefined && observedMonitor !== monitor) {
      // Card moved to another monitor: switch membership and group tracking to the new monitor (#534).
      this.resetGroupMonitor(observedMonitor);
      this.ownRect = undefined;
      await this.stackWrite({ monitor: observedMonitor });
      this.scheduleRestack();
      return;
    }
    if (moved) this.ownRect = target;
  }

  /** Hover only fans the stack out. It never reaches control or the session. */
  private hoverEvent(inside: unknown): void {
    if (this.stack === undefined || typeof inside !== "boolean") return;
    if (this.hoverTimer !== undefined) clearTimeout(this.hoverTimer);
    this.hoverTimer = undefined;
    if (!inside) {
      if (!this.hovering) return;
      this.hoverTimer = setTimeout(() => this.setHover(false), LEAVE_DEBOUNCE_MS);
      this.hoverTimer.unref();
      return;
    }
    if (this.mode !== "thumbnail" || this.userHidden) return;
    // A fold moves cards under a still pointer; a hover right after it waits.
    const wait = this.foldedAt + FOLD_COOLDOWN_MS - Date.now();
    if (wait > 0) {
      this.hoverTimer = setTimeout(() => this.setHover(true), wait);
      this.hoverTimer.unref();
    } else this.setHover(true);
  }

  private setHover(hover: boolean): void {
    this.hoverTimer = undefined;
    if (this.hovering === hover || this.stopped) return;
    if (hover && (this.mode !== "thumbnail" || this.userHidden)) return;
    this.hovering = hover;
    void this.stackWrite({ hover });
  }

  private syncTitle(raw: string | undefined): void {
    const title = viewerTitle(raw);
    if (title === this.sentTitle) return;
    this.sentTitle = title;
    this.send({ cmd: "setTitle", title });
  }

  private controlEvent(message: Record<string, unknown>): boolean {
    switch (message.event) {
      case "takeRequested":
        if (this.receivedReady && !this.ended && !this.stopped) void this.control.take();
        else this.send({ cmd: "control", state: "revoked", leaseId: "", reason: "unavailable" });
        break;
      case "returnRequested":
        if (message.reason === "button" || message.reason === "closed") {
          if (message.reason === "closed") this.requests.beginClose();
          void this.control.end("returned").catch(() => { void this.stop(); });
        }
        break;
      case "controlAck": this.control.acknowledge(message.leaseId, message.state); break;
      default: return false;
    }
    return true;
  }

  private hideEvent(message: Record<string, unknown>): boolean {
    if (message.event === "hidden") {
      if (typeof message.hidden === "boolean") this.enqueue(() => this.applyViewerHidden(message.hidden as boolean));
      return true;
    }
    if (message.event === "stackHiddenRequested") {
      if (typeof message.hidden === "boolean") {
        const hidden = message.hidden;
        this.enqueue(() => {
          if (hidden) return this.setStackHidden(true);
          if (this.stackGroupMonitor !== undefined) return this.setStackHidden(false, this.stackGroupMonitor);
          return this.setHidden(false);
        });
      }
      return true;
    }
    return false;
  }

  private event(message: Record<string, unknown>): void {
    if (this.controlEvent(message) || this.hideEvent(message)) return;
    switch (message.event) {
      case "ready":
        if (!validReady(message, this.record, this.version)) this.readyReject(new Error("Native viewer readiness identity or version differs"));
        else { this.receivedReady = true; this.readyResolve(); }
        break;
      case "expandRequested": this.requestMode("expanded"); break;
      case "collapseRequested": this.requestMode("thumbnail"); break;
      case "mode":
        if (["thumbnail", "expanded", "fullscreen"].includes(String(message.mode))) this.mode = message.mode as typeof this.mode;
        if (message.mode === "fullscreen") {
          this.userHidden = false;
          this.windowHidden = false;
          this.stackGroupMonitor = undefined;
          this.clearPendingGroupShow();
          this.enqueue(() => this.markAway());
        }
        break;
      case "hover": this.hoverEvent(message.inside); break;
      case "sessionEnded": this.endSession(); break;
      case "closed": this.requests.beginClose(); void this.stop(); break;
      case "error": this.readyReject(new Error("Native viewer reported an error")); void this.stop(); break;
      default: console.error("Unknown native viewer event ignored");
    }
  }

  private requestMode(mode: NativeViewerMode): void {
    if (this.receivedReady && this.record.hyprland !== undefined) this.enqueue(() => this.setMode(mode));
  }

  private connection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => this.sockets.delete(socket));
    socket.setTimeout(2_000, () => socket.destroy());
    let handled = false;
    const reply = (response: ViewerHostResponse): void => { if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`); };
    // No socket operation grants control or injects input.
    let requestId: string | undefined;
    const operations: Record<string, HostOperation> = Object.assign(Object.create(null), {
      status: watchOperation(async () => {}),
      expand: watchOperation(() => this.setMode("expanded"), true),
      collapse: watchOperation(() => this.setMode("thumbnail"), true),
      hide: watchOperation(() => this.setHidden(true), true),
      show: watchOperation(() => this.setHidden(false), true),
      hideStack: watchOperation(() => this.setStackHidden(true), true),
      showStack: watchOperation(() => this.setStackHidden(false), true),
      shutdown: watchOperation(async () => {}),
      requestTakeover: {
        valid: (r: Record<string, unknown>) => Object.keys(r).every((key) => ["op", "message", "timeoutMs"].includes(key)) &&
          validTakeoverMessage(r.message) && validTakeoverTimeout(r.timeoutMs),
        run: async (r: Record<string, unknown>) => { requestId = await this.requests.request(r.message as string, r.timeoutMs as number); }, serial: true,
      },
      cancelRequest: {
        valid: (r: Record<string, unknown>) => Object.keys(r).every((key) => ["op", "requestId"].includes(key)) && typeof r.requestId === "string",
        run: (r: Record<string, unknown>) => this.requests.cancel(r.requestId as string), serial: false,
      },
      subscribe: {
        valid: (r: Record<string, unknown>) => Object.keys(r).every((key) => ["op", "requestId"].includes(key)) &&
          (r.requestId === undefined || typeof r.requestId === "string" && this.requests.has(r.requestId)),
        run: async () => {}, serial: false,
      },
      pulse: {
        valid: validPulse,
        // A pulse for another Xvfb than the one this viewer shows is refused.
        run: async (r: Record<string, unknown>) => {
          if (r.xvfbPid !== this.xvfb.pid || r.xvfbStartTicks !== this.xvfb.startTicks) throw new Error("Pulse display differs");
          if (this.receivedReady && !this.ended && !this.stopped) this.send({ cmd: "pulse", x: r.x as number, y: r.y as number });
        }, serial: false,
      },
    });
    readViewerLines(socket, (request) => {
      if (handled) return;
      handled = true;
      if (typeof request.op !== "string") {
        reply({ ok: false, error: "invalid-request" }); return;
      }
      const operation = operations[request.op];
      if (operation === undefined) { reply({ ok: false, error: "unknown-operation" }); return; }
      if (!operation.valid(request)) { reply({ ok: false, error: "invalid-request" }); return; }
      const op = request.op;
      const run = async (): Promise<void> => {
        try {
          await operation.run(request);
          const response: ViewerHostResponse = { ok: true, host: this.host!, mode: this.mode, hidden: this.userHidden, sessionEnded: this.ended,
            ...(requestId === undefined ? {} : { requestId }) };
          if (op === "subscribe") {
            socket.setTimeout(0);
            const id = request.requestId as string | undefined;
            const unsubscribe = this.requests.subscribe((event) => {
              if (event.requestId === id && !socket.destroyed) socket.write(`${JSON.stringify(event)}\n`);
            });
            socket.once("close", unsubscribe);
            socket.write(`${JSON.stringify({ ...response, requestState: id === undefined ? undefined : this.requests.state(id) })}\n`);
          } else reply(response);
          if (op === "shutdown") setImmediate(() => { void this.stop(); });
        } catch { reply({ ok: false, error: "operation-failed" }); }
      };
      // Status and shutdown stay responsive while a compositor move is pending.
      if (operation.serial) this.enqueue(run);
      else void run();
    }, () => reply({ ok: false, error: "invalid-request" }));
  }

  private async listen(): Promise<void> {
    await withViewerDir(this.record.sessionId, this.env, false, async (directory) => {
      const server = net.createServer((socket) => this.connection(socket));
      this.server = server;
      server.listen(directory.resolve("host.sock"));
      await once(server, "listening");
      server.on("error", () => { void this.stop(); });
      await fs.promises.chmod(directory.resolve("host.sock"), 0o600);
      const socket = await lstatViewerSocket(directory.resolve("host.sock"));
      if (socket === undefined || !socket.isSocket()) throw new Error("Viewer socket unavailable");
      this.host = {
        sessionId: this.record.sessionId, launchId: this.record.launchId, version: this.version,
        pid: this.record.hostPid, startTicks: this.record.hostStartTicks,
        viewerPid: this.record.viewerPid, viewerStartTicks: this.record.viewerStartTicks,
        socket: path.join(sessionViewerDir(this.record.sessionId, this.env), "host.sock"),
        ...viewerSocketIdentity(socket),
      };
      await writeViewerPrivateFile(directory, "host.json", `${JSON.stringify(this.host)}\n`);
    });
  }

  private endSession(): void {
    this.ended = true;
    this.send({ cmd: "sessionEnded" });
    this.requests.beginClose();
    void this.control.end("session-ended", true).then(() => this.requests.close()).catch(() => { void this.stop(); });
  }

  private monitorSession(): void {
    let polling = false;
    let pending = false;
    const check = (): void => {
      if (this.ended || this.stopped) return;
      if (polling) { pending = true; return; }
      polling = true;
      const read = (): ReturnType<typeof getSession> => getSession(this.record.sessionId, this.env);
      void withSessionVncLock(this.record.sessionId, this.env, read, { signal: this.sessionMonitor.signal }).catch(read).then((current) => {
        if (!this.stopped && current?.status !== "running") { this.endSession(); return; }
        if (!this.stopped) this.syncTitle(current?.title);
      }).catch(() => {}).finally(() => {
        polling = false;
        if (pending && !this.ended && !this.stopped) { pending = false; check(); }
      });
    };
    const sessionFile = `${this.record.sessionId}.json`;
    const schedule = (filename: string | Buffer | null): void => {
      if (this.ended || this.stopped) return;
      const name = filename === null ? null : String(filename);
      if (name !== null && name !== sessionFile) return;
      if (this.sessionWatchDebounce !== undefined) return;
      this.sessionWatchDebounce = setTimeout(() => {
        this.sessionWatchDebounce = undefined;
        check();
      }, SESSION_WATCH_DEBOUNCE_MS);
      this.sessionWatchDebounce.unref();
    };
    const startPoll = (ms: number): void => {
      if (this.timer !== undefined) clearInterval(this.timer);
      if (this.ended || this.stopped) return;
      this.timer = setInterval(check, ms);
      this.timer.unref();
    };
    try {
      const watchDir = path.dirname(sessionDataDir(this.record.sessionId, this.env));
      this.sessionWatcher = fs.watch(watchDir, { persistent: false }, (_event, filename) => schedule(filename));
      this.sessionWatcher.on("error", () => {
        this.sessionWatcher?.close();
        this.sessionWatcher = undefined;
        startPoll(SESSION_UNWATCHED_POLL_MS);
      });
    } catch {
      this.sessionWatcher = undefined;
    }
    startPoll(this.sessionWatcher === undefined ? SESSION_UNWATCHED_POLL_MS : SESSION_FALLBACK_POLL_MS);
    check();
  }

  private stop(): Promise<void> {
    return this.stopping ??= (async () => {
      this.stopped = true;
      this.requests.beginClose();
      this.sessionMonitor.abort();
      this.sessionWatcher?.close();
      this.sessionWatcher = undefined;
      if (this.sessionWatchDebounce !== undefined) clearTimeout(this.sessionWatchDebounce);
      if (this.timer !== undefined) clearInterval(this.timer);
      this.unwatchStack?.();
      this.clearPendingGroupShow();
      if (this.hoverTimer !== undefined) clearTimeout(this.hoverTimer);
      await this.stack?.leave().catch(() => {});
      await this.control.end("stopping", true).catch(() => { if (!this.exited) this.child.kill("SIGKILL"); });
      this.requests.close();
      this.send({ cmd: "status", code: "stopping" });
      this.send({ cmd: "shutdown" });
      await Promise.race([this.exit, sleep(300)]);
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (this.exited) break;
        // The owned child and exit listener prevent PID reuse during signaling.
        this.child.kill(signal);
        await Promise.race([this.exit, sleep(700)]);
      }
      for (const socket of this.sockets) socket.destroy();
      if (this.server?.listening) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    })();
  }

  async run(): Promise<number> {
    try {
      await writeViewerLaunchRecord(this.record, this.env);
      readViewerLines(this.child.stdout, (message) => this.event(message), () => {
        this.readyReject(new Error("Invalid native viewer protocol frame")); void this.stop();
      });
      void this.exit.then(() => this.readyReject(new Error("Native viewer exited before readiness")));
      const startupControl = this.options.control === true ? this.control.take(true) : undefined;
      // Handle failure while readiness is pending, then surface it after readiness.
      const startupResult = startupControl?.then(() => undefined, (error: unknown) => error);
      await this.ready;
      const startupError = await startupResult;
      if (startupError !== undefined) { console.error("Native viewer could not take control"); return 1; }
      const hyprland = this.record.hyprland;
      if (hyprland !== undefined) {
        const client = await waitForViewerWindow(hyprland, hyprland.classPattern, this.record.viewerPid, { stopped: () => this.exited || this.stopped });
        await disableViewerRule(hyprland, hyprland.ruleName);
        if (client !== undefined && !this.exited && !this.stopped) await this.joinStack(client);
      }
      if (this.exited || this.stopped) throw new Error("Native viewer stopped during startup");
      await this.listen();
      this.control.viewerReady();
      this.monitorSession();
      await this.exit;
      return this.child.exitCode === 0 || this.stopped ? 0 : 1;
    } finally {
      await this.stop();
      process.off("SIGTERM", this.onSignal);
      process.off("SIGINT", this.onSignal);
    }
  }
}

export interface NativeHostOptions {
  session: string; binary: string; viewerVersion: string; control?: boolean;
  /** Test hooks use real isolated displays without spawning a CLI watchdog. */
  _takeoverOptions?: StartHumanTakeoverOptions;
  _spawnWatchdog?: SpawnWatchdogFn;
}
export async function runNativeViewerHost(options: NativeHostOptions): Promise<number> {
  const env = process.env;
  const session = await getSession(options.session, env);
  const desktop = session?.desktop;
  const target = desktop === undefined ? undefined : await verifyOwnedDisplayTarget(options.session, desktop.display, env);
  if (session?.status !== "running" || desktop === undefined || target === undefined || !path.isAbsolute(options.binary)) {
    throw new Error("Native viewer requires a verified running desktop");
  }
  const hostIdentity = readProcessIdentity(process.pid);
  if (hostIdentity === undefined) throw new Error("Viewer host identity unavailable");
  const { launchId } = await prepareViewerLaunch(options.session, env);
  const sizes = viewerWindowSizes(desktop);
  sizes.expanded.height += 32;
  let hyprland: NativeViewerLaunchRecord["hyprland"];
  const ctx = await detectHyprland(env);
  const ruleName = hyprlandRuleName(launchId);
  const classPattern = viewerClassPattern(launchId, "native");
  if (ctx !== undefined) {
    if (await installViewerRule(ctx, ruleName, classPattern, sizes.thumbnail)) hyprland = { ...ctx, ruleName, classPattern };
    else await disableViewerRule(ctx, ruleName);
  }
  const title = viewerTitle(session.title);
  try {
    const child = spawn(options.binary, [
      "--display", target.display, "--xvfb-pid", String(target.pid), "--xvfb-start-ticks", String(target.startTicks),
      "--width", String(sizes.expanded.width), "--height", String(sizes.expanded.height - 32),
      "--class", viewerWindowClass(launchId), "--thumbnail-width", "384", "--placement", hyprland === undefined ? "self" : "host",
      "--label", viewerLabel(options.session, session.projectDir),
      ...(title === "" ? [] : ["--title", title]),
    ], { env, shell: false, detached: false, stdio: ["pipe", "pipe", "pipe"] });
    await once(child, "spawn");
    const viewerIdentity = readProcessIdentity(child.pid!);
    if (viewerIdentity === undefined) { child.kill("SIGKILL"); throw new Error("Viewer identity unavailable"); }
    return await new NativeHost(child, {
      kind: "native", sessionId: options.session, launchId, createdAt: new Date().toISOString(), binary: options.binary,
      hostPid: hostIdentity.pid, hostStartTicks: hostIdentity.startTicks,
      viewerPid: viewerIdentity.pid, viewerStartTicks: viewerIdentity.startTicks, ...viewerIdentity, ...sizes, hyprland,
    }, options.viewerVersion, env, options, { xvfb: { pid: target.pid, startTicks: target.startTicks }, title }).run();
  } finally {
    if (hyprland !== undefined) {
      await disableViewerRule(hyprland, ruleName);
      await disableViewerOpacityRule(hyprland, ruleName);
    }
  }
}
