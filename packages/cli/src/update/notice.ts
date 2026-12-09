import fs from "node:fs";
import path from "node:path";
import { pickforgeHome, type EnvLike } from "@pickforge/lab-core";
import { z } from "zod";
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
  now: number;
  /** Whether this is a global install that `pickforge-lab update` can update. */
  installed: boolean;
  /** Writes one notice line. */
  note: (line: string) => void;
}

/**
 * Runs after a command. At most once in 24 hours it looks for a newer release,
 * and at most once in 24 hours it writes one notice. It never throws and never
 * creates the state home: without a writable state file it does nothing.
 */
export async function afterCommand(deps: NoticeDeps): Promise<void> {
  try {
    await lookAndTell(deps);
  } catch {
    // A notice never fails the command that it follows.
  }
}

async function lookAndTell(deps: NoticeDeps): Promise<void> {
  if (!deps.installed || !checksEnabled(deps.env)) {
    return;
  }
  const state = read(deps.env);
  if (dayPassed(deps.now, state.checkedAt)) {
    // The time is written before the request, so commands that run at the
    // same moment see it and do not ask again.
    state.checkedAt = deps.now;
    if (!write(deps.env, state)) {
      return;
    }
    try {
      const release = await latestRelease(deps.fetch, deps.publicKey, NOTICE_TIMEOUT_MS);
      state.latest = isNewer(release.version, deps.current) ? release.version : undefined;
      state.failed = false;
    } catch {
      state.failed = true;
    }
    // Another command can have told the user while this one waited.
    state.noticedAt = read(deps.env).noticedAt;
    write(deps.env, state);
  }
  if (
    state.latest !== undefined &&
    isNewer(state.latest, deps.current) &&
    dayPassed(deps.now, state.noticedAt)
  ) {
    state.noticedAt = deps.now;
    if (write(deps.env, state)) {
      deps.note(available(state.latest, deps.current));
    }
  }
}

/**
 * Records the answer of `pickforge-lab update`, so the next commands neither
 * ask again nor repeat on that day what the user just read.
 */
export function remember(env: EnvLike, now: number, latest: string | undefined): void {
  write(env, { checkedAt: now, latest, noticedAt: latest === undefined ? 0 : now, failed: false });
}

/** What the last lookup found, for `doctor`. It makes no request. */
export function updateStatus(env: EnvLike, current: string, installed: boolean): string {
  if (!installed) {
    return "checks are off (this is not a global install)";
  }
  if (!checksEnabled(env)) {
    return `checks are off (CI or ${NO_CHECK_VAR} is set)`;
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
