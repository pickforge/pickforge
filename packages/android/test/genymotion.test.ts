import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getSession, isPidAlive, type EnvLike } from "@pickforge/lab-core";
import {
  ANDROID_BACKEND_META_KEY,
  createAndroidSession,
  destroyAndroidSession,
  findGenymotionPlayerPid,
  parseAndroidBackend,
  parseGmtoolList,
  resolveGmtool,
  selectAndroidBackend,
  startGenymotionDevice,
  stopGenymotionDevice,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-genymotion-"));
const startedPids: number[] = [];

afterEach(() => {
  for (const pid of startedPids.splice(0)) {
    if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
  }
});

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

const PLAYER = path.join(tmpRoot, "bin", "player");
writeExecutable(
  PLAYER,
  "#!/bin/sh\nPATH=/usr/bin:/bin\ntrap 'exit 0' TERM\nwhile :; do sleep 0.1; done\n",
);

/**
 * A fake gmtool that keeps device state in a directory. `admin start` runs
 * the fake player as `player --vm-name <uuid>`, like Genymotion does.
 */
const GMTOOL_SCRIPT = String.raw`#!/bin/sh
PATH=/usr/bin:/bin
state="$FAKE_GM_STATE"
{ echo "--call"; for arg in "$@"; do echo "$arg"; done; } >> "$state/calls"
case "$FAKE_GM_MODE" in
  garbage) echo "unexpected output without a table"; exit 0 ;;
  hypervisor) echo "token=hv-secret-123 engine down" >&2; exit 4 ;;
esac
rewrite() {
  : > "$state/devices.tmp"
  while IFS='|' read -r name uuid st serial; do
    if [ "$name" = "$1" ]; then st="$2"; serial="$3"; fi
    echo "$name|$uuid|$st|$serial" >> "$state/devices.tmp"
  done < "$state/devices"
  mv "$state/devices.tmp" "$state/devices"
}
case "$1 $2" in
  "admin list")
    echo " State |   ADB Serial    |  UUID  |  Name"
    echo "-------+-----------------+--------+--------"
    while IFS='|' read -r name uuid st serial; do
      echo " $st | $serial | $uuid | $name"
    done < "$state/devices"
    ;;
  "admin start")
    if [ "$FAKE_GM_START" = fail ]; then echo "password=hunter2 start failed" >&2; exit 3; fi
    vm=$(grep "^$3|" "$state/devices" | cut -d'|' -f2)
    [ -n "$vm" ] || exit 5
    rewrite "$3" On "$FAKE_GM_SERIAL"
    if [ "$FAKE_GM_START" != noplayer ]; then
      "$FAKE_PLAYER" --vm-name "$vm" > /dev/null 2>&1 &
      echo $! > "$state/player.pid"
    fi
    echo "Started $3 api_key=start-secret-456"
    ;;
  "admin stop")
    [ -f "$state/player.pid" ] && kill "$(cat "$state/player.pid")" 2> /dev/null
    rewrite "$3" Off 0.0.0.0
    ;;
  *) exit 1 ;;
esac
`;

const ADB_SCRIPT = String.raw`#!/bin/sh
PATH=/usr/bin:/bin
echo "$*" >> "$FAKE_GM_STATE/adb-calls"
case "$*" in
  *getprop*) echo 1 ;;
  connect*) echo "connected to $2" ;;
  devices) printf "List of devices attached\n%s\tdevice\n" "$FAKE_GM_SERIAL" ;;
esac
exit 0
`;

let fixtureCounter = 0;

interface Fixture {
  env: EnvLike;
  sdk: string;
  gmtool: string;
  state: string;
  calls: () => string[][];
}

function makeFixture(
  devices: string[],
  extra: EnvLike = {},
): Fixture {
  fixtureCounter += 1;
  const dir = path.join(tmpRoot, `fixture-${fixtureCounter}`);
  const state = path.join(dir, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "devices"), devices.map((d) => `${d}\n`).join(""));
  const gmtool = path.join(dir, "genymotion", "gmtool");
  writeExecutable(gmtool, GMTOOL_SCRIPT);
  const sdk = path.join(dir, "sdk");
  writeExecutable(path.join(sdk, "platform-tools", "adb"), ADB_SCRIPT);
  const env: EnvLike = {
    PATH: "",
    BRONTES_GMTOOL_BIN: gmtool,
    FAKE_GM_STATE: state,
    FAKE_GM_SERIAL: "127.0.0.1:6555",
    FAKE_PLAYER: PLAYER,
    ...extra,
  };
  const calls = (): string[][] => {
    const file = path.join(state, "calls");
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split("--call\n")
      .filter((chunk) => chunk !== "")
      .map((chunk) => chunk.replace(/\n$/, "").split("\n"));
  };
  return { env, sdk, gmtool, state, calls };
}

