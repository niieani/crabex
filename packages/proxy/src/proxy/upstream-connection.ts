import { decodeBody } from "../routing/model-list.ts";
import { errorMessage } from "./forwarding.ts";
import { rejectedLoginCode } from "./login-rejection.ts";

const CONNECT_MS = 15_000;
const MAX_REFUSAL_BYTES = 64 * 1024;

/** The upstream answered, but not with a WebSocket. Carries its answer for the client. */
export class UpstreamRefusedError extends Error {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;

  constructor(status: number, headers: Headers, body: string) {
    super(`upstream refused the WebSocket connection with ${status}`);
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

export class UpstreamUnreachableError extends Error {}

/**
 * Connects to an upstream WebSocket. Bun's client reports that an upgrade was refused but not the
 * answer (newer versions name the status), so the same request is sent once more over HTTP to
 * read it: the upstream checks the token before the path, so a refused login answers there with
 * its status and code.
 */
export async function connectWebSocket(
  url: URL,
  headers: Record<string, string>,
  protocols: string[],
): Promise<WebSocket | UpstreamRefusedError> {
  const outcome = await open(url, headers, protocols);
  if (outcome instanceof WebSocket) return outcome;
  const refused = new UpstreamRefusedError(
    outcome.status ?? 502,
    new Headers({ "content-type": "application/json" }),
    JSON.stringify({
      error: {
        message: `Upstream refused the WebSocket connection with ${outcome.status ?? 502}`,
        code: "upstream_refused",
      },
    }),
  );
  const probe = new URL(url);
  probe.protocol = probe.protocol === "wss:" ? "https:" : "http:";
  try {
    const response = await fetch(probe, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(CONNECT_MS),
    });
    const body = await readLimited(response);
    // A refusal over HTTP too explains the upgrade's; anything else does not.
    const explains =
      response.status >= 400 &&
      (outcome.status === undefined || response.status === outcome.status);
    if (!explains) return refused;
    const answered = new Headers(response.headers);
    // The body was decoded to read it.
    for (const name of ["content-encoding", "content-length", "transfer-encoding"])
      answered.delete(name);
    return new UpstreamRefusedError(response.status, answered, body);
  } catch {
    return refused;
  }
}

/** Resolves to the socket, or to the status that refused it when Bun names one. */
function open(
  url: URL,
  headers: Record<string, string>,
  protocols: string[],
): Promise<WebSocket | { status: number | undefined }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers, protocols, perMessageDeflate: true });
    const settle = () => {
      clearTimeout(timer);
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
    };
    const onOpen = () => {
      settle();
      resolve(socket);
    };
    const onError = (event: Event) => {
      settle();
      const refusal = /Expected 101 status code(?:: (\d{3}))?/.exec(
        (event as ErrorEvent).message ?? "",
      );
      if (refusal === null)
        reject(new UpstreamUnreachableError("upstream WebSocket connection failed"));
      else resolve({ status: refusal[1] === undefined ? undefined : Number(refusal[1]) });
    };
    const timer = setTimeout(() => {
      settle();
      socket.close();
      reject(new UpstreamUnreachableError("upstream WebSocket connection timed out"));
    }, CONNECT_MS);
    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
  });
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_REFUSAL_BYTES) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface NativeAnswer {
  response: Response;
  /** Set when ChatGPT refused the login itself. */
  loginRefusal?: string;
}

/** A 401 is held to learn why, and still passed on; it is an error body, so small. */
export async function fetchNative(url: URL, init: BunFetchRequestInit): Promise<NativeAnswer> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new UpstreamUnreachableError(errorMessage(error), { cause: error });
  }
  if (response.status !== 401) return { response };
  const { status, statusText, headers } = response;
  const bytes = new Uint8Array(await response.arrayBuffer());
  const encoding =
    init.decompress === false
      ? (headers.get("content-encoding")?.toLowerCase() ?? "identity")
      : "identity";
  let text = "";
  try {
    text = new TextDecoder().decode(await decodeBody(bytes, encoding));
  } catch {
    // An unreadable body carries no code; the header still can.
  }
  return {
    response: new Response(bytes, { status, statusText, headers }),
    loginRefusal: rejectedLoginCode(status, headers, text),
  };
}
