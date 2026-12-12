import type {
  McpServer,
  ServerContext as SdkServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  createAndroidSession,
  destroyAndroidSession,
  getAndroidSessionStatus,
  teardownAndroidSession,
} from "@pickforge/lab-android";
import {
  createBrowserSession,
  listBrowserProfiles,
  BROWSER_PROFILE_NAME,
  destroyBrowserSession,
  getBrowserSessionStatus,
  teardownBrowserSession,
} from "@pickforge/lab-browser";
import {
  createLocalSessions,
  destroyLocalSessions,
  getSession,
  listSessions,
  loadConfig,
  loadGlobalConfig,
  localSessionStatusEntry,
  parseSessionTitle,
  reapDeadRunningSessions,
  SESSION_TITLE_MAX_CHARS,
  setSessionTitle,
  type LocalSessionCreateRuntime,
  type LocalSessionDestroyRuntime,
  type LocalSessionLifecycle,
  type LocalSessionStatusEntry,
  type LocalSessionStatusRuntime,
  type LocalSessionSummary,
  type LocalSessionTeardownRuntime,
  type SessionRecord,
} from "@pickforge/lab-core";
import {
  createDesktopSession,
  destroyDesktopSession,
  getDesktopSessionStatus,
  teardownDesktopSession,
} from "@pickforge/lab-desktop-linux";
import { runTool, type ServerContext } from "../context.js";
import { withMcpEvidence } from "../evidence.js";

export interface SessionLifecycle extends LocalSessionLifecycle {
  onProgress?: (message: string) => void;
}

export function progressReporter(
  context: SdkServerContext,
): ((message: string) => void) | undefined {
  const progressToken = context.mcpReq._meta?.progressToken;
  if (progressToken === undefined) {
    return undefined;
  }
  let progress = 0;
  return (message: string) => {
    progress += 1;
    void context.mcpReq
      .notify({
        method: "notifications/progress",
        params: { progressToken, progress, message },
      })
      .catch(() => {});
  };
}

function createRuntime(
  ctx: ServerContext,
  args: {
    width?: number;
    height?: number;
    vnc?: boolean;
    vncControl?: boolean;
    inheritHome?: boolean;
    profile?: string;
    avdName?: string;
    coldBoot?: boolean;
    readOnly?: boolean;
  },
  lifecycle: SessionLifecycle,
  title: string | undefined,
): LocalSessionCreateRuntime {
  const titled = title === undefined ? {} : { title };
  return {
    desktop: {
      create: () =>
        createDesktopSession({
          projectDir: ctx.projectDir,
          registryEnv: ctx.env,
          env: ctx.env,
          width: args.width,
          height: args.height,
          vnc: args.vnc,
          vncControl: args.vncControl,
          inheritHome: args.inheritHome,
          ...titled,
        }),
      destroy: (id) => destroyDesktopSession(id, ctx.env),
    },
    browser: {
      create: () =>
        createBrowserSession({
          projectDir: ctx.projectDir,
          registryEnv: ctx.env,
          env: ctx.env,
          width: args.width,
          height: args.height,
          signal: lifecycle.signal,
          profile: args.profile,
          ...titled,
        }),
    },
    android: {
      create: async () => {
        const config = await loadConfig(ctx.projectDir, ctx.env);
        const avdName = args.avdName ?? config.android?.avdName;
        return createAndroidSession({
          projectDir: ctx.projectDir,
          registryEnv: ctx.env,
          env: ctx.env,
          onProgress: lifecycle.onProgress,
          signal: lifecycle.signal,
          ...titled,
          ...(avdName === undefined ? {} : { avdName }),
          configBackend: config.android?.backend,
          ...(args.coldBoot === true ? { coldBoot: true } : {}),
          ...(args.readOnly === true ? { readOnly: true } : {}),
        });
      },
    },
  };
}

function statusRuntime(ctx: ServerContext): LocalSessionStatusRuntime {
  return {
    desktop: { status: (id) => getDesktopSessionStatus(id, ctx.env) },
    browser: { status: (id) => getBrowserSessionStatus(id, ctx.env) },
    android: {
      status: (id) => getAndroidSessionStatus(id, ctx.env, { env: ctx.env }),
    },
  };
}

function destroyRuntime(
  ctx: ServerContext,
  signal: AbortSignal,
): LocalSessionDestroyRuntime {
  return {
    desktop: { destroy: (id) => destroyDesktopSession(id, ctx.env, { signal }) },
    browser: { destroy: (id) => destroyBrowserSession(id, ctx.env, { signal }) },
    android: {
      destroy: (id) => destroyAndroidSession(id, ctx.env, { env: ctx.env }, { signal }),
    },
  };
}

