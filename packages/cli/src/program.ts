import path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeViewerLauncher } from "./viewer/native.js";
import { createRequire } from "node:module";
import { Command, Option } from "commander";
import type { PickforgeProfile, SessionType } from "@pickforge/lab-core";
import {
  runAndroidAdb,
  runAndroidBack,
  runAndroidHome,
  runAndroidInstallApk,
  runAndroidLaunchApp,
  runAndroidLogcat,
  runAndroidScreenshot,
  runAndroidSwipe,
  runAndroidTap,
  runAndroidType,
  runAndroidUiTree,
} from "./commands/android.js";
import {
  runArtifactsList,
  runArtifactsExport,
  runArtifactsOutcome,
  runArtifactsOpen,
  runArtifactsReport,
} from "./commands/artifacts.js";
import {
  runAgentsAdd,
  runAgentsDoctorCommand,
  runAgentsLink,
  runAgentsList,
  runAgentsUnlink,
} from "./commands/agents.js";
import { runProfileList, runProfileDelete } from "./commands/profile.js";
import { runBrowserDevtoolsMcp } from "./commands/browser.js";
import {
  runDesktopWindows,
  runDesktopFocus,
  runDesktopClick,
  runDesktopDoubleClick,
  runDesktopDrag,
  runDesktopEnv,
  runDesktopExec,
  runDesktopKey,
  runDesktopLaunch,
  runDesktopMove,
  runDesktopScreenshot,
  runDesktopScroll,
  runDesktopType,
  runDesktopWait,
} from "./commands/desktop.js";
import { runDoctor } from "./commands/doctor.js";
import { runInit } from "./commands/init.js";
import { runMcpServe } from "./commands/mcp.js";
import {
  runSessionCreate,
  runSessionDestroy,
  runSessionPrune,
  runSessionStatus,
  runSessionTitle,
} from "./commands/session.js";
import { runSetupAndroid } from "./commands/setup-android.js";
import { runSetupLabUser } from "./commands/setup-lab-user.js";
import { runTakeoverStatus, runTakeoverWatchdog } from "./commands/takeover.js";
import { runUpdate } from "./commands/update.js";
import { runViewerHost } from "./commands/viewer-host.js";
import { runViewerBridge } from "./commands/viewer-bridge.js";
import { runWatch } from "./commands/watch.js";
import { findInstall, runPackageManager } from "./update/install.js";
import { afterCommand, updateStatus } from "./update/notice.js";
import { httpsFetch, UPDATE_PUBLIC_KEY } from "./update/release.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };
/** The folder of `package.json`: one level above this file or its bundle. */
const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fetchRelease = httpsFetch(`pickforge/${version}`);
/** For the notice: its DNS queries stop with the time limit. */
const fetchForNotice = httpsFetch(`pickforge/${version}`, { stoppableDns: true });

const PROFILES: PickforgeProfile[] = [
  "flutter-desktop",
  "android",
  "desktop+android",
  "generic",
];

const SESSION_TYPES: SessionType[] = [
  "desktop",
  "android",
  "desktop+android",
  "browser",
];

function withJson(command: Command): Command {
  return command.option("--json", "machine-readable output");
}

function withProjectDir(command: Command): Command {
  return command.option(
    "--project-dir <dir>",
    "project directory (defaults to cwd)",
  );
}

function withDesktopSession(command: Command): Command {
  return withProjectDir(
    command.option("--session <id>", "desktop session id"),
  );
}

function withAndroidTarget(command: Command): Command {
  return withProjectDir(
    command
      .option("--session <id>", "android session id")
      .option("--serial <serial>", "adb device serial"),
  );
}

const collectConfigPath = (value: string, previous: string[]): string[] => [
    ...previous,
    value,
  ];