function trackPlayer(state: string): void {
  const file = path.join(state, "player.pid");
  if (fs.existsSync(file)) startedPids.push(Number(fs.readFileSync(file, "utf8").trim()));
}

describe("parseGmtoolList", () => {
  it("parses running and stopped devices from the admin list table", () => {
    const devices = parseGmtoolList(
      [
        "State     |   ADB Serial         |   UUID   |   Name",
        "----------+----------------------+----------+------------------",
        "  On      | 192.168.56.101:5555  | uuid-1   | Google Pixel 3",
        "  Off     |      0.0.0.0         | uuid-2   | Custom Phone",
        "",
      ].join("\n"),
    );
    expect(devices).toEqual([
      { name: "Google Pixel 3", state: "on", serial: "192.168.56.101:5555", uuid: "uuid-1" },
      { name: "Custom Phone", state: "off", uuid: "uuid-2" },
    ]);
  });

  it("rejects output without a table header", () => {
    expect(() => parseGmtoolList("Error: not signed in\n")).toThrow(/no table header/);
  });

  it("rejects rows with the wrong column count", () => {
    expect(() =>
      parseGmtoolList("State | ADB Serial | UUID | Name\n On | 1.2.3.4:5555 | x\n"),
    ).toThrow(/Malformed gmtool admin list row/);
  });

  it("rejects an ADB serial that is not a plain host:port", () => {
    expect(() =>
      parseGmtoolList("State | ADB Serial | UUID | Name\n On | 1.2.3.4:5555;id | u | P\n"),
    ).toThrow(/Invalid device serial/);
  });
});

describe("resolveGmtool", () => {
  it("prefers BRONTES_GMTOOL_BIN, then PICKFORGE_GMTOOL_BIN, then PATH", () => {
    const fixture = makeFixture([]);
    expect(resolveGmtool({ BRONTES_GMTOOL_BIN: fixture.gmtool })).toBe(fixture.gmtool);
    expect(resolveGmtool({ PICKFORGE_GMTOOL_BIN: fixture.gmtool })).toBe(fixture.gmtool);
    expect(resolveGmtool({ PATH: path.dirname(fixture.gmtool) })).toBe(fixture.gmtool);
  });

  it("returns null for a missing configured binary or an empty PATH", () => {
    expect(resolveGmtool({ BRONTES_GMTOOL_BIN: path.join(tmpRoot, "nope") })).toBeNull();
    expect(resolveGmtool({ PATH: "" })).toBeNull();
  });
});