function reaperRuntime(ctx: ServerContext): LocalSessionTeardownRuntime {
  return {
    desktop: {
      teardown: (id, finalize, options) =>
        teardownDesktopSession(id, ctx.env, finalize, options),
    },
    browser: {
      teardown: (id, finalize, options) =>
        teardownBrowserSession(id, ctx.env, finalize, options),
    },
    android: {
      teardown: (id, finalize, options) =>
        teardownAndroidSession(id, ctx.env, { env: ctx.env }, finalize, options),
    },
  };
}

export async function createSessions(
  ctx: ServerContext,
  args: {
    type?: "desktop" | "android" | "desktop+android" | "browser";
    width?: number;
    height?: number;
    vnc?: boolean;
    vncControl?: boolean;
    inheritHome?: boolean;
    profile?: string;
    avdName?: string;
    coldBoot?: boolean;
    readOnly?: boolean;
    title?: string;
  },
  lifecycle: SessionLifecycle = {},
): Promise<LocalSessionSummary[]> {
  if (args.profile !== undefined && args.type !== "browser") {
    throw new Error("profile requires type browser");
  }
  const title = args.title === undefined ? undefined : parseSessionTitle(args.title);
  await reapDeadRunningSessions(ctx.env, reaperRuntime(ctx));
  return createLocalSessions(
    args.type ?? "desktop",
    createRuntime(ctx, args, lifecycle, title),
    lifecycle,
  );
}

export async function recordCreatedSessionsEvidence(
  ctx: ServerContext,
  sessions: readonly LocalSessionSummary[],
  tool: "session_create" | "android_start",
): Promise<void> {
  for (const session of sessions) {
    await withMcpEvidence(
      ctx,
      {
        sessionId: session.id,
        tool,
        target: { name: session.type },
      },
      async () => ({ data: {} }),
    );
  }
}

export async function sessionStatusEntry(
  ctx: ServerContext,
  record: SessionRecord,
): Promise<LocalSessionStatusEntry> {
  const entry = await localSessionStatusEntry(record, statusRuntime(ctx));
  if (entry.viewer !== undefined) {
    const globalConfig = await loadGlobalConfig(ctx.env);
    entry.viewer.hostGuiLaunchSupported = globalConfig.viewer?.mode === "auto" &&
      ctx.viewerLauncher !== undefined && await ctx.viewerLauncher.available(ctx.env);
  }
  return entry;
}

const TITLE_DESCRIPTION =
  `Short activity title for the person watching, such as "Pickforge GitHub issues". ` +
  `At most ${SESSION_TITLE_MAX_CHARS} characters. The session id stays your tag for the session.`;

function registerSessionTitleTool(
  server: McpServer,
  ctx: ServerContext,
): void {
  server.registerTool(
    "session_title",
    {
      title: "Set session title",
      description:
        "Set the activity title that the viewer shows for a session. Set it when the session starts " +
        "and update it when the task changes, so the person watching can tell sessions apart. " +
        "An empty title clears it.",
      inputSchema: {
        sessionId: z.string().min(1).describe("Session id"),
        title: z.string().describe(TITLE_DESCRIPTION),
      },
    },
    (args) =>
      runTool(async () => {
        if (await getSession(args.sessionId, ctx.env) === undefined) {
          throw new Error(`Session not found: ${args.sessionId}`);
        }
        const record = await setSessionTitle(args.sessionId, args.title, ctx.env);
        return { data: { sessionId: record.id, title: record.title ?? null } };
      }),
  );
}

