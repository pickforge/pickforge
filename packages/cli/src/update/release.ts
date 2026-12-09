import dns from "node:dns";
import { z } from "zod";
import { verifyMinisign } from "./minisign.js";

/**
 * The minisign public key that signs `update.json`. The secret half is the
 * `PICKFORGE_UPDATE_KEY` secret of the release workflow, which checks its
 * signature against this line.
 */
export const UPDATE_PUBLIC_KEY = "RWSa1Yc10JwwvQDesxm+iErBoVyt2cJhcM7CnP3oCpNNyD5XgzTFEkHZ";

const RELEASES = "https://github.com/pickforge/pickforge/releases";
/** The manifest of the latest published release. */
export const MANIFEST_URL = `${RELEASES}/latest/download/update.json`;
const MANIFEST_LIMIT = 64 * 1024;
const SIGNATURE_LIMIT = 4 * 1024;
const MAX_REDIRECTS = 5;

/** A file of one release, by the tag that the manifest names. */
export function downloadUrl(version: string, name: string): string {
  return `${RELEASES}/download/v${version}/${name}`;
}

/** Reads at most `limit` bytes from an HTTPS URL within `timeoutMs`. */
export type Fetch = (
  url: string,
  limit: number,
  timeoutMs: number,
) => Promise<Buffer>;

/** The network `Fetch`. Every hop of a redirect must be HTTPS. */
export function httpsFetch(userAgent: string): Fetch {
  return async (url, limit, timeoutMs) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let next = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!next.startsWith("https://")) {
        throw new Error(`${url} redirects to a URL that is not HTTPS`);
      }
      const response = await fetch(next, {
        redirect: "manual",
        signal,
        headers: { "user-agent": userAgent },
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel();
        next = new URL(location, next).toString();
        continue;
      }
      if (!response.ok || response.body === null) {
        await response.body?.cancel();
        throw new Error(`${url} answered with status ${response.status}`);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > limit) {
          throw new Error(`${url} is larger than ${limit} bytes`);
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    throw new Error(`${url} redirects more than ${MAX_REDIRECTS} times`);
  };
}

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const INSTALLED_VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * A `Fetch` that asks DNS for the host first, with a query that it can stop.
 * `fetch` uses the resolver of the system. That one cannot be stopped, and it
 * keeps the process alive until it gives up, long after the time limit. The
 * notice uses this, so a resolver that does not answer does not hold a
 * command.
 */
export function dnsFirst(fetch: Fetch): Fetch {
  return async (url, limit, timeoutMs) => {
    const started = Date.now();
    const host = new URL(url).hostname;
    const resolver = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 });
    const timer = setTimeout(() => resolver.cancel(), timeoutMs);
    try {
      await Promise.any([resolver.resolve4(host), resolver.resolve6(host)]);
    } catch {
      throw new Error(`DNS did not answer for ${host}`);
    } finally {
      clearTimeout(timer);
      resolver.cancel();
    }
    return fetch(url, limit, Math.max(1, timeoutMs - (Date.now() - started)));
  };
}

const manifestSchema = z.object({
  // The version becomes a part of the signature URL, so it must be `x.y.z`.
  version: z.string().regex(RELEASE_VERSION),
  assets: z.record(
    z.string(),
    z.object({
      size: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
});

/** A signed release: its version, and the size and SHA-256 of each file. */
export type Release = z.infer<typeof manifestSchema>;

/**
 * Whether `candidate` is a release that is newer than `current`. A candidate
 * with a prerelease part is never newer, and a release is newer than a
 * prerelease of the same version.
 */
export function isNewer(candidate: string, current: string): boolean {
  const next = RELEASE_VERSION.exec(candidate);
  const now = INSTALLED_VERSION.exec(current);
  if (next === null || now === null) {
    return false;
  }
  for (const part of [1, 2, 3]) {
    const difference = Number(next[part]) - Number(now[part]);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return now[4] !== undefined;
}

/**
 * The latest published release. Its manifest passed the signature check
 * against `publicKey`, and nothing else of the manifest is used before that
 * check. The signature comes from the tag that the manifest names. Both
 * requests together get `timeoutMs`.
 */
export async function latestRelease(
  fetch: Fetch,
  publicKey: string,
  timeoutMs: number,
): Promise<Release> {
  const deadline = Date.now() + timeoutMs;
  const body = await fetch(MANIFEST_URL, MANIFEST_LIMIT, timeoutMs);
  let manifest: Release;
  try {
    manifest = manifestSchema.parse(JSON.parse(body.toString("utf8")));
  } catch {
    throw new Error("update.json is not a release manifest");
  }
  const signature = await fetch(
    downloadUrl(manifest.version, "update.json.minisig"),
    SIGNATURE_LIMIT,
    Math.max(1, deadline - Date.now()),
  );
  verifyMinisign(body, signature.toString("utf8"), publicKey);
  return manifest;
}
