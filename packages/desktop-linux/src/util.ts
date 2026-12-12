import { setTimeout as delay } from "node:timers/promises";
export { findOnPath } from "@pickforge/lab-core";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}
