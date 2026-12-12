import { afterEach, describe, expect, it, vi } from "vitest";
import { readPickforgeEnv } from "../src/env-compat.js";

describe("readPickforgeEnv", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("prefers BRONTES_* over PICKFORGE_* and PICKLAB_* without warning", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = {
      BRONTES_UNIT_PRECEDENCE: "brontes",
      PICKFORGE_UNIT_PRECEDENCE: "pickforge",
      PICKLAB_UNIT_PRECEDENCE: "old",
    };
    expect(readPickforgeEnv(env, "UNIT_PRECEDENCE")).toBe("brontes");
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back silently to PICKFORGE_* when BRONTES_* is unset", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = {
      PICKFORGE_UNIT_ALIAS: "pickforge",
      PICKLAB_UNIT_ALIAS: "old",
    };
    expect(readPickforgeEnv(env, "UNIT_ALIAS")).toBe("pickforge");
    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back to the old variable and warns once per process", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const env = { PICKLAB_UNIT_LEGACY: "old" };
    expect(readPickforgeEnv(env, "UNIT_LEGACY")).toBe("old");
    expect(readPickforgeEnv(env, "UNIT_LEGACY")).toBe("old");
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "warning: PICKLAB_UNIT_LEGACY is deprecated; use PICKFORGE_UNIT_LEGACY instead",
    );
  });
});
