import net from "node:net";
import { afterAll, beforeAll } from "vitest";
import { MAX_CONSOLE_PORT, MIN_CONSOLE_PORT } from "../src/index.js";

/**
 * Android emulator tests must use valid console ports in [5554, 5682], which
 * are host-global. Real emulators on the host may occupy ports in this range
 * (#519), and concurrent Vitest runs or workers share the same host (#280, #293).
 *
 * All tests that probe host Android console ports serialize on one shared
 * abstract Unix socket (`auto-floor`), so an auto-allocating CLI/MCP worker
 * and a packages/android worker can never probe the same port pair at once.
 * Within that lock, `holdFreeConsoleWindow` scans top-down (5682 down to 5554)
 * for a contiguous block of even console ports whose `(port, port + 1)`
 * loopback TCP pairs are genuinely unbound on the host.
 */
const PORT_LOCK_WAIT_MS = 120_000;
const SHARED_CONSOLE_LOCK = "auto-floor";

export interface TestConsoleWindow {
  /** First auto-allocation even console port in the reserved block. */
  base: number;
  /** Reserved even port immediately below `base` when `reserveBelow` >= 1. */
  explicitPort: number;
  /** Contiguous `{ autoMin, max }` range for `startEmulator({ portRange })`. */
  range: { autoMin: number; max: number };
}

function tryLockName(name: string): Promise<net.Server | undefined> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(new Error(`cannot take the ${name} test port lock: ${error.code ?? error.message}`));
    });
    server.listen({ path: `\0pickforge-test-android-${name}-ports` }, () => resolve(server));
  });
}

async function acquireLockName(name: string): Promise<net.Server> {
  const deadline = Date.now() + PORT_LOCK_WAIT_MS;
  for (;;) {
    const lock = await tryLockName(name);
    if (lock !== undefined) return lock;
    if (Date.now() >= deadline) {
      throw new Error(`another run held the ${name} test ports for too long`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function isTcpPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

async function isConsolePairFree(port: number): Promise<boolean> {
  return (await isTcpPortFree(port)) && (await isTcpPortFree(port + 1));
}

async function isBlockFree(startPort: number, totalSlots: number): Promise<boolean> {
  for (let i = 0; i < totalSlots; i += 1) {
    if (!(await isConsolePairFree(startPort + i * 2))) return false;
  }
  return true;
}

async function findFreeWindowStart(totalSlots: number): Promise<number> {
  const maxStart = MAX_CONSOLE_PORT - (totalSlots - 1) * 2;
  for (let start = maxStart; start >= MIN_CONSOLE_PORT; start -= 2) {
    if (await isBlockFree(start, totalSlots)) return start;
  }
  throw new Error(
    `could not find ${totalSlots} contiguous free Android console ports in ${MIN_CONSOLE_PORT}-${MAX_CONSOLE_PORT}`,
  );
}

/**
 * Hold the shared host-wide console-port lock and dynamically claim a
 * contiguous block of unbound even console ports in `beforeAll`, releasing the
 * lock in `afterAll` (and immediately on any setup error).
 */
export function holdFreeConsoleWindow(
  slots: number,
  opts: { reserveBelow?: number } = {},
): TestConsoleWindow {
  const below = opts.reserveBelow ?? 0;
  const totalSlots = slots + below;
  const window: TestConsoleWindow = {
    base: 0,
    explicitPort: 0,
    range: { autoMin: 0, max: 0 },
  };
  let lock: net.Server | undefined;

  beforeAll(async () => {
    const held = await acquireLockName(SHARED_CONSOLE_LOCK);
    let claimed = false;
    try {
      const startPort = await findFreeWindowStart(totalSlots);
      const base = startPort + below * 2;
      window.base = base;
      window.explicitPort = base - 2;
      window.range = { autoMin: base, max: base + (slots - 1) * 2 };
      lock = held;
      claimed = true;
    } finally {
      if (!claimed) await closeServer(held);
    }
  }, PORT_LOCK_WAIT_MS + 5_000);

  afterAll(async () => {
    const held = lock;
    lock = undefined;
    if (held !== undefined) await closeServer(held);
  });

  return window;
}

/** Hold the named host-wide port lock from beforeAll until afterAll. */
export function holdTestPortLock(name: string): void {
  let lock: net.Server | undefined;
  beforeAll(async () => {
    lock = await acquireLockName(name);
  }, PORT_LOCK_WAIT_MS + 5_000);
  afterAll(async () => {
    const held = lock;
    lock = undefined;
    if (held !== undefined) await closeServer(held);
  });
}