function registerProvisioningCommands(program: Command): void {
  program
    .command("doctor")
    .description(
      "Check dependencies and dedicated lab resources. In text and JSON modes, " +
        "exit 1 if any required check is missing or --fix fails; otherwise exit 0. " +
        "Warnings alone do not fail. Checks describe the state before repairs.",
    )
    .option("--json", "machine-readable output")
    .option("--fix", "apply repairs (privileged ones need --yes or a prompt)")
    .option("--yes", "consent to privileged repairs without prompting")
    .option("--dry-run", "print planned repairs without executing them")
    .option("--project-dir <dir>", "project directory for config resolution")
    .action(async (opts) => {
      process.exitCode = await runDoctor(opts);
      if (opts.json !== true) {
        // The stored answer of the last lookup; doctor makes no request.
        const installed = findInstall(packageRoot) !== undefined;
        console.log(`Update: ${updateStatus(process.env, version, installed)}`);
      }
    });

  program
    .command("init")
    .description("Initialize a Pickforge project and provision lab resources")
    .addOption(
      new Option("--profile <profile>", "project profile").choices(PROFILES),
    )
    .option("--yes", "non-interactive mode; fails closed when provisioning is impossible")
    .option("--create-lab-user", "provision the dedicated lab user")
    .option("--create-avd", "provision the dedicated Android AVD")
    .option("--dry-run", "print the provisioning plan without executing it")
    .option("--json", "machine-readable output")
    .option("--project-dir <dir>", "project directory (defaults to cwd)")
    .action(async (opts) => {
      process.exitCode = await runInit(opts);
    });

  const setup = program
    .command("setup")
    .description("Provision dedicated Pickforge lab resources");

  setup
    .command("lab-user")
    .description("Create the dedicated locked lab user (uses sudo)")
    .option("--name <name>", "lab user name")
    .option("--home <dir>", "lab user home directory")
    .option("--yes", "do not prompt for confirmation")
    .option("--dry-run", "print the provisioning plan without executing it")
    .option("--json", "machine-readable output")
    .action(async (opts) => {
      process.exitCode = await runSetupLabUser(opts);
    });

  setup
    .command("android")
    .description("Detect the Android toolchain and create the dedicated AVD")
    .option("--create-avd", "create the dedicated AVD")
    .option("--avd-name <name>", "AVD name")
    .option("--system-image <id>", 'system image id, e.g. "system-images;android-35;google_apis;x86_64"')
    .option("--yes", "do not prompt for confirmation")
    .option("--dry-run", "print the provisioning plan without executing it")
    .option("--json", "machine-readable output")
    .action(async (opts) => {
      process.exitCode = await runSetupAndroid(opts);
    });
}

function registerSessionCommands(program: Command): void {
  const session = program
    .command("session")
    .description("Manage desktop, browser, and Android lab sessions");

  withJson(
    withProjectDir(
      session
        .command("create")
        .description("Create a desktop, browser, and/or Android session")
        .addOption(
          new Option("--type <type>", "session type")
            .choices(SESSION_TYPES)
            .makeOptionMandatory(),
        )
        .option("--profile <name>", "browser: persistent named login profile")
        .option("--title <text>", "activity title that viewers show for the session")
        .option("--width <pixels>", "desktop display width")
        .option("--height <pixels>", "desktop display height")
        .option("--inherit-home", "desktop: consent to caller HOME/XDG homes for this session (immutable); human takeover pauses agent actions")
        .option("--vnc", "expose the desktop display over read-only VNC")
        .option(
          "--vnc-control",
          "expose writable VNC for explicit manual secret entry (not coordinated)",
        )
        .option("--avd-name <name>", "Android AVD name")
        .option("--cold-boot", "skip the AVD's saved state (emulator -no-snapshot-load)")
        .option(
          "--read-only",
          "share the AVD with another running emulator (emulator -read-only)",
        )
        .option("--viewer", "open a read-only host viewer after creation")
        .option(
          "--no-viewer",
          "do not open a viewer, overriding viewer.mode=auto",
        ),
    ),
  ).action(async (opts) => {
    process.exitCode = await runSessionCreate(opts);
  });

  withJson(
    session
      .command("status")
      .description("Show liveness for one or all sessions")
      .argument("[id]", "session id"),
  ).action(async (id, opts) => {
    process.exitCode = await runSessionStatus(id, opts);
  });

  withJson(
    session
      .command("title")
      .description("Set or clear the activity title that viewers show for a session")
      .argument("<id>", "session id")
      .argument("[title]", "short activity title")
      .option("--clear", "remove the title"),
  ).action(async (id, title, opts) => {
    process.exitCode = await runSessionTitle(id, title, opts);
  });

  withJson(
    session
      .command("destroy")
      .description("Stop processes and remove runtime data; retain session logs")
      .argument("[id]", "session id")
      .option("--all", "destroy all sessions"),
  ).action(async (id, opts) => {
    process.exitCode = await runSessionDestroy(id, opts);
  });

  withJson(
    session.command("prune")
      .description("Explicitly delete retained logs of destroyed sessions; keep active/error records and unknown data")
      .option("--older-than <duration>", "age since teardown, e.g. 7d (positive integer with s, m, h, d or w)")
      .option("--all-stopped", "delete all eligible retained session logs, regardless of age"),
  ).action(async (opts) => {
    process.exitCode = await runSessionPrune(opts);
  });
}

