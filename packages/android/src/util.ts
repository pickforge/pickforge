export { findOnPath, isExecutableFile } from "@pickforge/lab-core";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