function registerSessionCreateTool(
  server: McpServer,
  ctx: ServerContext,
): void {
  server.registerTool(
    "session_create",
    {
      title: "Create lab session",
      description:
        "Create an isolated lab session: a virtual desktop display (Xvfb), " +
        "headed Chrome/Chromium browser, and/or an Android emulator. Defaults to type \"desktop\".",
      inputSchema: {
        type: z
          .enum(["desktop", "android", "desktop+android", "browser"])
          .optional()
          .describe('Session type (default "desktop")'),
        title: z.string().optional().describe(TITLE_DESCRIPTION),
        width: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Desktop display width in pixels"),
        height: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Desktop display height in pixels"),
        vnc: z
          .boolean()
          .optional()
          .describe("Expose the desktop display over read-only VNC"),
        vncControl: z
          .boolean()
          .optional()
          .describe(
            "Expose writable VNC for explicit manual secret entry; input is not coordinated with the agent",
          ),
        inheritHome: z.boolean().optional().describe(
          "Desktop only: consent to the caller's HOME/XDG homes for this session (immutable). Default is private. Human takeover remains available and pauses agent actions.",
        ),
        profile: z.string().regex(BROWSER_PROFILE_NAME).optional().describe("Browser only: persistent named login profile"),
        avdName: z.string().min(1).optional().describe("Android AVD name"),
        coldBoot: z
          .boolean()
          .optional()
          .describe("Skip the AVD's saved state (emulator -no-snapshot-load)"),
        readOnly: z
          .boolean()
          .optional()
          .describe(
            "Share the AVD with another running emulator (emulator -read-only)",
          ),
      },
    },
    (args, extra) =>
      runTool(async () => {
        const sessions = await createSessions(ctx, args, {
          onProgress: progressReporter(extra),
          signal: extra.mcpReq.signal,
        });
        await recordCreatedSessionsEvidence(ctx, sessions, "session_create");
        return { data: { sessions } };
      }),
  );
}

function registerSessionStatusTool(
  server: McpServer,
  ctx: ServerContext,
): void {
  server.registerTool(
    "session_status",
    {
      title: "Session status",
      description:
        "Show liveness for one session (by id) or for all known sessions.",
      inputSchema: {
        sessionId: z.string().min(1).optional().describe("Session id"),
      },
    },
    (args) =>
      runTool(async () => {
        let records: SessionRecord[];
        if (args.sessionId !== undefined) {
          const record = await getSession(args.sessionId, ctx.env);
          if (record === undefined) {
            throw new Error(`Session not found: ${args.sessionId}`);
          }
          records = [record];
        } else {
          records = await listSessions(ctx.env);
        }
        const sessions: Array<Record<string, unknown>> = [];
        for (const record of records) {
          sessions.push(await sessionStatusEntry(ctx, record));
        }
        return { data: { sessions } };
      }),
  );
}

async function resolveDestroyTargets(
  ctx: ServerContext,
  args: { sessionId?: string; all?: boolean },
): Promise<SessionRecord[]> {
  if (args.sessionId !== undefined && args.all === true) {
    throw new Error('Pass either "sessionId" or "all", not both');
  }
  if (args.sessionId === undefined && args.all !== true) {
    throw new Error('Pass a "sessionId" or set "all" to true');
  }
  if (args.sessionId === undefined) {
    return listSessions(ctx.env);
  }
  const record = await getSession(args.sessionId, ctx.env);
  if (record === undefined) {
    throw new Error(`Session not found: ${args.sessionId}`);
  }
  return [record];
}

function registerSessionDestroyTool(
  server: McpServer,
  ctx: ServerContext,
): void {
  server.registerTool(
    "session_destroy",
    {
      title: "Destroy lab session",
      description:
        "Stop processes and remove runtime data; retain session logs. Pass a session id, or " +
        "all=true to destroy every session. Use pickforge-lab session prune to delete retained logs.",
      inputSchema: {
        sessionId: z.string().min(1).optional().describe("Session id"),
        all: z.boolean().optional().describe("Destroy all sessions"),
      },
    },
    (args, extra) =>
      runTool(async () => {
        const records = await resolveDestroyTargets(ctx, args);
        const { destroyed, errors } = await destroyLocalSessions(
          records,
          destroyRuntime(ctx, extra.mcpReq.signal),
          {
            env: ctx.env,
            signal: extra.mcpReq.signal,
            aroundDestroy: (record, destroy) =>
              withMcpEvidence(
                ctx,
                {
                  sessionId: record.id,
                  tool: "session_destroy",
                  target: { name: record.type },
                  refreshReportAfterRecord: true,
                },
                async () => {
                  await destroy();
                  return { data: {} };
                },
              ).then(() => undefined),
          },
        );
        return { data: { destroyed }, errors };
      }),
  );
}

export function registerSessionTools(
  server: McpServer,
  ctx: ServerContext,
): void {
  server.registerTool("profile_list", {
    title: "List browser profiles",
    description: "List persistent browser profiles with size, last use, and holding session.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false },
  }, () => runTool(async () => ({ data: { profiles: await listBrowserProfiles(ctx.env) } })));
  registerSessionCreateTool(server, ctx);
  registerSessionStatusTool(server, ctx);
  registerSessionTitleTool(server, ctx);
  registerSessionDestroyTool(server, ctx);
}