function registerProfileCommands(program: Command): void {
  const profile = program.command("profile").description("Manage persistent browser login profiles");
  withJson(profile.command("list").description("Show profile name, size, last use, and holding session"))
    .action(async (opts) => {
      process.exitCode = await runProfileList(opts);
    });
  withJson(
    profile.command("delete")
      .argument("<name>")
      .description("Delete a profile and its stored logins")
      .option("--yes", "confirm deletion without prompting"),
  ).action(async (name, opts) => {
    process.exitCode = await runProfileDelete(name, opts);
  });
}

function registerWatchAndBrowserCommands(program: Command): void {
  withJson(
    withDesktopSession(
      program
        .command("watch")
        .description("Watch a running desktop-capable session read-only")
        .option(
          "--control",
          "pause agent input and grant a temporary writable viewer (supervised human takeover)",
        ),
    ),
  ).action(async (opts) => {
    process.exitCode = await runWatch(opts);
  });

  const takeover = program
    .command("takeover")
    .description("Inspect supervised human-takeover state for a session");

  withJson(
    withDesktopSession(
      takeover
        .command("status")
        .description("Show whether a session is under human control"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runTakeoverStatus(opts);
  });

  // Internal, undocumented commands spawned by pickforge-lab itself — not a
  // supported public CLI surface.
  const internal = program.command("internal", { hidden: true });

  internal
    .command("viewer-host", { hidden: true })
    .requiredOption("--session <id>", "session id")
    .requiredOption("--binary <path>", "native viewer binary")
    .requiredOption("--viewer-version <version>", "expected viewer version")
    .option("--control", "take control when the viewer is ready")
    .action(async (opts) => { process.exitCode = await runViewerHost(opts); });

  internal
    .command("viewer-bridge", { hidden: true })
    .requiredOption("--session <id>", "session id")
    .action(async (opts) => {
      process.exitCode = await runViewerBridge(opts);
    });

  internal
    .command("takeover-watchdog")
    .description(
      "Actively reclaim a writable VNC session if its human lease goes " +
        "stale; spawned detached by `watch --control`, not meant to be run directly",
    )
    .requiredOption("--session <id>", "session id")
    .requiredOption("--lease <leaseId>", "lease id to watch")
    .option("--interval <ms>", "poll interval in ms")
    .action(async (opts) => {
      process.exitCode = await runTakeoverWatchdog(opts);
    });

  const browser = program
    .command("browser")
    .description("Connect agent browser tooling to the active Pickforge browser");

  browser
    .command("devtools-mcp")
    .description("Relay Chrome DevTools MCP over stdio")
    .option("--project-dir <dir>", "project directory (defaults to cwd)")
    .action(async (opts) => {
      process.exitCode = await runBrowserDevtoolsMcp(opts);
    });
}

function registerDesktopWindowCommands(desktop: Command): void {
  withJson(withDesktopSession(desktop.command("windows")
    .description("List visible windows with identity, geometry and input focus")))
    .action(async (opts) => { process.exitCode = await runDesktopWindows(opts); });
  withJson(withDesktopSession(desktop.command("focus")
    .description("Focus a window by id or exact name; reject ambiguous names")
    .option("--id <id>", "positive decimal X11 window id")
    .option("--name <name>", "exact window name")
    .option("--timeout <ms>", "focus confirmation deadline (1-10000ms, default 2000)")))
    .action(async (opts) => { process.exitCode = await runDesktopFocus(opts); });
}

function registerDesktopLaunchCommands(desktop: Command): void {
  withJson(
    withDesktopSession(
      desktop
        .command("launch")
        .description("Launch an app inside the desktop session")
        .argument("<command>", "executable to launch")
        .argument("[args...]", "arguments for the executable (use -- before flags)")
        .option("--cwd <dir>", "working directory for the app")
        .option(
          "--wait-window <pattern>",
          "wait for a window whose name contains the pattern",
        )
        .option(
          "--window-timeout <ms>",
          "maximum time to wait for --wait-window (default 10000)",
        ),
    ),
  ).action(async (command, args, opts) => {
    process.exitCode = await runDesktopLaunch(command, args, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("exec")
        .description(
          "Start a command in the desktop session and wait for a client window",
        )
        .argument("<command>", "executable to start")
        .argument("[args...]", "arguments for the executable (use -- before flags)")
        .option("--cwd <dir>", "working directory for the command")
        .option(
          "--window-timeout <ms>",
          "maximum time to wait for a client window (default 30000)",
        ),
    ),
  ).action(async (command, args, opts) => {
    process.exitCode = await runDesktopExec(command, args, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("env")
        .description("Print shell exports and unsets for the desktop session"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runDesktopEnv(opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("screenshot")
        .description("Capture the desktop display into a run (or --out path)")
        .option("--out <path>", "write to an explicit path instead of a run")
        .option("--run <slug>", "run slug (default: desktop)"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runDesktopScreenshot(opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("wait")
        .description(
          "Wait for a screen pixel change, sampled stability, or window name",
        )
        .option(
          "--changed-from <path>",
          "wait until pixels differ from this PNG",
        )
        .option(
          "--stable <ms>",
          "wait until sampled pixels stay unchanged for this many ms",
        )
        .option(
          "--window <pattern>",
          "wait for a window whose name contains the pattern",
        )
        .option(
          "--timeout <ms>",
          "maximum wait including captures (default 10000, max 300000)",
        ),
    ),
  ).action(async (opts) => {
    process.exitCode = await runDesktopWait(opts);
  });
}

function registerDesktopPointerCommands(desktop: Command): void {
  withJson(
    withDesktopSession(
      desktop
        .command("click")
        .description("Click at the given coordinates")
        .argument("<x>", "x coordinate")
        .argument("<y>", "y coordinate")
        .option("--button <n>", "mouse button (1-9, default 1)"),
    ),
  ).action(async (x, y, opts) => {
    process.exitCode = await runDesktopClick(x, y, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("move")
        .description("Move the pointer to the given coordinates (hover)")
        .argument("<x>", "x coordinate")
        .argument("<y>", "y coordinate"),
    ),
  ).action(async (x, y, opts) => {
    process.exitCode = await runDesktopMove(x, y, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("scroll")
        .description(
          "Scroll by wheel steps (positive deltaY: down, negative: up; " +
            "positive deltaX: right; use -- before negative values)",
        )
        .argument("<deltaX>", "horizontal wheel steps (positive: right)")
        .argument("<deltaY>", "vertical wheel steps (positive: down)")
        .option("--at <x,y>", "move the pointer there before scrolling"),
    ),
  ).action(async (deltaX, deltaY, opts) => {
    process.exitCode = await runDesktopScroll(deltaX, deltaY, opts);
  });
}

function registerDesktopInputCommands(desktop: Command): void {
  withJson(
    withDesktopSession(
      desktop
        .command("drag")
        .description("Press, move, and release the mouse between two points")
        .argument("<fromX>", "start x coordinate")
        .argument("<fromY>", "start y coordinate")
        .argument("<toX>", "end x coordinate")
        .argument("<toY>", "end y coordinate")
        .option("--button <n>", "mouse button (1-9, default 1)")
        .option("--duration <ms>", "total drag duration in ms (default 300)"),
    ),
  ).action(async (fromX, fromY, toX, toY, opts) => {
    process.exitCode = await runDesktopDrag(fromX, fromY, toX, toY, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("double-click")
        .description("Double-click at the given coordinates")
        .argument("<x>", "x coordinate")
        .argument("<y>", "y coordinate")
        .option("--button <n>", "mouse button (1-9, default 1)")
        .option("--interval <ms>", "delay between the clicks in ms (default 100)"),
    ),
  ).action(async (x, y, opts) => {
    process.exitCode = await runDesktopDoubleClick(x, y, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("type")
        .description("Type text into the focused window")
        .argument("<text>", "text to type"),
    ),
  ).action(async (text, opts) => {
    process.exitCode = await runDesktopType(text, opts);
  });

  withJson(
    withDesktopSession(
      desktop
        .command("key")
        .description('Press a key or chord (e.g. "Return", "ctrl+s")')
        .argument("<keys>", "key or chord to press"),
    ),
  ).action(async (keys, opts) => {
    process.exitCode = await runDesktopKey(keys, opts);
  });
}

function registerDesktopCommands(program: Command): void {
  const desktop = program
    .command("desktop")
    .description("Drive the desktop (X11) lab session");
  registerDesktopWindowCommands(desktop);
  registerDesktopLaunchCommands(desktop);
  registerDesktopPointerCommands(desktop);
  registerDesktopInputCommands(desktop);
}

function registerAndroidSessionCommands(android: Command): void {
  withJson(
    withProjectDir(
      android
        .command("start")
        .description("Start an Android emulator session (alias for session create)")
        .option("--avd-name <name>", "Android AVD name")
        .option("--cold-boot", "skip the AVD's saved state (emulator -no-snapshot-load)")
        .option(
          "--read-only",
          "share the AVD with another running emulator (emulator -read-only)",
        ),
    ),
  ).action(async (opts) => {
    process.exitCode = await runSessionCreate({ ...opts, type: "android" });
  });

  withJson(
    withAndroidTarget(
      android
        .command("install-apk")
        .description("Install an APK on the device")
        .argument("<apk>", "path to the APK")
        .option(
          "--wait-ready <seconds>",
          "wait until guest lowmemorykiller is quiet before installing (0 or omitted: no wait)",
        ),
    ),
  ).action(async (apk, opts) => {
    process.exitCode = await runAndroidInstallApk(apk, opts);
  });

  withJson(
    withAndroidTarget(
      android
        .command("launch-app")
        .description("Launch an app by package name")
        .argument("<package>", "application package name")
        .option("--activity <activity>", 'activity to start (e.g. ".MainActivity")')
        .option(
          "--wait-ready <seconds>",
          "wait until guest lowmemorykiller is quiet before launching (0 or omitted: no wait)",
        ),
    ),
  ).action(async (packageName, opts) => {
    process.exitCode = await runAndroidLaunchApp(packageName, opts);
  });

  withJson(
    withAndroidTarget(
      android
        .command("screenshot")
        .description("Capture the device screen into a run (or --out path)")
        .option("--out <path>", "write to an explicit path instead of a run")
        .option("--run <slug>", "run slug (default: android)"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runAndroidScreenshot(opts);
  });
}

function registerAndroidInputCommands(android: Command): void {
  withJson(
    withAndroidTarget(
      android
        .command("tap")
        .description("Tap at the given coordinates")
        .argument("<x>", "x coordinate")
        .argument("<y>", "y coordinate"),
    ),
  ).action(async (x, y, opts) => {
    process.exitCode = await runAndroidTap(x, y, opts);
  });

  withJson(
    withAndroidTarget(
      android
        .command("swipe")
        .description("Swipe between two points; same points plus a duration is a long press")
        .argument("<x1>", "start x coordinate")
        .argument("<y1>", "start y coordinate")
        .argument("<x2>", "end x coordinate")
        .argument("<y2>", "end y coordinate")
        .argument("[durationMs]", "duration in milliseconds, 0-10000 (device default 300)"),
    ),
  ).action(async (x1, y1, x2, y2, durationMs, opts) => {
    process.exitCode = await runAndroidSwipe({ x1, y1, x2, y2 }, durationMs, opts);
  });

  withJson(
    withAndroidTarget(
      android
        .command("type")
        .description("Type text into the focused field")
        .argument("<text>", "text to type"),
    ),
  ).action(async (text, opts) => {
    process.exitCode = await runAndroidType(text, opts);
  });

  withJson(
    withAndroidTarget(
      android.command("back").description("Press the back button"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runAndroidBack(opts);
  });

  withJson(
    withAndroidTarget(
      android.command("home").description("Press the home button"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runAndroidHome(opts);
  });
}

function registerAndroidDiagnosticCommands(android: Command): void {
  withJson(
    withAndroidTarget(
      android
        .command("ui-tree")
        .description("Dump the UI hierarchy as XML")
        .option("--out <path>", "write the XML to a file instead of stdout"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runAndroidUiTree(opts);
  });

  withJson(
    withAndroidTarget(
      android
        .command("logcat")
        .description("Dump (or --clear) the device log with secrets redacted")
        .option("--lines <n>", "number of recent lines (default 500)")
        .option("--filter <spec>", 'logcat filter spec, e.g. "ActivityManager:I *:S"')
        .option("--clear", "clear the log buffer instead of dumping it"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runAndroidLogcat(opts);
  });

  withJson(
    withAndroidTarget(
      android
        .command("adb")
        .description(
          "Run a raw adb command (put adb flags after --); output is not redacted",
        )
        .argument("[args...]", "adb arguments"),
    ),
  ).action(async (args, opts) => {
    process.exitCode = await runAndroidAdb(args, opts);
  });
}

function registerAndroidCommands(program: Command): void {
  const android = program
    .command("android")
    .description("Drive the Android emulator lab session");
  registerAndroidSessionCommands(android);
  registerAndroidInputCommands(android);
  registerAndroidDiagnosticCommands(android);
}

function registerArtifactCommands(program: Command): void {
  const artifacts = program
    .command("artifacts")
    .description(
      "Inspect recorded run artifacts (default storage: ~/.pickforge/lab)",
    );

  withJson(withProjectDir(
    artifacts.command("outcome")
      .description("Record an explicit acceptance outcome")
      .argument("<runId>", "run id")
      .requiredOption("--scenario <text>", "scenario assessed")
      .requiredOption("--status <status>", "pass, fail, partial, or blocked")
      .option("--inspected <paths...>", "inspected run screenshot paths")
      .option("--step <text>", "step, repeatable", (value: string, previous: string[]) => [...previous, value], [])
      .option("--limitation <text>", "limitation, repeatable", (value: string, previous: string[]) => [...previous, value], [])
      .option("--revision <revision>", "revision assessed")
      .option("--notes <text>", "acceptance notes"),
  )).action(async (runId, opts) => {
    process.exitCode = await runArtifactsOutcome(runId, opts);
  });

  withJson(
    withProjectDir(
      artifacts.command("list").description("List recorded runs"),
    ),
  ).action(async (opts) => {
    process.exitCode = await runArtifactsList(opts);
  });

  withJson(
    withProjectDir(
      artifacts
        .command("open")
        .description("Print (and open, when a display is available) a run directory")
        .argument("<runId>", "run id"),
    ),
  ).action(async (runId, opts) => {
    process.exitCode = await runArtifactsOpen(runId, opts);
  });

  withJson(
    withProjectDir(
      artifacts
        .command("report")
        .description("Render a report for a run (default: latest)")
        .argument("[runId]", "run id")
        .option("--finalize-orphans", "Recover orphaned evidence and session indexes in the configured storage root; stop producers first"),
    ),
  ).action(async (runId, opts) => {
    process.exitCode = await runArtifactsReport(runId, opts);
  });

  withJson(withProjectDir(artifacts.command("export")
    .description("Export derived frames and a pointer track for a lab evidence run")
    .argument("[runId]", "run id (default: latest)")
    .option("--video", "Also create a slideshow with ffmpeg")
    .option("--frame-ms <ms>", "Still frame duration, 40 to 60000 milliseconds (default: 1000)"),
  )).action(async (runId, opts) => {
    process.exitCode = await runArtifactsExport(runId, opts);
  });
}

function registerAgentListCommands(agents: Command): void {
  withJson(
    agents
      .command("list")
      .description("List known agents and their registration status")
      .option(
        "--config-path <agent>=<path>",
        "agent config file override, repeatable (e.g. cursor=/tmp/mcp.json)",
        collectConfigPath,
        [] as string[],
      ),
  ).action(async (opts) => {
    process.exitCode = await runAgentsList(opts);
  });
}

function registerAgentLinkCommands(agents: Command): void {
  for (const [verb, description] of [
    ["install", "Register the pickforge-lab MCP server with an agent"],
    ["link", "Register the pickforge-lab MCP server with an agent (alias of install)"],
  ] as const) {
    withJson(
      agents
        .command(verb)
        .description(description)
        .argument("<agent>", "agent name (codex, claude-code, cursor, pi)")
        .option(
          "--config-path <path>",
          "agent config file (overrides the default location)",
        )
        .option(
          "--browser",
          "also register the pickforge-lab-browser DevTools MCP server " +
            "(it needs a live browser session; existing entries are kept as-is without this flag)",
        ),
    ).action(async (agent, opts) => {
      process.exitCode = await runAgentsLink(agent, opts);
    });
  }

  withJson(
    agents
      .command("unlink")
      .description("Remove the pickforge-lab MCP server entry from an agent config")
      .argument("<agent>", "agent name (codex, claude-code, cursor, pi, or custom)")
      .option(
        "--config-path <path>",
        "agent config file (overrides the default location)",
      ),
  ).action(async (agent, opts) => {
    process.exitCode = await runAgentsUnlink(agent, opts);
  });
}

function registerAgentDoctorCommands(agents: Command): void {
  withJson(
    agents
      .command("doctor")
      .description(
        "Check agent registrations for broken symlinks and stale config",
      )
      .option(
        "--config-path <agent>=<path>",
        "agent config file override, repeatable (e.g. cursor=/tmp/mcp.json)",
        collectConfigPath,
        [] as string[],
      ),
  ).action(async (opts) => {
    process.exitCode = await runAgentsDoctorCommand(opts);
  });

  withJson(
    agents
      .command("add")
      .description("Store a custom agent MCP config snippet under the Pickforge home's agents dir")
      .requiredOption("--name <name>", "custom agent name")
      .requiredOption(
        "--mcp-command <command>",
        'MCP server command, split on whitespace (e.g. "pickforge-lab mcp serve")',
      )
      .option("--force", "overwrite an existing custom agent with the same name"),
  ).action(async (opts) => {
    process.exitCode = await runAgentsAdd(opts);
  });
}

function registerAgentCommands(program: Command): void {
  const agents = program
    .command("agents")
    .description("Register the Pickforge MCP server with coding agents");
  registerAgentListCommands(agents);
  registerAgentLinkCommands(agents);
  registerAgentDoctorCommands(agents);
}

function registerMcpCommands(program: Command): void {
  const mcp = program
    .command("mcp")
    .description("Model Context Protocol server");

  mcp
    .command("serve")
    .description("Serve Pickforge tools over MCP (stdio)")
    .action(async () => {
      process.exitCode = await runMcpServe({ viewerLauncher: nativeViewerLauncher(
        fileURLToPath(new URL("./pickforge-lab.js", import.meta.url)),
      ) });
    });
}

function registerUpdateCommand(program: Command): void {
  program
    .command("update")
    .description(
      "Install the latest published release when its manifest has a valid " +
        "signature: the npm package and the Rust binaries next to pickforge-lab. " +
        "Pickforge never updates on its own.",
    )
    .option("--check", "report the latest release and change nothing")
    .option("--json", "machine-readable output")
    .action(async (opts) => {
      process.exitCode = await runUpdate(opts, {
        fetch: fetchRelease,
        publicKey: UPDATE_PUBLIC_KEY,
        current: version,
        packageRoot,
        platform: process.platform,
        arch: process.arch,
        run: runPackageManager,
        env: process.env,
      });
    });
}

/**
 * Commands that never look for a release and never print the notice: the
 * servers, the internal commands, and the two that report on updates.
 */
const NO_UPDATE_NOTICE = new Set([
  "internal",
  "mcp",
  "update",
  "doctor",
  "browser devtools-mcp",
]);

/** Whether a command, or the group it is in, is in `NO_UPDATE_NOTICE`. */
export function withoutNotice(action: Command): boolean {
  const names: string[] = [];
  for (let command = action; command.parent !== null; command = command.parent) {
    names.unshift(command.name());
  }
  return NO_UPDATE_NOTICE.has(names[0] ?? "") || NO_UPDATE_NOTICE.has(names.join(" "));
}

/** After a text command that passed, tells the user about a newer release. */
async function updateNotice(action: Command): Promise<void> {
  const failed = process.exitCode !== undefined && process.exitCode !== 0;
  if (failed || action.opts().json === true || withoutNotice(action)) {
    return;
  }
  await afterCommand({
    fetch: fetchForNotice,
    publicKey: UPDATE_PUBLIC_KEY,
    current: version,
    env: process.env,
    now: Date.now,
    installed: findInstall(packageRoot) !== undefined,
    note: (line) => console.error(`note: ${line}`),
  });
}

export function buildProgram(): Command {
  const program = new Command()
    .name("pickforge-lab")
    .description(
      "Linux-only Xvfb desktop and Android APK/emulator lab for coding agents",
    )
    .version(version)
    .addHelpText("after", `
Support: verified Linux x86_64 desktop and API 37 x86_64 Android emulator journeys.
Android: SDK, ADB, emulator, system image, dedicated AVD and working KVM required
for the tested setup. Beta.1: 3072 MiB guest RAM passed once; 2 GB failed twice.
3 GB is not a portable minimum or automatic default.
Headed Chrome/Chromium lab: available, but public browser journey unverified.
macOS arm64: Rust pickforge doctor/init/evidence only, no lab.
Verified harnesses: Claude Code, Codex, Pi (requires pi-mcp-adapter).
React Native, native iOS, Windows lab and unlisted combinations: unsupported
by the published evidence. See https://github.com/pickforge/pickforge#support-matrix
Fatal-error telemetry (CLI and MCP server): disabled by default, with no Sentry
initialization or telemetry network traffic. Only PICKFORGE_TELEMETRY=1, true,
or on enables it (case-insensitive; surrounding whitespace ignored). Any other
value or unset disables it. Enabled reports send redacted error messages and
stack traces (which may include command output), plus OS, Node.js, and app
versions to Sentry. No product analytics, breadcrumbs, or performance tracing.
In 0.7.1, PICKLAB_TELEMETRY is still a fallback only when PICKFORGE_TELEMETRY is unset,
with the same values and one deprecation warning per process.
Update check: a global install asks GitHub for the latest release at most once
in 24 hours, after a text command, and prints one note when a newer one exists.
CI or any value of PICKFORGE_NO_UPDATE_CHECK turns it off. Nothing updates on
its own: pickforge-lab update installs the release.
`);

  registerProvisioningCommands(program);
  registerSessionCommands(program);
  registerProfileCommands(program);
  registerWatchAndBrowserCommands(program);
  registerDesktopCommands(program);
  registerAndroidCommands(program);
  registerArtifactCommands(program);
  registerAgentCommands(program);
  registerMcpCommands(program);
  registerUpdateCommand(program);
  program.hook("postAction", async (_program, action) => updateNotice(action));
  return program;
}
