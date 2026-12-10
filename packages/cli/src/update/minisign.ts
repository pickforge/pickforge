import crypto from "node:crypto";

/** The DER header that turns 32 raw bytes into an Ed25519 public key. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const TRUSTED_COMMENT = "trusted comment: ";

/**
 * Verifies a minisign signature of `message` against a minisign public key.
 * Only the prehashed form (`minisign -S -H`) is accepted. Both the signature
 * of the message and the signature of the trusted comment must match.
 * Throws when anything is off.
 */
export function verifyMinisign(
  message: Uint8Array,
  signature: string,
  publicKey: string,
): void {
  const key = Buffer.from(publicKey, "base64");
  if (key.length !== 42 || key.toString("latin1", 0, 2) !== "Ed") {
    throw new Error("the update key in this build is not a minisign key");
  }
  // Lines: untrusted comment, signature, trusted comment, global signature.
  const lines = signature.split(/\r?\n/);
  const signed = Buffer.from(lines[1] ?? "", "base64");
  const comment = lines[2] ?? "";
  const global = Buffer.from(lines[3] ?? "", "base64");
  if (
    signed.length !== 74 ||
    global.length !== 64 ||
    !comment.startsWith(TRUSTED_COMMENT)
  ) {
    throw new Error("the update signature is not a minisign signature");
  }
  if (signed.toString("latin1", 0, 2) !== "ED") {
    throw new Error("the update signature is not a prehashed signature");
  }
  if (!signed.subarray(2, 10).equals(key.subarray(2, 10))) {
    throw new Error("the update signature is from another key");
  }
  const verifier = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, key.subarray(10)]),
    format: "der",
    type: "spki",
  });
  const raw = signed.subarray(10);
  const digest = crypto.createHash("blake2b512").update(message).digest();
  const trusted = Buffer.from(comment.slice(TRUSTED_COMMENT.length), "utf8");
  if (
    !crypto.verify(null, digest, verifier, raw) ||
    !crypto.verify(null, Buffer.concat([raw, trusted]), verifier, global)
  ) {
    throw new Error("the update signature does not match update.json");
  }
}
