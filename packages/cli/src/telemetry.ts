import { createRequire } from "node:module";
import type * as SentryNamespace from "@sentry/node";
import type { ErrorEvent } from "@sentry/node";
import {
  readPickforgeEnv,
  redactSecrets,
  type EnvLike,
} from "@pickforge/lab-core";

const DSN =
  "https://25cc6307aeca0d1d454e0af21bee5498@o4511699702317056.ingest.us.sentry.io/4511699813990400";

const ENABLE_VALUES = new Set(["1", "true", "on"]);
let enabled = false;
let generation = 0;
let sentry: typeof SentryNamespace | undefined;
let initPromise: Promise<void> | undefined;

export function telemetryEnabled(env: EnvLike = process.env): boolean {
  const value = readPickforgeEnv(env, "TELEMETRY")?.trim().toLowerCase();
  return ENABLE_VALUES.has(value ?? "");
}

export async function initTelemetry(env: EnvLike = process.env): Promise<void> {
  const currentGeneration = ++generation;
  enabled = telemetryEnabled(env);
  if (!enabled) {
    initPromise = undefined;
    return;
  }
  const run = (async () => {
    const loaded = sentry ?? await import("@sentry/node");
    sentry = loaded;
    if (currentGeneration !== generation || !enabled) {
      return;
    }
    const require = createRequire(import.meta.url);
    const { version } = require("../package.json") as { version: string };
    loaded.init({
      dsn: DSN,
      release: `@pickforge/brontes@${version}`,
      tracesSampleRate: 0,
      defaultIntegrations: false,
      integrations: [
        loaded.inboundFiltersIntegration(),
        loaded.functionToStringIntegration(),
        loaded.linkedErrorsIntegration(),
        loaded.dedupeIntegration(),
        loaded.onUncaughtExceptionIntegration(),
        loaded.onUnhandledRejectionIntegration({ mode: "strict" }),
        loaded.nodeContextIntegration(),
      ],
      beforeBreadcrumb: dropBreadcrumb,
      beforeSend: scrubEvent,
    });
  })();
  initPromise = run;
  await run;
}

export function dropBreadcrumb(): null {
  return null;
}

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  delete event.server_name;
  delete event.modules;
  if (event.contexts) {
    for (const key of Object.keys(event.contexts)) {
      if (key !== "os" && key !== "runtime") {
        delete event.contexts[key];
      }
    }
  }
  if (typeof event.message === "string") {
    event.message = redactSecrets(event.message);
  }
  for (const exception of event.exception?.values ?? []) {
    if (exception.value !== undefined) {
      exception.value = redactSecrets(exception.value);
    }
  }
  return event;
}

export async function captureFatal(err: unknown): Promise<void> {
  if (!enabled) {
    return;
  }
  await initPromise;
  if (!enabled || sentry === undefined) {
    return;
  }
  sentry.captureException(err);
  await sentry.flush(2000);
}
