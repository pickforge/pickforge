export type EnvLike = Record<string, string | undefined>;

const warnedLegacyNames = new Set<string>();

/**
 * Read a BRONTES_* variable, falling back silently to PICKFORGE_* and then to
 * its deprecated PICKLAB_* name (warning once per process).
 */
export function readPickforgeEnv(
  env: EnvLike,
  suffix: string,
): string | undefined {
  const brontesName = `BRONTES_${suffix}`;
  const brontes = env[brontesName];
  if (brontes !== undefined) {
    return brontes;
  }

  const currentName = `PICKFORGE_${suffix}`;
  const current = env[currentName];
  if (current !== undefined) {
    return current;
  }

  const legacyName = `PICKLAB_${suffix}`;
  const legacy = env[legacyName];
  if (legacy !== undefined && !warnedLegacyNames.has(legacyName)) {
    warnedLegacyNames.add(legacyName);
    console.error(`warning: ${legacyName} is deprecated; use ${currentName} instead`);
  }
  return legacy;
}
