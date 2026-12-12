/**
 * The flags of this runtime that a child of `process.execPath` must get too.
 * Under Bun these are the flags of the standalone launcher, which keep a
 * project's `.env` and `bunfig.toml` out of the child. Node.js gets none, so
 * a test runner's own flags never reach a child.
 */
export function runtimeExecArgs(): string[] {
  if (process.versions.bun === undefined) {
    return [];
  }
  // Only these flags: `process.execArgv` of an `-e` child also holds its script.
  return process.execArgv.filter(
    (arg) => arg === "--no-env-file" || arg === "--no-install" || arg.startsWith("--config="),
  );
}
