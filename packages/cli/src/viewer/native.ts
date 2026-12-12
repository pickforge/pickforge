import { createRequire } from "node:module";
import { runCommand, type EnvLike } from "@pickforge/lab-core";
import type { ViewerLauncher } from "@pickforge/lab-mcp-server";
import { findOnPath, startNativeViewerHost } from "@pickforge/lab-desktop-linux";
import { hasGraphicalSession } from "./launch.js";

const require = createRequire(import.meta.url);
export const nativeViewerVersion = (() => {
  try { return (require("../package.json") as { version: string }).version; }
  catch { return (require("../../package.json") as { version: string }).version; }
})();

/**
 * Host/viewer protocol version checked alongside {@link nativeViewerVersion} so
 * a source CLI build never accepts an older installed release binary with the
 * same package version (#491). Must match `PROTOCOL_VERSION` in
 * `crates/pickforge-viewer/src/protocol.rs`.
 */
export const nativeViewerProtocolVersion = 3;

/** Run one bounded probe against a candidate `pickforge-viewer` binary. */
async function probeMatches(
  binary: string,
  flag: "--version" | "--protocol-version",
  expected: string,
  env: EnvLike,
): Promise<boolean> {
  const result = await runCommand(binary, [flag], {
    env,
    cleanEnv: true,
    timeoutMs: 2_000,
    maxOutputBytes: 1024,
  });
  return result.ok && !result.stdoutTruncated && result.stdout.trim() === expected;
}

/** A mismatched standalone binary is unavailable, just like an npm-only install. */
export async function detectNativeViewer(env: EnvLike = process.env): Promise<string | null> {
  if (!hasGraphicalSession(env)) return null;
  const binary = findOnPath("pickforge-viewer", env);
  if (binary === null) return null;
  try {
    const versionOk = await probeMatches(binary, "--version", `pickforge-viewer ${nativeViewerVersion}`, env);
    const protocolOk = versionOk
      && await probeMatches(binary, "--protocol-version", `pickforge-viewer-protocol ${nativeViewerProtocolVersion}`, env);
    if (protocolOk) return binary;
  } catch { /* Use the existing browser fallback. */ }
  console.error("Native viewer version or protocol check failed; using the browser viewer");
  return null;
}

/** The MCP package owns policy; the CLI supplies binary detection and its sibling entry. */
export function nativeViewerLauncher(cliEntry: string): ViewerLauncher {
  return {
    available: async (env) => await detectNativeViewer(env) !== null,
    launch: async (sessionId, env) => {
      const binary = await detectNativeViewer(env);
      if (binary === null) return undefined;
      return startNativeViewerHost({ sessionId, env, binary, version: nativeViewerVersion, cliEntry });
    },
  };
}
