import fs from "node:fs";
import path from "node:path";
import type { EnvLike } from "./env-compat.js";

const MAX_PATH_SPLIT_ENTRIES = 128;
const MAX_LOOKUP_ENTRIES = 256;
/**
 * Positive lookup entries expire on a monotonic clock after this window so a
 * binary added earlier in `PATH` shadows a cached fallback automatically.
 * Negative lookups (`null`) are never cached, and cached hits verify
 * `isExecutableFile` before returning so installations, deletions, and `chmod`
 * changes take effect immediately.
 */
export const PATH_CACHE_REVALIDATE_MS = 2_000;

interface PathLookupEntry {
  resolved: string;
  expiresAt: number;
}

interface PathSplitEntry {
  dirs: string[];
  hasRelative: boolean;
}

const pathSplitCache = new Map<string, PathSplitEntry>();
const lookupCache = new Map<string, PathLookupEntry>();

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function splitPathDirs(pathValue: string): PathSplitEntry {
  const cached = pathSplitCache.get(pathValue);
  if (cached !== undefined) {
    lruSet(pathSplitCache, pathValue, cached, MAX_PATH_SPLIT_ENTRIES);
    return cached;
  }
  const seen = new Set<string>();
  const dirs: string[] = [];
  let hasRelative = false;
  for (const raw of pathValue.split(path.delimiter)) {
    if (raw === "" || seen.has(raw)) continue;
    seen.add(raw);
    dirs.push(raw);
    if (!path.isAbsolute(raw)) hasRelative = true;
  }
  const entry: PathSplitEntry = { dirs, hasRelative };
  lruSet(pathSplitCache, pathValue, entry, MAX_PATH_SPLIT_ENTRIES);
  return entry;
}

function safeCwd(): string | null {
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

function buildLookupKey(pathValue: string, name: string, hasRelative: boolean): string | null {
  if (!hasRelative) return `${pathValue}\0${name}`;
  const cwd = safeCwd();
  return cwd === null ? null : `${pathValue}\0${cwd}\0${name}`;
}

/**
 * Resolve an executable on `env.PATH`, using a bounded positive-hit LRU cache
 * with single-path executability validation and monotonic TTL expiration.
 */
export function findOnPath(
  name: string,
  env: EnvLike = process.env,
): string | null {
  if (name === "") return null;
  const pathValue = env.PATH ?? "";
  if (pathValue === "") return null;

  const { dirs, hasRelative } = splitPathDirs(pathValue);
  const monoNow = performance.now();
  const key = buildLookupKey(pathValue, name, hasRelative);
  if (key !== null) {
    const cached = lookupCache.get(key);
    if (cached !== undefined && monoNow < cached.expiresAt && isExecutableFile(cached.resolved)) {
      lruSet(lookupCache, key, cached, MAX_LOOKUP_ENTRIES);
      return cached.resolved;
    }
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) {
      if (key !== null) {
        lruSet(
          lookupCache,
          key,
          { resolved: candidate, expiresAt: monoNow + PATH_CACHE_REVALIDATE_MS },
          MAX_LOOKUP_ENTRIES,
        );
      }
      return candidate;
    }
  }
  if (key !== null) lookupCache.delete(key);
  return null;
}

/** Clear cached PATH lookup entries (e.g. after ENOENT spawn failure or in tests). */
export function clearPathLookupCache(): void {
  pathSplitCache.clear();
  lookupCache.clear();
}
