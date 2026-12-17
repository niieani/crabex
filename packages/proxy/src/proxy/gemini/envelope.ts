import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export type Json = Record<string, unknown>;

export function record(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export class GeminiRequestError extends Error {
  readonly status = 400;
}

const PREFIX = "gema1:";
const MAX_ENVELOPE_BYTES = 32 * 1024 * 1024;

/** Authenticated AES-256-GCM envelope for Gemini thoughtSignature, broker, and compaction replay. */
export class GeminiEnvelope {
  private readonly key: Uint8Array;
  private readonly scope: string;

  constructor(key: Uint8Array, scope: string) {
    this.key = key;
    this.scope = scope;
  }

  seal(value: Json): string {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > MAX_ENVELOPE_BYTES)
      throw new GeminiRequestError("Gemini replay state exceeds 32 MiB");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(this.scope));
    const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
    return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
  }

  open(value: unknown): Json {
    if (typeof value !== "string" || !value.startsWith(PREFIX)) {
      throw new GeminiRequestError(
        "Cannot replay another provider's opaque reasoning/compaction on this Gemini route. Start a fresh task or use its original route.",
      );
    }
    if (value.length > MAX_ENVELOPE_BYTES * 1.4)
      throw new GeminiRequestError("Gemini replay envelope too large");
    try {
      const bytes = Buffer.from(value.slice(PREFIX.length), "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(this.scope));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const decoded: unknown = JSON.parse(
        Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(),
      );
      if (!record(decoded)) throw new Error("Invalid state");
      return decoded;
    } catch {
      throw new GeminiRequestError(
        "Cannot decrypt Gemini replay state: use the original route and replay key.",
      );
    }
  }
}

export function text(value: unknown, fallback = ""): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw new GeminiRequestError("Expected a string field");
  return value;
}