describe("selectAndroidBackend", () => {
  it("auto selects the first stopped Genymotion device by name", async () => {
    const fixture = makeFixture(["Zeta|u-z|Off|0.0.0.0", "Alpha|u-a|Off|0.0.0.0", "Busy|u-b|On|127.0.0.1:6000"]);
    const choice = await selectAndroidBackend({ env: fixture.env });
    expect(choice).toMatchObject({ backend: "genymotion", requested: "auto", deviceName: "Alpha" });
  });

  it("auto falls back to the AVD when gmtool is absent", async () => {
    const choice = await selectAndroidBackend({ env: { PATH: "" } });
    expect(choice.backend).toBe("avd");
    expect(choice.reason).toMatch(/gmtool not found/);
  });

  it("auto falls back to the AVD when gmtool is unhealthy, and redacts its output", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { FAKE_GM_MODE: "hypervisor" });
    const choice = await selectAndroidBackend({ env: fixture.env });
    expect(choice.backend).toBe("avd");
    expect(choice.reason).toMatch(/virtualization engine/);
    expect(choice.reason).not.toContain("hv-secret-123");
  });

  it("auto falls back to the AVD on malformed gmtool output", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { FAKE_GM_MODE: "garbage" });
    const choice = await selectAndroidBackend({ env: fixture.env });
    expect(choice.backend).toBe("avd");
    expect(choice.reason).toMatch(/no table header/);
  });

  it("auto falls back to the AVD when every device is already running", async () => {
    const fixture = makeFixture(["Busy|u-b|On|127.0.0.1:6000"]);
    const choice = await selectAndroidBackend({ env: fixture.env });
    expect(choice.backend).toBe("avd");
    expect(choice.reason).toMatch(/no stopped Genymotion device/);
  });

  it("auto keeps the AVD for AVD-only options without probing gmtool", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"]);
    const choice = await selectAndroidBackend({ env: fixture.env, avdOnlyOptions: true });
    expect(choice.backend).toBe("avd");
    expect(fixture.calls()).toEqual([]);
  });

  it("an explicit avd selection from env never runs gmtool", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { BRONTES_ANDROID_BACKEND: "avd" });
    const choice = await selectAndroidBackend({ env: fixture.env });
    expect(choice).toMatchObject({ backend: "avd", requested: "avd" });
    expect(fixture.calls()).toEqual([]);
  });

  it("the option overrides the env selection", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { PICKFORGE_ANDROID_BACKEND: "avd" });
    const choice = await selectAndroidBackend({ env: fixture.env, backend: "genymotion" });
    expect(choice).toMatchObject({ backend: "genymotion", deviceName: "Alpha" });
  });

  it("an explicit genymotion request fails with an actionable error", async () => {
    await expect(
      selectAndroidBackend({ env: { PATH: "" }, backend: "genymotion" }),
    ).rejects.toThrow(/Genymotion backend requested but gmtool not found.*BRONTES_GMTOOL_BIN/);
    await expect(
      selectAndroidBackend({ env: { PATH: "" }, backend: "genymotion", avdOnlyOptions: true }),
    ).rejects.toThrow(/need the AVD backend/);
  });

  it("honors a requested device and rejects one that is missing", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0", "Beta|u-b|Off|0.0.0.0"]);
    const choice = await selectAndroidBackend({
      env: { ...fixture.env, BRONTES_ANDROID_GENYMOTION_DEVICE: "Beta" },
    });
    expect(choice).toMatchObject({ backend: "genymotion", deviceName: "Beta" });
    await expect(
      selectAndroidBackend({ env: fixture.env, backend: "genymotion", genymotionDevice: "Gamma" }),
    ).rejects.toThrow(/"Gamma" is missing or already running/);
  });

  it("rejects an invalid backend value", async () => {
    expect(() => parseAndroidBackend("qemu", "--backend")).toThrow(/expected one of auto, avd, genymotion/);
    await expect(
      selectAndroidBackend({ env: { PATH: "", BRONTES_ANDROID_BACKEND: "qemu" } }),
    ).rejects.toThrow(/BRONTES_ANDROID_BACKEND/);
  });
});

describe("Genymotion device lifecycle", () => {
  it("passes a hostile device name to gmtool as one argv entry", async () => {
    const name = "Pixel $(touch pwned); rm -rf x";
    const fixture = makeFixture([`${name}|u-h|Off|0.0.0.0`]);
    const logPath = path.join(fixture.state, "log", "genymotion.log");
    const handle = await startGenymotionDevice({
      deviceName: name,
      env: fixture.env,
      sdk: fixture.sdk,
      logPath,
    });
    trackPlayer(fixture.state);
    expect(handle).toMatchObject({ deviceName: name, serial: "127.0.0.1:6555", uuid: "u-h" });
    expect(isPidAlive(handle.pid)).toBe(true);
    expect(fixture.calls()).toContainEqual(["admin", "start", name]);
    expect(fs.existsSync(path.join(process.cwd(), "pwned"))).toBe(false);
    const log = fs.readFileSync(logPath, "utf8");
    expect(log).toContain("connected to 127.0.0.1:6555");
    expect(log).not.toContain("start-secret-456");

    const stopped = await stopGenymotionDevice({
      deviceName: name,
      serial: handle.serial,
      pid: handle.pid,
      env: fixture.env,
      sdk: fixture.sdk,
      timeoutMs: 5_000,
    });
    expect(stopped).toBe(true);
    expect(isPidAlive(handle.pid)).toBe(false);
    expect(fixture.calls()).toContainEqual(["admin", "stop", name]);
    const adbCalls = fs.readFileSync(path.join(fixture.state, "adb-calls"), "utf8");
    expect(adbCalls).toContain("disconnect 127.0.0.1:6555");
  });

  it("rejects device names that look like flags", async () => {
    const fixture = makeFixture([]);
    await expect(
      startGenymotionDevice({ deviceName: "--help", env: fixture.env, logPath: path.join(fixture.state, "l") }),
    ).rejects.toThrow(/Invalid Genymotion device name/);
    expect(fixture.calls()).toEqual([]);
  });

  it("reports a failed start with redacted output and stops the device", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { FAKE_GM_START: "fail" });
    const error = await startGenymotionDevice({
      deviceName: "Alpha",
      env: fixture.env,
      sdk: fixture.sdk,
      logPath: path.join(fixture.state, "genymotion.log"),
    }).then(
      () => new Error("expected the start to fail"),
      (caught: unknown) => caught as Error,
    );
    expect(error.message).toMatch(/gmtool admin start Alpha exited with code 3/);
    expect(error.message).not.toContain("hunter2");
    expect(fixture.calls()).toContainEqual(["admin", "stop", "Alpha"]);
  });

  it("stops the device when the player process cannot be found", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { FAKE_GM_START: "noplayer" });
    await expect(
      startGenymotionDevice({
        deviceName: "Alpha",
        env: fixture.env,
        sdk: fixture.sdk,
        logPath: path.join(fixture.state, "genymotion.log"),
        procRoot: path.join(fixture.state, "empty-proc"),
      }),
    ).rejects.toThrow(/Could not find the Genymotion player process/);
    expect(fixture.calls()).toContainEqual(["admin", "stop", "Alpha"]);
  });

  it("finds the player by name or uuid in a proc tree", () => {
    const procRoot = path.join(tmpRoot, "proc");
    const write = (pid: string, argv: string[]): void => {
      fs.mkdirSync(path.join(procRoot, pid), { recursive: true });
      fs.writeFileSync(path.join(procRoot, pid, "cmdline"), `${argv.join("\0")}\0`);
    };
    write("10", ["/usr/bin/other", "--vm-name", "nope"]);
    write("42", ["/opt/genymotion/player", "--vm-name", "u-1"]);
    write("43", ["/opt/genymotion/player", "--vm-name=Alpha"]);
    fs.mkdirSync(path.join(procRoot, "self"), { recursive: true });
    expect(findGenymotionPlayerPid({ name: "Beta", uuid: "u-1" }, procRoot)).toBe(42);
    expect(findGenymotionPlayerPid({ name: "Alpha" }, procRoot)).toBe(43);
    expect(findGenymotionPlayerPid({ name: "Gamma" }, procRoot)).toBeUndefined();
    expect(findGenymotionPlayerPid({ name: "Gamma" }, path.join(tmpRoot, "missing"))).toBeUndefined();
  });
});

