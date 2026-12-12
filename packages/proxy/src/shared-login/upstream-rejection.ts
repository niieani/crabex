/**
 * Error codes with which the ChatGPT backend refuses an access token that renewing can fix.
 * Codex reads the code from the `x-error-json` header (base64 JSON) or the JSON body, and so
 * does this.
 */
const RENEWABLE_CODES = new Set([
  "token_expired",
  "token_invalidated",
  "token_revoked",
  "invalid_token",
]);

/** The upstream's code when a 401 means the shared access token itself was refused. */
export function rejectedLoginCode(
  status: number,
  headers: { get(name: string): string | null },
  body: string,
): string | undefined {
  if (status !== 401) return undefined;
  const fromHeader = errorCode(decodeBase64(headers.get("x-error-json")));
  const code = fromHeader ?? errorCode(body);
  return code !== undefined && RENEWABLE_CODES.has(code) ? code : undefined;
}

function decodeBase64(value: string | null): string | undefined {
  if (value === null) return undefined;
  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

function errorCode(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } } | null;
    const code = parsed?.error?.code;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}
