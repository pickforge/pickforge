import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeXServer, installTargetFixture, withFifoRecord } from "./x11-fixture.js";

vi.mock("@pickforge/lab-core", async (original) => {
  const actual = await original<typeof import("@pickforge/lab-core")>();
  return { ...actual, runCommand: vi.fn(), processIdentityMatches: vi.fn(() => true) };
});
import { createSession, runCommand, type EnvLike } from "@pickforge/lab-core";
import { typeText } from "../src/input.js";
import { validateTypingTarget } from "../src/x11-target.js";

let root: string;
let server: FakeXServer;
let env: EnvLike;
let sessionId: string;
const header = "Num RefCount Protocol Flags Type St Inode Path\n";
const owned = "0: 2 0 10000 0001 01 12345 /tmp/.X11-unix/X190\n";
const duplicate = "0: 2 0 10000 0001 01 54321 /tmp/.X11-unix/X190\n";
const connected = "0000000008bef73a: 00000003 00000000 00000000 0001 03 67890 /tmp/.X11-unix/X190\n";

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "xr-"));
  server = new FakeXServer(path.join(root, "s"));
  await server.start();
  installTargetFixture(root, server);
  env = { PICKFORGE_HOME: path.join(root, "pf") };
  const session = await createSession({ type: "desktop", projectDir: root, status: "running", desktop: { display: ":190", xvfbPid: 777, xvfbStartTimeTicks: 123 } }, env);
  sessionId = session.id;
  vi.mocked(runCommand).mockReset();
  vi.mocked(runCommand).mockResolvedValue({ ok: true, code: 0, signal: null, stdout: "xdotool version 3.20160805.1", stderr: "", timedOut: false, stdoutTruncated: false, stderrTruncated: false });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

interface ChunkOptions { size: number; failAt?: number; onRead?: () => void }
function shortReads(options: ChunkOptions) {
  const state = { opens: 0, closes: 0, reads: 0, bytes: 0, eofs: 0, active: new Set<number>() };
  const open = vi.mocked(fs.openSync).getMockImplementation()!;
  const read = fs.readSync.bind(fs);
  const close = fs.closeSync.bind(fs);
  vi.mocked(fs.openSync).mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    const fd = Reflect.apply(open, fs, args) as number;
    if (String(args[0]) === "/proc/net/unix") { state.opens++; state.active.add(fd); }
    return fd;
  }) as typeof fs.openSync);
  vi.spyOn(fs, "readSync").mockImplementation(((...args: unknown[]) => {
    const [fd, data, offset, length, position] = args as [number, Buffer, number, number, number | null];
    if (!state.active.has(fd)) return Reflect.apply(read, fs, args);
    state.reads++;
    options.onRead?.();
    if (state.reads === options.failAt) throw Object.assign(new Error("private read payload"), { code: "EACCES" });
    const n = read(fd, data, offset, Math.min(length, options.size), position);
    state.bytes += n;
    if (n === 0) state.eofs++;
    return n;
  }) as typeof fs.readSync);
  vi.spyOn(fs, "closeSync").mockImplementation((fd) => {
    if (state.active.delete(fd)) state.closes++;
    close(fd);
  });
  return state;
}

async function exercise(mode: "helper" | "typing"): Promise<void> {
  if (mode === "helper") {
    expect((await validateTypingTarget(sessionId, ":190", env)).path).toBe("/tmp/.X11-unix/X190");
  } else {
    await typeText({ sessionId, display: ":190", text: "a", env });
    expect(vi.mocked(runCommand).mock.calls.some(([, args]) => args[0] === "type")).toBe(true);
  }
}

it.each(["typing"] as const)("finds owned socket after short reads: %s", async (mode) => {
  fs.writeFileSync(path.join(root, "proc-2"), header + owned);
  const state = shortReads({ size: header.length });
  await exercise(mode);
  expect(state.reads).toBeGreaterThan(state.opens);
  expect(state.eofs).toBe(state.opens);
  expect(state.closes).toBe(state.opens);
  expect(state.active.size).toBe(0);
});

