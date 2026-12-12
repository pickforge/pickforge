import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DirHandle, processIdentityMatches } from "@pickforge/lab-core";
import { readViewerPrivateFile, writeViewerPrivateFile, VIEWER_LAUNCH_ID_PATTERN } from "@pickforge/lab-desktop-linux";
import { THUMBNAIL_MARGIN, type HyprlandContext, type Rect } from "./hyprland.js";

/**
 * Stack of collapsed native viewers on one monitor (pickforge/pickforge#497).
 *
 * Each viewer host owns one member file in a private directory per Hyprland
 * instance. There is no owner and no lock: every host reads the whole
 * directory and places only its own window with the pure {@link stackLayout},
 * so hosts that join at once converge on the same layout. A reader prunes the
 * file of a host that is gone.
 */

/** Each back card shows this much of its top: the viewer's thumbnail title strip. */
export const STACK_PEEK = 32;
/** A hover that starts this soon after the stack folded waits for the rest. */
export const FOLD_COOLDOWN_MS = 400;
/** A pointer leave folds the stack only after this delay. */
export const LEAVE_DEBOUNCE_MS = 250;
const WATCH_DEBOUNCE_MS = 10;
const WATCH_POLL_MS = 1_000;
const WATCH_FALLBACK_POLL_MS = 5_000;
const MEMBER_FILE = /^([0-9a-f]{32})\.json$/;
const SESSION_ID = /^(desk|andr|duo|brow)-[0-9a-f]{6,}$/;
const MEMBER_KEYS = ["launchId", "sessionId", "hostPid", "hostStartTicks", "monitor", "mode", "stackedAt", "hover", "width", "height"] as const;

export type StackMode = "thumbnail" | "away";

export interface StackMember {
  launchId: string;
  sessionId: string;
  hostPid: number;
  hostStartTicks: number;
  monitor: number;
  /** `away` while expanded or fullscreen: the card leaves the stack. */
  mode: StackMode;
  /** When the card last became the front card, as an ISO time. */
  stackedAt: string;
  hover: boolean;
  width: number;
  height: number;
}

export type StackContext = Pick<HyprlandContext, "xdgRuntimeDir" | "instance">;
export type StackUpdate = Partial<Pick<StackMember, "monitor" | "mode" | "stackedAt" | "hover" | "width" | "height">>;

/** `<XDG_RUNTIME_DIR>/pickforge/viewer-stack/<instance>`. */
export function stackDir(ctx: StackContext): string {
  return path.join(ctx.xdgRuntimeDir, "pickforge", "viewer-stack", ctx.instance);
}

function positive(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

const MEMBER_FIELDS: Record<(typeof MEMBER_KEYS)[number], (value: unknown) => boolean> = {
  launchId: (value) => typeof value === "string" && VIEWER_LAUNCH_ID_PATTERN.test(value),
  sessionId: (value) => typeof value === "string" && SESSION_ID.test(value),
  hostPid: positive,
  hostStartTicks: positive,
  monitor: (value) => Number.isSafeInteger(value) && (value as number) >= 0,
  mode: (value) => value === "thumbnail" || value === "away",
  stackedAt: (value) => typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value)),
  hover: (value) => typeof value === "boolean",
  width: windowLength,
  height: windowLength,
};

function windowLength(value: unknown): boolean {
  return positive(value) && (value as number) <= 32_767;
}

const REQUIRED_MEMBER_KEYS = ["launchId", "sessionId", "hostPid", "hostStartTicks", "monitor", "mode", "stackedAt", "hover", "width", "height"] as const;

/** Only allowlisted keys, all required keys present, each valid, for the file's own launch id. */
function validMember(value: unknown, launchId: string): value is StackMember {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const member = value as Record<string, unknown>;
  const keys = Object.keys(member);
  if (!keys.every((key) => (MEMBER_KEYS as readonly string[]).includes(key))) return false;
  if (!REQUIRED_MEMBER_KEYS.every((key) => keys.includes(key))) return false;
  return member.launchId === launchId && MEMBER_KEYS.every((key) => MEMBER_FIELDS[key](member[key]));
}

function assertPrivateDir(directory: DirHandle): void {
  const { stat } = directory;
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 || !stat.isDirectory()) {
    throw new Error("Unsafe viewer stack directory ownership or permissions");
  }
}

/**
 * Open the stack directory, creating each missing part with mode 0700. The
 * runtime directory must belong to this user, and every part below it must
 * be a private directory of this user, never a symlink.
 */
