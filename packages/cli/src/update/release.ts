import dns, { type LookupAddress } from "node:dns";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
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

export interface FetchOptions {
  /**
   * Ask DNS with queries that can be stopped, not with the resolver of the
   * system. That one cannot be stopped, and it keeps the process alive until
   * it gives up, long after the time limit. The notice sets this, so a
   * resolver that does not answer does not hold a command. These queries do
   * not read the hosts file. Such a request also goes around a proxy from
   * the environment, because Node.js resolves a proxy host with the resolver
   * of the system.
   */
  stoppableDns?: boolean;
}

/** After one address family answers, the other one gets this long. */
const OTHER_FAMILY_MS = 250;

/** A `lookup` for the requests of one `Fetch` call. `signal` stops its queries. */
function stoppableLookup(signal: AbortSignal): { lookup: LookupFunction; stop: () => void } {
  // One second for each try, so a second name server gets its turn in time.
  const resolver = new dns.promises.Resolver({ timeout: 1000, tries: 2 });
  const stop = (): void => resolver.cancel();
  signal.addEventListener("abort", stop, { once: true });
  const lookup: LookupFunction = (hostname, options, callback) => {
    const found: LookupAddress[][] = [[], []];
    const queries = [
      resolver.resolve4(hostname).then((list) => {
        found[0] = list.map((address) => ({ address, family: 4 }));
      }),
      resolver.resolve6(hostname).then((list) => {
        found[1] = list.map((address) => ({ address, family: 6 }));
      }),
    ];
    const pause = (): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, OTHER_FAMILY_MS).unref();
      });
    Promise.any(queries)
      .then(() => Promise.race([Promise.allSettled(queries), pause()]))
      .then(
        () => {
          // IPv4 first. Node.js tries the next address when one does not connect.
          const addresses = found.flat().filter(({ family }) => !options.family || family === options.family);
          const first = addresses[0];
          if (first === undefined) {
            callback(new Error(`DNS has no address for ${hostname}`), "");
          } else if (options.all === true) {
            callback(null, addresses);
          } else {
            callback(null, first.address, first.family);
          }
        },
        () => callback(new Error(`DNS did not answer for ${hostname}`), ""),
      );
  };
  return { lookup, stop };
}

function get(
  url: string,
  userAgent: string,
  signal: AbortSignal,
  lookup: LookupFunction | undefined,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    // An agent of its own has no proxy. The default agent has the proxy of
    // the environment, and its proxy host cannot get the stoppable lookup.
    const agent = lookup === undefined ? undefined : false;
    https
      .get(url, { agent, headers: { "user-agent": userAgent }, lookup, signal }, resolve)
      .on("error", reject);
  });
}

/** Reads `url` and follows its redirects. Every hop must be HTTPS. */
async function follow(
  url: string,
  limit: number,
  request: (next: string) => Promise<IncomingMessage>,
): Promise<Buffer> {
  let next = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!next.startsWith("https://")) {
      throw new Error(`${url} redirects to a URL that is not HTTPS`);
    }
    const response = await request(next);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location !== undefined) {
      response.destroy();
      next = new URL(location, next).toString();
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`${url} answered with status ${status}`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > limit) {
        response.destroy();
        throw new Error(`${url} is larger than ${limit} bytes`);
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error(`${url} redirects more than ${MAX_REDIRECTS} times`);
}

/** The network `Fetch`. Every hop of a redirect must be HTTPS. */
export function httpsFetch(userAgent: string, options: FetchOptions = {}): Fetch {
  return async (url, limit, timeoutMs) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const dnsQueries = options.stoppableDns === true ? stoppableLookup(signal) : undefined;
    try {
      return await follow(url, limit, (next) => get(next, userAgent, signal, dnsQueries?.lookup));
    } catch (error) {
      if (signal.aborted) {
        throw new Error(`${url} did not answer within ${timeoutMs} ms`);
      }
      throw error;
    } finally {
      dnsQueries?.stop();
    }
  };
}

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const INSTALLED_VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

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