it.each(["typing"] as const)("accepts listener with connected endpoints: %s", async (mode) => {
  fs.writeFileSync(path.join(root, "proc-2"), header + connected + owned + connected.replace("67890", "67891"));
  const state = shortReads({ size: 3 });
  await exercise(mode);
  expect(state.eofs).toBe(state.opens);
  expect(state.closes).toBe(state.opens);
  expect(state.active.size).toBe(0);
});

it.each(["typing"] as const)("rejects duplicate listeners after short reads: %s", async (mode) => {
  fs.writeFileSync(path.join(root, "proc-2"), header + owned + duplicate);
  const state = shortReads({ size: header.length + owned.length });
  await expect(exercise(mode)).rejects.toThrow("preparation failed");
  expect(state.eofs).toBe(1);
  expect(state.closes).toBe(1);
  expect(state.active.size).toBe(0);
  expect(server.connections).toBe(0);
  expect(runCommand).not.toHaveBeenCalled();
});

it.each(["typing"] as const)("enforces aggregate limit after short reads: %s", async (mode) => {
  fs.writeFileSync(path.join(root, "proc-2"), header + owned + "x".repeat(1024 * 1024));
  const state = shortReads({ size: 4096 });
  await expect(exercise(mode)).rejects.toThrow("preparation failed");
  expect(state.bytes).toBe(1024 * 1024 + 1);
  expect(state.eofs).toBe(0);
  expect(state.closes).toBe(1);
  expect(state.active.size).toBe(0);
  expect(server.connections).toBe(0);
  expect(runCommand).not.toHaveBeenCalled();
});

it.each([
  ["connected only", connected.replace("67890", "12345")],
  ["foreign listener with owned connected endpoint", duplicate + connected.replace("67890", "12345")],
  ["truncated matching row", owned + connected.slice(0, -1)],
])("rejects uncertain listener proof: %s", async (_name, rows) => {
  fs.writeFileSync(path.join(root, "proc-2"), header + rows);
  const state = shortReads({ size: 7 });
  await expect(exercise("typing")).rejects.toThrow(/^Desktop text preparation failed; no text was sent$/);
  expect(state.closes).toBe(1);
  expect(state.active.size).toBe(0);
  expect(server.connections).toBe(0);
  expect(runCommand).not.toHaveBeenCalled();
});

it.each(["typing"] as const)("closes an unreadable stream without exposing its error: %s", async (mode) => {
  const state = shortReads({ size: 1, failAt: 2 });
  await expect(exercise(mode)).rejects.toThrow(/^Desktop text preparation failed; no text was sent$/);
  expect(state.reads).toBe(2);
  expect(state.closes).toBe(1);
  expect(state.active.size).toBe(0);
  expect(server.connections).toBe(0);
});

it("closes a short-read stream when its absolute helper deadline expires", async () => {
  const start = performance.now();
  let now = start;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const state = shortReads({ size: 1, onRead: () => { now += 35; } });
  await expect(validateTypingTarget(sessionId, ":190", env, start + 100)).rejects.toThrow("preparation failed");
  expect(state.reads).toBe(3);
  expect(state.eofs).toBe(0);
  expect(state.closes).toBe(1);
  expect(state.active.size).toBe(0);
});

it("refuses a FIFO session record within the preparation deadline", async () => {
  const record = path.join(root, "pf", "sessions", `${sessionId}.json`);
  const check = await withFifoRecord(record, () => validateTypingTarget(sessionId, ":190", env).then(() => "accepted", (error: Error) => error.message));
  expect(check.result).toBe("Desktop text preparation failed; no text was sent");
  expect(check.elapsed).toBeLessThan(1000);
  const typing = await withFifoRecord(record, () => typeText({ sessionId, display: ":190", text: "a", env }).then(() => "typed", (error: Error) => error.message));
  expect(typing.result).toMatch(/is not a regular file$/);
  expect(typing.elapsed).toBeLessThan(1000);
  expect(server.connections).toBe(0);
  expect(runCommand).not.toHaveBeenCalled();
});
