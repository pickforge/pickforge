import fs from "node:fs";
import path from "node:path";
import { pickforgeHome, type EnvLike } from "@pickforge/lab-core";
import { z } from "zod";
import { leftBehind, lock } from "./lock.js";
import { isNewer, latestRelease, type Fetch } from "./release.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTICE_TIMEOUT_MS = 3_000;
const STATE_FILE = "update-check.json";
/** Any value of this variable turns the lookup and the notice off. */
export const NO_CHECK_VAR = "PICKFORGE_NO_UPDATE_CHECK";

const stateSchema = z.object({
  /** When the last lookup started, in Unix milliseconds. */
  checkedAt: z.number(),
  /** The newer version that the last lookup found. */
  latest: z.string().optional(),
  /** When the last notice was written. */
  noticedAt: z.number(),
  /** Whether the last lookup got no answer, or one that it could not trust. */
  failed: z.boolean(),
});
type State = z.infer<typeof stateSchema>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

/** No lookup and no notice in CI, or when the user turned them off. */
export function checksEnabled(env: EnvLike): boolean {
  return !isSet(env.CI) && !isSet(env[NO_CHECK_VAR]);
}

function statePath(env: EnvLike): string {
  return path.join(pickforgeHome(env), STATE_FILE);
}

function read(env: EnvLike): State {
  try {
    return stateSchema.parse(JSON.parse(fs.readFileSync(statePath(env), "utf8")));
  } catch {
    return { checkedAt: 0, noticedAt: 0, failed: false };
  }
}

/** Writes the state. `false` when the state home is missing or read-only. */
function write(env: EnvLike, state: State): boolean {
  const file = statePath(env);
  const staging = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(staging, `${JSON.stringify(state)}\n`);
    fs.renameSync(staging, file);
    return true;
  } catch {
    try {
      fs.rmSync(staging, { force: true });
    } catch {
      // A state home that cannot be read has no staging file to remove.
    }
    return false;
  }
}

/**
 * Reads the state, lets `edit` change it, and writes it. A lock makes that one
 * step for all processes. `undefined` when `edit` returns it, when another
 * process has the lock, and when the state home is missing or read-only.
 */
function change<T>(env: EnvLike, edit: (state: State) => T | undefined): T | undefined {
  let unlock: () => void;
  try {
    unlock = lock(`${statePath(env)}.lock`);
  } catch {
    return undefined;
  }
  try {
    const state = read(env);
    const result = edit(state);
    return result !== undefined && write(env, state) ? result : undefined;
  } finally {
    unlock();
  }
}

/**
 * `change` for a write that must not get lost. Another command holds the lock
 * for a moment only, so this tries a few times.
 */
function record(env: EnvLike, edit: (state: State) => void): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const done = change(env, (state) => {
      edit(state);
      return true;
    });
    if (done === true) {
      return;
    }
    Atomics.wait(pause, 0, 0, 5);
  }
}

/** A day passed since `then`, or the clock moved back. */
function dayPassed(now: number, then: number): boolean {
  return now - then >= DAY_MS || now < then;
}

function available(latest: string, current: string): string {
  return `pickforge ${latest} is available (this is ${current}); run 'pickforge-lab update'`;
}

export interface NoticeDeps {
  fetch: Fetch;
  publicKey: string;
  current: string;
  env: EnvLike;
  /** The time in Unix milliseconds. It is read again after the lookup. */
  now: () => number;
  /** Whether this is a global install that `pickforge-lab update` can update. */
  installed: boolean;
  /** Writes one notice line. */
  note: (line: string) => void;
}

/**
 * Runs after a command. At most once in 24 hours it looks for a newer release,
 * and at most once in 24 hours it writes one notice. Of commands that run at
 * the same moment, one does each. It never throws and never creates the state
 * home: without a writable state file it does nothing.
 */
export async function afterCommand(deps: NoticeDeps): Promise<void> {
  try {
    if (deps.installed && checksEnabled(deps.env)) {
      await look(deps);
      tell(deps);
    }
  } catch {
    // A notice never fails the command that it follows.
  }
}

/** Asks for the latest release when no command did in the last 24 hours. */
async function look(deps: NoticeDeps): Promise<void> {
  // Most commands stop at this read, without the lock.
  if (!dayPassed(deps.now(), read(deps.env).checkedAt)) {
    return;
  }
  // The command that writes the time is the one that asks.
  const mine = change(deps.env, (state) => {
    const now = deps.now();
    if (!dayPassed(now, state.checkedAt)) {
      return undefined;
    }
    state.checkedAt = now;
    return true;
  });
  if (mine !== true) {
    return;
  }
  let latest: string | undefined;
  let failed = false;
  try {
    const release = await latestRelease(deps.fetch, deps.publicKey, NOTICE_TIMEOUT_MS);
    latest = isNewer(release.version, deps.current) ? release.version : undefined;
  } catch {
    failed = true;
  }
  record(deps.env, (state) => {
    state.failed = failed;
    if (!failed) {
      state.latest = latest;
    }
  });
}

/** Writes the notice when a newer release is known and no command told in the last 24 hours. */
function tell(deps: NoticeDeps): void {
  // The time is read with the state, so a notice of a command that ran a
  // moment ago does not look like a clock that moved back.
  const owed = (state: State, now: number): string | undefined =>
    state.latest !== undefined &&
    isNewer(state.latest, deps.current) &&
    dayPassed(now, state.noticedAt)
      ? state.latest
      : undefined;
  if (owed(read(deps.env), deps.now()) === undefined) {
    return;
  }
  const latest = change(deps.env, (state) => {
    const now = deps.now();
    const version = owed(state, now);
    if (version !== undefined) {
      state.noticedAt = now;
    }
    return version;
  });
  if (latest !== undefined) {
    deps.note(available(latest, deps.current));
  }
}

/**
 * Records the answer of `pickforge-lab update`, so the next commands neither
 * ask again nor repeat on that day what the user just read.
 */
export function remember(env: EnvLike, now: number, latest: string | undefined): void {
  try {
    record(env, (state) => {
      Object.assign(state, { checkedAt: now, latest, noticedAt: latest === undefined ? 0 : now, failed: false });
    });
  } catch {
    // The update itself is done; its record is not worth an error.
  }
}

/** What the last lookup found, for `doctor`. It makes no request. */
export function updateStatus(env: EnvLike, current: string, installed: boolean): string {
  if (!installed) {
    return "checks are off (this is not a global install)";
  }
  if (!checksEnabled(env)) {
    return `checks are off (CI or ${NO_CHECK_VAR} is set)`;
  }
  const stuck = leftBehind(`${statePath(env)}.lock`);
  if (stuck !== undefined) {
    return `checks are stopped: a command that ended left ${stuck}; remove that file`;
  }
  const state = read(env);
  if (state.latest !== undefined && isNewer(state.latest, current)) {
    return available(state.latest, current);
  }
  if (state.checkedAt === 0) {
    return "not checked yet";
  }
  return state.failed ? "the last check failed" : "up to date at the last check";
}
