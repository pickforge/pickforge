// @ts-check
/**
 * Pipe-gated launcher for writable x11vnc (#369).
 *
 * Spawned detached as its own process-group leader with stdin as a pipe and
 * stdout/stderr redirected to the x11vnc log file. It blocks waiting for the
 * caller to write "go\n" on stdin AFTER the caller has durably recorded this
 * process's `(pid, startTimeTicks, port)` in `human.lease.json`.
 *
 * - If the caller dies (e.g. SIGKILL) or aborts before writing "go\n", stdin
 *   reaches EOF and this process exits 0 without ever spawning x11vnc.
 * - Once "go\n" arrives, it spawns x11vnc in the same process group (not
 *   detached), forwards SIGTERM/SIGINT, and exits with x11vnc's exit status.
 *   Stopping `-pid` (verified group shutdown) stops both gate and x11vnc.
 *
 * argv: <vnc binary> [vnc args...]
 */
import { spawn } from "node:child_process";

const [binary, ...args] = process.argv.slice(2);
if (!binary) process.exit(127);

let buf = "";
let launched = false;
/** @type {import("node:child_process").ChildProcess | undefined} */
let child;

function launch() {
  if (launched) return;
  launched = true;
  process.stdin.destroy();
  child = spawn(binary, args, {
    env: process.env,
    shell: false,
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.once("error", (err) => {
    console.error("Failed to launch x11vnc:", err.message);
    process.exit(127);
  });
  child.once("exit", (code, signal) => {
    if (signal !== null) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

for (const sig of /** @type {const} */ (["SIGTERM", "SIGINT"])) {
  process.on(sig, () => {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(sig);
      } catch {
        // Child already exited.
      }
      return;
    }
    process.exit(0);
  });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("go\n")) launch();
});
process.stdin.once("end", () => {
  if (!launched) process.exit(0);
});
process.stdin.once("error", () => {
  if (!launched) process.exit(0);
});