async function withStackDir<T>(ctx: StackContext, operation: (directory: DirHandle) => Promise<T>): Promise<T> {
  const handles: DirHandle[] = [];
  try {
    const runtime = await DirHandle.open(ctx.xdgRuntimeDir, { followFinal: true });
    handles.push(runtime);
    if (runtime.stat.uid !== process.getuid?.()) throw new Error("Wrong runtime directory owner");
    let directory = runtime;
    for (const name of ["pickforge", "viewer-stack", ctx.instance]) {
      directory = await directory.ensureChildDir(name, 0o700);
      handles.push(directory);
      assertPrivateDir(directory);
    }
    return await operation(directory);
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}

async function readMember(directory: DirHandle, name: string): Promise<StackMember | undefined> {
  const launchId = MEMBER_FILE.exec(name)?.[1];
  if (launchId === undefined || !VIEWER_LAUNCH_ID_PATTERN.test(launchId)) return undefined;
  let value: unknown;
  try {
    const text = await readViewerPrivateFile(directory, name);
    if (text === undefined) return undefined;
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!validMember(value, launchId)) return undefined;
  if (!processIdentityMatches({ pid: value.hostPid, startTicks: value.hostStartTicks })) {
    await directory.unlinkChild(name).catch(() => {});
    return undefined;
  }
  return value;
}

/** Live members of the stack. Invalid files are skipped and dead hosts' files removed. */
export async function readStack(ctx: StackContext): Promise<StackMember[]> {
  return withStackDir(ctx, async (directory) => {
    const members: StackMember[] = [];
    for (const name of await directory.readEntryNames()) {
      // Temporary files of an atomic write start with a dot.
      if (name.startsWith(".")) continue;
      const member = await readMember(directory, name);
      if (member !== undefined) members.push(member);
    }
    return members;
  });
}

/**
 * Call `onChange` after the stack directory changes. A 1 s poll also runs,
 * because a host that dies leaves its file unchanged and fs.watch can miss
 * events. Returns a function that stops watching.
 */
export function watchStack(ctx: StackContext, onChange: () => void): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const fire = (): void => {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; if (!stopped) onChange(); }, WATCH_DEBOUNCE_MS);
    timer.unref();
  };
  let poll: NodeJS.Timeout | undefined;
  const startPoll = (ms: number): void => {
    if (poll !== undefined) clearInterval(poll);
    if (stopped) return;
    poll = setInterval(fire, ms);
    poll.unref();
  };
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(stackDir(ctx), { persistent: false }, fire);
    watcher.on("error", () => {
      watcher?.close();
      watcher = undefined;
      startPoll(WATCH_POLL_MS);
    });
  } catch {
    watcher = undefined;
  }
  startPoll(watcher === undefined ? WATCH_POLL_MS : WATCH_FALLBACK_POLL_MS);
  return () => {
    stopped = true;
    watcher?.close();
    if (poll !== undefined) clearInterval(poll);
    if (timer !== undefined) clearTimeout(timer);
  };
}

const GROUP_FILE = (monitor: number): string => `group-${monitor}.json`;
const GROUP_LOCK_TIMEOUT_MS = 1_500;

export interface StackGroupState {
  epoch: number;
  hidden: boolean;
  key: string;
}

function validGroupState(value: unknown): value is StackGroupState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  if (!positive(g.epoch) || typeof g.hidden !== "boolean") return false;
  return typeof g.key === "string" && g.key.length > 0 && g.key.length <= 96;
}

