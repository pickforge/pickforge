import fs from "node:fs";
import path from "node:path";

/** Another process holds the lock. */
export class LockBusy extends Error {}

function alive(pid: number | undefined): boolean {
  if (pid === undefined) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The process that holds a lock, or `undefined` when no lock is there. */
function holder(file: string): number | undefined {
  try {
    const pid = Number(fs.readlinkSync(file));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Makes `file` a symbolic link to the id of this process. That is one call,
 * so a lock never exists without its holder. `false` when `file` exists.
 */
function claim(file: string): boolean {
  try {
    fs.symlinkSync(String(process.pid), file);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    throw new Error(
      `cannot write to ${path.dirname(file)} (${code ?? String(error)}); ` +
        "it belongs to another user or is read-only",
    );
  }
}

/** Removes a lock that this process holds. */
function free(file: string): void {
  if (holder(file) === process.pid) {
    fs.rmSync(file, { force: true });
  }
}

/** A process holds the breaker for a moment only. One that is this old was left. */
const BREAKER_AGE_MS = 10_000;

/**
 * The breaker of `file` when a process that is gone left it. No process
 * removes it, so the lock stays shut until a person does. The age counts too,
 * because another program can have the process id by now.
 */
export function leftBehind(file: string): string | undefined {
  const breaker = `${file}.break`;
  try {
    const old = Date.now() - fs.lstatSync(breaker).mtimeMs >= BREAKER_AGE_MS;
    return old || !alive(holder(breaker)) ? breaker : undefined;
  } catch {
    // No breaker, or a folder that this user cannot read.
    return undefined;
  }
}

/**
 * Takes the lock `file` and returns the function that frees it. It does not
 * wait: it throws `LockBusy` when another process holds the lock. A lock
 * whose process is gone is replaced. A process takes or replaces the lock
 * only while it holds a second lock, the breaker. So the look at the holder
 * and the change are one step, and two processes cannot both get the lock.
 */
export function lock(file: string): () => void {
  const breaker = `${file}.break`;
  if (claim(breaker)) {
    try {
      if (!alive(holder(file))) {
        fs.rmSync(file, { force: true });
        if (claim(file)) {
          return () => free(file);
        }
      }
    } finally {
      free(breaker);
    }
  }
  const pid = holder(file);
  throw new LockBusy(
    alive(pid)
      ? `process ${pid} holds ${file}; remove that file when the process is not Pickforge`
      : `a process takes ${file} now, or one stopped and left ${breaker}; ` +
          "remove that file when no Pickforge command runs",
  );
}
