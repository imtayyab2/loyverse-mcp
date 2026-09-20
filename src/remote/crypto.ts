import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * Tokens we issue are stored only as hashes, so a database leak cannot be
 * replayed against us. Tokens we hold on a merchant's behalf have to be
 * recoverable, so those are encrypted rather than hashed.
 */

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;

/** Opaque, URL-safe secret. 32 bytes of randomness. */
export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** Short opaque identifier for rows that are not secrets. */
export function newId(): string {
  return randomBytes(16).toString("hex");
}

/** What we persist in place of a token we issued. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** PKCE S256: base64url(sha256(verifier)) must equal the stored challenge. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return constantTimeEquals(computed, challenge);
}

function keyFrom(secret: string): Buffer {
  // Accept either raw 32 bytes of base64/hex or any passphrase, normalised by
  // SHA-256 so a short or oddly encoded value still yields a valid AES key.
  const decoded = tryDecode(secret);
  return decoded ?? createHash("sha256").update(secret).digest();
}

function tryDecode(secret: string): Buffer | null {
  for (const encoding of ["base64url", "base64", "hex"] as const) {
    try {
      const buf = Buffer.from(secret, encoding);
      if (buf.length === 32) return buf;
    } catch {
      // fall through to the next encoding
    }
  }
  return null;
}

/** AES-256-GCM. Output is iv.ciphertext.tag, each base64url. */
export function encrypt(plaintext: string, secret: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, keyFrom(secret), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [iv.toString("base64url"), enc.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(
    ".",
  );
}

export function decrypt(payload: string, secret: string): string {
  const [iv, body, tag] = payload.split(".");
  if (!iv || !body || !tag) throw new Error("Malformed ciphertext.");
  const decipher = createDecipheriv(ALGORITHM, keyFrom(secret), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString(
    "utf8",
  );
}