async function readGroupFromDir(directory: DirHandle, monitor: number): Promise<StackGroupState | undefined> {
  const raw = await readViewerPrivateFile(directory, GROUP_FILE(monitor));
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return validGroupState(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function groupLockAddress(directory: DirHandle, monitor: number): string {
  const uid = process.getuid?.() ?? 0;
  const key = crypto
    .createHash("sha256")
    .update(`${uid}\0${directory.stat.dev}\0${directory.stat.ino}\0${monitor}`)
    .digest("hex")
    .slice(0, 32);
  return `\0pickforge-stack-group-${key}`;
}

async function tryBindGroupLock(address: string): Promise<net.Server | undefined> {
  return new Promise<net.Server | undefined>((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.unref();
    server.once("error", (error: NodeJS.ErrnoException) => {
      server.close();
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(error);
    });
    server.listen({ path: address }, () => resolve(server));
  });
}

/**
 * Serialize per-monitor group state updates using a kernel-managed Linux
 * abstract Unix domain socket bound to `(uid, dir.dev, dir.ino, monitor)`.
 * Process exit or crash releases ownership immediately in the kernel with no
 * stale lockfile or unlink race (#534).
 */
async function withMonitorGroupLock<T>(
  directory: DirHandle,
  monitor: number,
  operation: () => Promise<T>,
): Promise<T> {
  const address = groupLockAddress(directory, monitor);
  const deadline = Date.now() + GROUP_LOCK_TIMEOUT_MS;
  let server: net.Server | undefined;
  while (Date.now() < deadline) {
    server = await tryBindGroupLock(address);
    if (server !== undefined) break;
    await sleep(10);
  }
  if (server === undefined) {
    throw new Error(`Timed out acquiring stack group lock for monitor ${monitor}`);
  }
  try {
    return await operation();
  } finally {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
}

/** Read the persisted monitor-scoped group toggle state, if present and valid (#534). */
export async function readStackGroup(
  ctx: StackContext,
  monitor: number,
): Promise<StackGroupState | undefined> {
  if (!Number.isSafeInteger(monitor) || monitor < 0) return undefined;
  return withStackDir(ctx, (directory) => readGroupFromDir(directory, monitor));
}

export interface ExpectedGroupEpoch {
  epoch: number;
  key: string;
}

export function groupSupersedes(
  current: StackGroupState | undefined,
  expected: ExpectedGroupEpoch,
): boolean {
  if (current === undefined) return false;
  if (current.epoch !== expected.epoch) return current.epoch > expected.epoch;
  return current.key !== expected.key;
}

/**
 * Serialize and persist the next monitor-scoped group Hide/Show toggle (#534).
 * Per-monitor locking guarantees strictly monotonic epochs under concurrent toggles
 * and keeps each monitor's group state isolated from other monitors. When `expected`
 * is provided, returns `undefined` instead of overwriting a newer group epoch.
 */
export function publishStackGroup(
  ctx: StackContext,
  monitor: number,
  launchId: string,
  hidden: boolean,
): Promise<StackGroupState>;
export function publishStackGroup(
  ctx: StackContext,
  monitor: number,
  launchId: string,
  hidden: boolean,
  expected: ExpectedGroupEpoch,
): Promise<StackGroupState | undefined>;
export async function publishStackGroup(
  ctx: StackContext,
  monitor: number,
  launchId: string,
  hidden: boolean,
  expected?: ExpectedGroupEpoch,
): Promise<StackGroupState | undefined> {
  if (!Number.isSafeInteger(monitor) || monitor < 0) throw new Error("Invalid monitor id");
  if (!VIEWER_LAUNCH_ID_PATTERN.test(launchId)) throw new Error("Invalid launch id");
  return withStackDir(ctx, (directory) =>
    withMonitorGroupLock(directory, monitor, async () => {
      const current = await readGroupFromDir(directory, monitor);
      if (expected !== undefined && groupSupersedes(current, expected)) {
        return undefined;
      }
      const epoch = (current?.epoch ?? 0) + 1;
      const next: StackGroupState = { epoch, hidden, key: `${epoch}:${launchId}` };
      await writeViewerPrivateFile(directory, GROUP_FILE(monitor), `${JSON.stringify(next)}\n`);
      return next;
    }),
  );
}

/** One host's member file. Writes are serialized, and nothing is written after leave. */
export class StackMembership {
  private member?: StackMember;
  private left = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: StackContext) {}

  get current(): StackMember | undefined {
    return this.member;
  }

  join(member: StackMember): Promise<void> {
    if (!VIEWER_LAUNCH_ID_PATTERN.test(member.launchId)) return Promise.reject(new Error("Invalid launch id"));
    this.member = { ...member };
    return this.chain(async () => {
      await withStackDir(this.ctx, (directory) =>
        withMonitorGroupLock(directory, member.monitor, async () => {
          const existing = await readStack(this.ctx).catch(() => []);
          if (!existing.some((entry) => entry.monitor === member.monitor && entry.launchId !== member.launchId)) {
            await directory.unlinkChild(GROUP_FILE(member.monitor)).catch(() => {});
          }
          await this.writeMemberFileInDir(directory);
        }),
      );
    });
  }

  update(patch: StackUpdate): Promise<void> {
    if (this.member === undefined || this.left) return Promise.resolve();
    this.member = { ...this.member, ...patch };
    return this.write();
  }

  leave(): Promise<void> {
    if (this.left) return this.writes;
    this.left = true;
    const member = this.member;
    if (member === undefined) return this.writes;
    return this.chain(() =>
      withStackDir(this.ctx, (directory) =>
        withMonitorGroupLock(directory, member.monitor, async () => {
          await directory.unlinkChild(`${member.launchId}.json`);
          const remaining = await readStack(this.ctx).catch(() => []);
          if (!remaining.some((entry) => entry.monitor === member.monitor)) {
            await directory.unlinkChild(GROUP_FILE(member.monitor)).catch(() => {});
          }
        }),
      ),
    );
  }

  read(): Promise<StackMember[]> {
    return readStack(this.ctx);
  }

  readGroup(monitor: number): Promise<StackGroupState | undefined> {
    return readStackGroup(this.ctx, monitor);
  }

  publishGroup(
    monitor: number,
    hidden: boolean,
    expected?: ExpectedGroupEpoch,
  ): Promise<StackGroupState | undefined> {
    const member = this.member;
    if (member === undefined || this.left) return Promise.resolve(undefined);
    return expected === undefined
      ? publishStackGroup(this.ctx, monitor, member.launchId, hidden)
      : publishStackGroup(this.ctx, monitor, member.launchId, hidden, expected);
  }

  watch(onChange: () => void): () => void {
    return watchStack(this.ctx, onChange);
  }

  private async writeMemberFileInDir(directory: DirHandle): Promise<void> {
    const member = this.member;
    if (member === undefined || this.left) return;
    // Only the allowlisted keys reach the file, in a fixed order.
    const body = Object.fromEntries(
      MEMBER_KEYS.filter((key) => member[key] !== undefined).map((key) => [key, member[key]]),
    );
    await writeViewerPrivateFile(directory, `${member.launchId}.json`, `${JSON.stringify(body)}\n`);
  }

  private write(): Promise<void> {
    return this.chain(() => withStackDir(this.ctx, (directory) => this.writeMemberFileInDir(directory)));
  }

  private chain(operation: () => Promise<void>): Promise<void> {
    const next = this.writes.then(operation);
    this.writes = next.catch(() => {});
    return next;
  }
}

function frontFirst(a: StackMember, b: StackMember): number {
  const time = Date.parse(b.stackedAt) - Date.parse(a.stackedAt);
  if (time !== 0) return time;
  return a.launchId < b.launchId ? -1 : a.launchId > b.launchId ? 1 : 0;
}

/** Collapsed members on the monitor of `self`, front card first. */
export function stackCards(members: readonly StackMember[], self: StackMember): StackMember[] {
  return members.filter((member) => member.monitor === self.monitor && member.mode === "thumbnail").sort(frontFirst);
}

/** Whether the stack on the monitor of `self` is fanned out. */
export function stackFanned(members: readonly StackMember[], self: StackMember): boolean {
  return stackCards(members, self).some((member) => member.hover);
}

function collapsedTops(cards: readonly StackMember[], top0: number): number[] {
  const bottom = top0 + cards[0]!.height;
  const tops = [top0];
  for (let k = 1; k < cards.length; k++) tops.push(Math.min(tops[k - 1]! - STACK_PEEK, bottom - cards[k]!.height));
  return tops;
}

function fannedTops(cards: readonly StackMember[], top0: number, area: Rect): number[] {
  const tops = [top0];
  for (let k = 1; k < cards.length; k++) tops.push(tops[k - 1]! - cards[k]!.height);
  if (tops.at(-1)! >= area.y + THUMBNAIL_MARGIN) return tops;
  const spacing = Math.max(STACK_PEEK, Math.floor((top0 - area.y - THUMBNAIL_MARGIN) / (cards.length - 1)));
  for (let k = 1; k < cards.length; k++) tops[k] = tops[k - 1]! - Math.min(spacing, cards[k]!.height);
  return tops;
}

/**
 * Where this host's card goes, or undefined when it is not in the stack.
 *
 * The front card sits in the thumbnail corner of `area`. Collapsed, each back
 * card sits {@link STACK_PEEK} higher than the card in front, so only its
 * title strip shows, and never ends below the front card. Fanned, each card
 * sits right above the card in front, without a gap; when that runs past the
 * top margin, the cards share the space, at least {@link STACK_PEEK} apart,
 * and a step never exceeds the card's height. No fanned card sits lower than
 * its collapsed place. So the fanned cards cover every collapsed strip, and a
 * pointer on a strip stays on the stack. The front card never moves. Cards
 * align to the right margin.
 */
export function stackLayout(members: readonly StackMember[], selfLaunchId: string, area: Rect): Rect | undefined {
  const self = members.find((member) => member.launchId === selfLaunchId);
  if (self === undefined || self.mode !== "thumbnail") return undefined;
  const cards = stackCards(members, self);
  const index = cards.indexOf(self);
  const top0 = area.y + area.height - cards[0]!.height - THUMBNAIL_MARGIN;
  const collapsed = collapsedTops(cards, top0);
  const tops = stackFanned(members, self) ? fannedTops(cards, top0, area).map((top, k) => Math.min(top, collapsed[k]!)) : collapsed;
  return { x: area.x + area.width - self.width - THUMBNAIL_MARGIN, y: tops[index]!, width: self.width, height: self.height };
}
