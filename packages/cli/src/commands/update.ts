import { update, type UpdateDeps } from "../update/install.js";
import { remember } from "../update/notice.js";
import { runReported, type CommandResult } from "./shared.js";

export interface UpdateCliOptions {
  check?: boolean;
  json?: boolean;
}

export async function runUpdate(
  opts: UpdateCliOptions,
  deps: UpdateDeps,
): Promise<number> {
  return runReported(opts, async (): Promise<CommandResult> => {
    const result = await update(deps, opts.check === true);
    remember(
      deps.env,
      Date.now(),
      result.status === "available" ? result.latest : undefined,
    );
    switch (result.status) {
      case "current":
        return {
          data: { ...result },
          lines: [`pickforge ${result.version} is up to date`],
        };
      case "mixed":
        return {
          data: { ...result },
          lines: [
            `the npm package is at the latest release, ${result.version}, but this install has ` +
              `${result.behind.join(" and ")} at another version; run 'pickforge-lab update'`,
          ],
        };
      case "available":
        return {
          data: { ...result },
          lines: [
            `pickforge ${result.latest} is available (this is ${result.current}); ` +
              "run 'pickforge-lab update'",
          ],
        };
      case "updated":
        return {
          data: { ...result },
          lines: [
            result.from === result.to
              ? `pickforge ${result.to}: replaced the binaries that reported another version`
              : `updated pickforge ${result.from} to ${result.to}`,
            ...result.kept.map((file) => `the previous version is kept at ${file}`),
            ...(result.skipped.length === 0
              ? []
              : [
                  `not installed next to pickforge-lab, so not updated: ${result.skipped.join(", ")}`,
                ]),
          ],
        };
    }
  });
}