describe("createAndroidSession with the Genymotion backend", () => {
  it("auto selects Genymotion, records the backend, and tears it down", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"]);
    const registryEnv: EnvLike = { ...process.env, PICKFORGE_HOME: path.join(fixture.state, "home") };
    const projectDir = path.join(fixture.state, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const progress: string[] = [];
    const handle = await createAndroidSession({
      projectDir,
      registryEnv,
      env: fixture.env,
      sdk: fixture.sdk,
      bootPollIntervalMs: 50,
      onProgress: (message) => progress.push(message),
    });
    trackPlayer(fixture.state);
    expect(handle).toMatchObject({
      backend: "genymotion",
      avdName: "Alpha",
      serial: "127.0.0.1:6555",
      consolePort: 6555,
      readOnly: false,
    });
    expect(progress[0]).toMatch(/android backend: genymotion/);
    expect(handle.logPath).toBe(path.join(handle.logDir, "genymotion.log"));

    const record = await getSession(handle.id, registryEnv);
    expect(record?.status).toBe("running");
    expect(record?.meta?.[ANDROID_BACKEND_META_KEY]).toBe("genymotion");
    expect(record?.android?.emulatorPid).toBe(handle.emulatorPid);

    await destroyAndroidSession(handle.id, registryEnv, { env: fixture.env, sdk: fixture.sdk, timeoutMs: 5_000 });
    expect(isPidAlive(handle.emulatorPid)).toBe(false);
    expect(fixture.calls()).toContainEqual(["admin", "stop", "Alpha"]);
    expect(await getSession(handle.id, registryEnv)).toBeUndefined();
  });

  it("fails an explicit genymotion request without creating a session", async () => {
    const registryEnv: EnvLike = { ...process.env, PICKFORGE_HOME: path.join(tmpRoot, "home-explicit") };
    const projectDir = path.join(tmpRoot, "project-explicit");
    fs.mkdirSync(projectDir, { recursive: true });
    await expect(
      createAndroidSession({ projectDir, registryEnv, env: { PATH: "" }, backend: "genymotion" }),
    ).rejects.toThrow(/gmtool not found/);
    const sessionsDir = path.join(tmpRoot, "home-explicit", "sessions");
    const files = fs.existsSync(sessionsDir) ? fs.readdirSync(sessionsDir) : [];
    expect(files.filter((file) => file.endsWith(".json"))).toEqual([]);
  });
});
