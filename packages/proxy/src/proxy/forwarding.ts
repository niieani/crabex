import { deviceCheckCookies } from "./devicecheck-cookies.ts";

const HOP_BY_HOP_HEADERS = [
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const WEBSOCKET_HANDSHAKE_HEADERS = [
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
];

export function forwardedHeaders(
  incoming: Headers,
  cloudflareCookie: string | undefined,
): Record<string, string> {
  const headers = Object.fromEntries(incoming);
  for (const name of HOP_BY_HOP_HEADERS) delete headers[name];
  if (cloudflareCookie !== undefined) {
    headers.cookie = mergeCookies(incoming.get("cookie"), cloudflareCookie);
  }
  return headers;
}

export function forwardedWebSocketHeaders(
  incoming: Headers,
  cloudflareCookie: string | undefined,
): Record<string, string> {
  const headers = forwardedHeaders(incoming, cloudflareCookie);
  for (const name of WEBSOCKET_HANDSHAKE_HEADERS) delete headers[name];
  return headers;
}

export function downstreamHeaders(incoming: Headers, target?: URL): Headers {
  const headers = new Headers(incoming);
  for (const name of [...HOP_BY_HOP_HEADERS, "set-cookie"]) headers.delete(name);
  for (const cookie of deviceCheckCookies(incoming, target)) headers.append("set-cookie", cookie);
  return headers;
}

export function translatedHeaders(incoming: Headers): Headers {
  const headers = downstreamHeaders(incoming);
  for (const name of ["content-length", "content-encoding", "etag"]) headers.delete(name);
  return headers;
}

export function targetUrl(upstreamOrigin: URL, requestUrl: string): URL {
  const incoming = new URL(requestUrl);
  return new URL(`${incoming.pathname}${incoming.search}`, upstreamOrigin);
}

export function parseUpstreamOrigin(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported upstream protocol: ${url.protocol}`);
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error("upstreamOrigin must contain only scheme and authority");
  }
  return url;
}

/**
 * Reserved close codes (1004-1006, 1015+) cannot be sent in a close frame;
 * echoing an upstream's abnormal 1006 would throw. Omit the code instead.
 */
export function sanitizeCloseCode(code: number): number | undefined {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999)
    ? code
    : undefined;
}

function mergeCookies(existing: string | null, cloudflare: string): string {
  return existing === null || existing === "" ? cloudflare : `${existing}; ${cloudflare}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
