import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  getSession,
  isPidAlive,
  readProcessStartTicks,
  REAPER_CLEANUP_PENDING_META_KEY,
  type EnvLike,
} from "@pickforge/lab-core";
import {
  ANDROID_BACKEND_META_KEY,
  createAndroidSession,
  destroyAndroidSession,
  findGenymotionPlayer,
  findGenymotionPlayerPid,
  genymotionReservationPath,
  GenymotionStartError,
  parseAndroidBackend,
  parseGmtoolList,
  reserveGenymotionDevice,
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
    if [ "$FAKE_GM_STOP" = fail ]; then echo "stop failed" >&2; exit 3; fi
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
    BRONTES_GENYMOTION_PLAYER_BIN: PLAYER,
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

describe("Genymotion device reservation", () => {
  it("lets one live process hold a device and breaks a dead owner's lock", () => {
    const stateEnv: EnvLike = { PICKFORGE_HOME: path.join(tmpRoot, "home-reserve") };
    const first = reserveGenymotionDevice("Alpha", stateEnv);
    expect(first).toBeDefined();
    expect(reserveGenymotionDevice("Alpha", stateEnv)).toBeUndefined();
    first?.release();
    const second = reserveGenymotionDevice("Alpha", stateEnv);
    expect(second).toBeDefined();
    second?.release();
    second?.release();

    const lockPath = genymotionReservationPath("Alpha", stateEnv);
    const deadToken = "dead-owner";
    const dead = JSON.stringify({ pid: 2 ** 22 + 1, token: deadToken });
    fs.writeFileSync(`${lockPath}.${deadToken}`, dead);
    fs.writeFileSync(lockPath, dead);
    const third = reserveGenymotionDevice("Alpha", stateEnv);
    expect(third).toBeDefined();
    third?.release();
    expect(fs.readdirSync(path.dirname(lockPath))).toEqual([]);
  });

  it("concurrent selections reserve different devices", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0", "Beta|u-b|Off|0.0.0.0"]);
    const reservationEnv: EnvLike = { PICKFORGE_HOME: path.join(fixture.state, "home") };
    const choices = await Promise.all([
      selectAndroidBackend({ env: fixture.env, reservationEnv }),
      selectAndroidBackend({ env: fixture.env, reservationEnv }),
      selectAndroidBackend({ env: fixture.env, reservationEnv }),
    ]);
    const names = choices.map((choice) => (choice.backend === "genymotion" ? choice.deviceName : "avd"));
    expect(names.sort()).toEqual(["Alpha", "Beta", "avd"]);
    expect(choices.find((choice) => choice.backend === "avd")?.reason).toMatch(
      /every stopped Genymotion device is reserved/,
    );
    await expect(
      selectAndroidBackend({ env: fixture.env, reservationEnv, backend: "genymotion", genymotionDevice: "Alpha" }),
    ).rejects.toThrow(/"Alpha" is reserved by another session/);
    for (const choice of choices) {
      if (choice.backend === "genymotion") choice.reservation?.release();
    }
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
      startTicks: handle.startTicks,
      uuid: handle.uuid,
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

  it("finds the player by name or uuid in a proc tree, and only the Genymotion player", () => {
    const procRoot = path.join(tmpRoot, "proc");
    const write = (pid: string, exe: string, argv: string[]): void => {
      fs.mkdirSync(path.join(procRoot, pid), { recursive: true });
      fs.writeFileSync(path.join(procRoot, pid, "cmdline"), `${argv.join("\0")}\0`);
      fs.symlinkSync(exe, path.join(procRoot, pid, "exe"));
      fs.writeFileSync(path.join(procRoot, pid, "stat"), `${pid} (x) S ${"1 ".repeat(18)}${Number(pid) * 100} 0 0\n`);
    };
    const matcher = { gmtool: "/opt/genymotion/gmtool", env: {} };
    write("9", "/usr/bin/other", ["/usr/bin/other", "--vm-name", "u-1"]);
    write("10", "/home/x/player", ["/opt/genymotion/player", "--vm-name", "u-1"]);
    write("42", "/opt/genymotion/player", ["/opt/genymotion/player", "--vm-name", "u-1"]);
    write("43", "/opt/genymotion/player", ["/opt/genymotion/player", "--vm-name=Alpha"]);
    fs.mkdirSync(path.join(procRoot, "self"), { recursive: true });
    expect(findGenymotionPlayer({ name: "Beta", uuid: "u-1" }, procRoot, matcher)).toEqual({ pid: 42, startTicks: 4200 });
    expect(findGenymotionPlayerPid({ name: "Alpha" }, procRoot, matcher)).toBe(43);
    expect(findGenymotionPlayerPid({ name: "Gamma" }, procRoot, matcher)).toBeUndefined();
    expect(findGenymotionPlayerPid({ name: "Gamma" }, path.join(tmpRoot, "missing"), matcher)).toBeUndefined();
  });

  it("does not start a device after cancellation or once it is no longer stopped", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0", "Busy|u-b|On|127.0.0.1:6000"]);
    const logPath = path.join(fixture.state, "genymotion.log");
    const controller = new AbortController();
    controller.abort();
    await expect(
      startGenymotionDevice({ deviceName: "Alpha", env: fixture.env, logPath, signal: controller.signal }),
    ).rejects.toThrow(/Cancelled before starting/);
    await expect(
      startGenymotionDevice({ deviceName: "Busy", env: fixture.env, logPath }),
    ).rejects.toThrow(/no longer stopped/);
    expect(fixture.calls().filter((call) => call[1] !== "list")).toEqual([]);
  });

  it("keeps ownership on the error when start inspection and rollback both fail", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { FAKE_GM_START: "noplayer", FAKE_GM_STOP: "fail" });
    const error = await startGenymotionDevice({
      deviceName: "Alpha",
      env: fixture.env,
      sdk: fixture.sdk,
      logPath: path.join(fixture.state, "genymotion.log"),
      procRoot: path.join(fixture.state, "empty-proc"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GenymotionStartError);
    expect((error as GenymotionStartError).ownership).toEqual({
      deviceName: "Alpha",
      serial: "127.0.0.1:6555",
      uuid: "u-a",
    });
  });

  it("does not stop a device whose recorded player is dead or was replaced", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"]);
    const handle = await startGenymotionDevice({
      deviceName: "Alpha",
      env: fixture.env,
      sdk: fixture.sdk,
      logPath: path.join(fixture.state, "genymotion.log"),
    });
    trackPlayer(fixture.state);
    expect(handle.startTicks).toBe(readProcessStartTicks(handle.pid));
    const base = { deviceName: "Alpha", uuid: handle.uuid, serial: handle.serial, env: fixture.env, sdk: fixture.sdk, timeoutMs: 2_000 };

    // A different start instance under the same pid is not ours.
    expect(await stopGenymotionDevice({ ...base, pid: handle.pid, startTicks: (handle.startTicks ?? 0) + 1 })).toBe(true);
    // A live process that is not the player for this device is not ours.
    expect(await stopGenymotionDevice({ ...base, pid: process.pid })).toBe(true);
    expect(isPidAlive(handle.pid)).toBe(true);
    expect(fixture.calls()).not.toContainEqual(["admin", "stop", "Alpha"]);
    expect(fs.existsSync(path.join(fixture.state, "adb-calls")) &&
      fs.readFileSync(path.join(fixture.state, "adb-calls"), "utf8").includes("disconnect")).toBe(false);

    // The recorded player died; the device now runs elsewhere and stays up.
    process.kill(handle.pid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await stopGenymotionDevice({ ...base, pid: handle.pid, startTicks: handle.startTicks })).toBe(true);
    expect(fixture.calls()).not.toContainEqual(["admin", "stop", "Alpha"]);
  });

  it("uses the recorded PID guard during immediate rollback if the original player died and was replaced", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"]);
    const missingSdk = path.join(fixture.state, "missing-sdk");
    const realAccessSync = fs.accessSync.bind(fs);
    let replacementPid = 0;
    const accessSpy = vi.spyOn(fs, "accessSync").mockImplementation((target, mode) => {
      if (String(target).startsWith(missingSdk) && replacementPid === 0) {
        const origPid = Number(fs.readFileSync(path.join(fixture.state, "player.pid"), "utf8").trim());
        process.kill(origPid, "SIGKILL");
        const replacement = spawn(PLAYER, ["--vm-name", "u-a"], { stdio: "ignore", detached: true });
        replacement.unref();
        replacementPid = replacement.pid ?? 0;
        if (replacementPid > 0) startedPids.push(replacementPid);
      }
      return realAccessSync(target, mode);
    });
    try {
      await expect(
        startGenymotionDevice({
          deviceName: "Alpha",
          env: fixture.env,
          sdk: missingSdk,
          logPath: path.join(fixture.state, "genymotion.log"),
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow(/adb/i);
    } finally {
      accessSpy.mockRestore();
      trackPlayer(fixture.state);
    }
    expect(replacementPid).toBeGreaterThan(0);
    // Original player died and an outside replacement is now running; guarded rollback must NOT stop it.
    expect(isPidAlive(replacementPid)).toBe(true);
    expect(fixture.calls()).not.toContainEqual(["admin", "stop", "Alpha"]);
    process.kill(replacementPid, "SIGKILL");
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
    expect(record?.android?.emulatorStartTimeTicks).toBe(readProcessStartTicks(handle.emulatorPid));
    expect(fs.existsSync(genymotionReservationPath("Alpha", registryEnv))).toBe(false);

    await destroyAndroidSession(handle.id, registryEnv, { env: fixture.env, sdk: fixture.sdk, timeoutMs: 5_000 });
    expect(isPidAlive(handle.emulatorPid)).toBe(false);
    expect(fixture.calls()).toContainEqual(["admin", "stop", "Alpha"]);
    expect(await getSession(handle.id, registryEnv)).toBeUndefined();
  });

  it("keeps a pending cleanup record and refuses destructive cleanup by name when no PID was captured", async () => {
    const fixture = makeFixture(["Alpha|u-a|Off|0.0.0.0"], { FAKE_GM_START: "noplayer", FAKE_GM_STOP: "fail" });
    const registryEnv: EnvLike = { ...process.env, PICKFORGE_HOME: path.join(fixture.state, "home") };
    const projectDir = path.join(fixture.state, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const env = { ...fixture.env, BRONTES_GENYMOTION_PLAYER_BIN: path.join(fixture.state, "no-player") };
    await expect(
      createAndroidSession({ projectDir, registryEnv, env, sdk: fixture.sdk }),
    ).rejects.toThrow(/Could not find the Genymotion player process/);
    const sessionsDir = path.join(fixture.state, "home", "sessions");
    const id = fs.readdirSync(sessionsDir).find((file) => file.endsWith(".json"))?.replace(/\.json$/, "") ?? "";
    const record = await getSession(id, registryEnv);
    expect(record?.status).toBe("error");
    expect(record?.meta?.[REAPER_CLEANUP_PENDING_META_KEY]).toBe(true);
    expect(record?.android).toMatchObject({ avdName: "Alpha", serial: "127.0.0.1:6555", consolePort: 6555 });
    expect(record?.android?.emulatorPid).toBeUndefined();
    expect(fs.existsSync(genymotionReservationPath("Alpha", registryEnv))).toBe(false);

    // Suppose the same UUID is later restarted outside this failed session.
    // Without a recorded player PID, deferred cleanup cannot prove ownership:
    // it must refuse `admin stop` and `adb disconnect` and retain the pending record.
    const stopCalls = (): number =>
      fixture.calls().filter((call) => call.join(" ") === "admin stop Alpha").length;
    const adbCalls = (): string =>
      fs.existsSync(path.join(fixture.state, "adb-calls"))
        ? fs.readFileSync(path.join(fixture.state, "adb-calls"), "utf8")
        : "";
    const beforeStops = stopCalls();
    const beforeAdb = adbCalls();
    await expect(
      destroyAndroidSession(id, registryEnv, { env: { ...env, FAKE_GM_STOP: "" }, sdk: fixture.sdk, timeoutMs: 2_000 }),
    ).rejects.toThrow(/Failed to stop emulator of android session/);
    expect(stopCalls()).toBe(beforeStops);
    expect(adbCalls()).toBe(beforeAdb);
    const retained = await getSession(id, registryEnv);
    expect(retained?.status).toBe("error");
    expect(retained?.meta?.[REAPER_CLEANUP_PENDING_META_KEY]).toBe(true);
  });

  it("recovers a stale reservation after an interrupted reclaimer (missing sentinel or dead reclaim claim)", () => {
    const stateEnv: EnvLike = { ...process.env, PICKFORGE_HOME: path.join(tmpRoot, "home-reclaim") };
    const lockPath = genymotionReservationPath("Alpha", stateEnv);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    // Case 1: dead owner lock whose sentinel was already removed before lockPath was unlinked.
    const deadToken = "dead-owner-token";
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, startTicks: 1, token: deadToken, deviceName: "Alpha" }));
    expect(fs.existsSync(`${lockPath}.${deadToken}`)).toBe(false);

    const first = reserveGenymotionDevice("Alpha", stateEnv);
    expect(first).toBeDefined();
    first?.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Case 2: dead owner lock + dead earlier reclaimer at generation 0.
    const deadToken2 = "dead-owner-token-2";
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_998, startTicks: 1, token: deadToken2, deviceName: "Alpha" }));
    fs.writeFileSync(
      `${lockPath}.reclaim.${deadToken2}.0`,
      JSON.stringify({ pid: 999_999_997, startTicks: 1, token: "dead-reclaimer" }),
    );
    const second = reserveGenymotionDevice("Alpha", stateEnv);
    expect(second).toBeDefined();
    expect(fs.existsSync(`${lockPath}.reclaim.${deadToken2}.0`)).toBe(false);
    second?.release();

    // Case 3: live reclaimer at generation 0 preserves mutual exclusion.
    const deadToken3 = "dead-owner-token-3";
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_996, startTicks: 1, token: deadToken3, deviceName: "Alpha" }));
    fs.writeFileSync(
      `${lockPath}.reclaim.${deadToken3}.0`,
      JSON.stringify({ pid: process.pid, startTicks: readProcessStartTicks(process.pid), token: "live-reclaimer" }),
    );
    expect(reserveGenymotionDevice("Alpha", stateEnv)).toBeUndefined();
    expect(fs.existsSync(lockPath)).toBe(true);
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
