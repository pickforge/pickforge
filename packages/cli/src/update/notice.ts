import fs from "node:fs";
import path from "node:path";
import { pickforgeHome, readPickforgeEnv, type EnvLike } from "@pickforge/lab-core";
import { z } from "zod";
import { leftBehind, lock } from "./lock.js";
import { isNewer, latestRelease, type Fetch } from "./release.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTICE_TIMEOUT_MS = 3_000;
/** A lookup that stored no answer for this long is over: its command stopped or lost the state lock. */
const LOST_LOOKUP_MS = 60_000;
const STATE_FILE = "update-check.json";
/** Any value of this variable (or BRONTES_NO_UPDATE_CHECK) turns the lookup and the notice off. */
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
  /** A lookup started at `checkedAt` and its answer is not stored yet. */
  pending: z.boolean().optional(),
});
type State = z.infer<typeof stateSchema>;

function isSet(value: string | undefined): boolean {
  return value !== undefined && value !== "";
}

/**
 * Why there is no lookup and no notice: in CI, when the user turned them off,
 * and when Node.js uses a proxy from the environment. The lookup cannot use
 * that proxy and keep its time limit; `pickforge-lab update` does use it.
 */
function offReason(env: EnvLike): string | undefined {
  if (isSet(env.CI) || isSet(readPickforgeEnv(env, "NO_UPDATE_CHECK"))) {
    return `CI or ${NO_CHECK_VAR} is set`;
  }
  if (env.NODE_USE_ENV_PROXY === "1" && (isSet(env.HTTPS_PROXY) || isSet(env.https_proxy))) {
    return "Node.js uses a proxy from the environment";
  }
  return undefined;
}

export function checksEnabled(env: EnvLike): boolean {
  return offReason(env) === undefined;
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

/** A lookup is due: none started in the last 24 hours, or the last one stored no answer. */
function due(state: State, now: number): boolean {
  return (
    dayPassed(now, state.checkedAt) ||
    (state.pending === true && now - state.checkedAt >= LOST_LOOKUP_MS)
  );
}

/** Asks for the latest release when a lookup is due. */
async function look(deps: NoticeDeps): Promise<void> {
  // Most commands stop at this read, without the lock.
  if (!due(read(deps.env), deps.now())) {
    return;
  }
  // The command that writes the time is the one that asks.
  const mine = change(deps.env, (state) => {
    const now = deps.now();
    if (!due(state, now)) {
      return undefined;
    }
    state.checkedAt = now;
    state.pending = true;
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
  // When another command holds the state now, `pending` stays, and a later
  // command asks again.
  change(deps.env, (state) => {
    state.failed = failed;
    state.pending = false;
    if (!failed) {
      state.latest = latest;
    }
    return true;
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
    change(env, (state) => {
      Object.assign(state, {
        checkedAt: now,
        latest,
        noticedAt: latest === undefined ? 0 : now,
        failed: false,
        pending: false,
      });
      return true;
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
  const off = offReason(env);
  if (off !== undefined) {
    return `checks are off (${off})`;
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
  if (state.pending === true) {
    return "the last check did not finish";
  }
  return state.failed ? "the last check failed" : "up to date at the last check";
}
