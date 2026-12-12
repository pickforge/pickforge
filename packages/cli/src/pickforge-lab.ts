#!/usr/bin/env node
import { captureFatal, initTelemetry } from "./telemetry.js";
import { tryFastDispatch } from "./fast-dispatch.js";

await initTelemetry();

try {
  const fastExit = await tryFastDispatch();
  if (fastExit !== undefined) {
    process.exitCode = fastExit;
  } else {
    const { buildProgram } = await import("./program.js");
    await buildProgram().parseAsync();
  }
} catch (error) {
  await captureFatal(error);
  console.error(
    `error: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
