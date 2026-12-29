import {
  LoginUnavailableError,
  type LoginRefusalHandler,
  type NativeLogin,
} from "../proxy/native-login.ts";
import type { RequestPipeline, SocketData } from "../proxy/request-pipeline.ts";
import type { ApprovedApp } from "../config/approved-apps.ts";
import { createApprovedAppsGate } from "./approved-apps.ts";
import type { ClientKeyStore } from "./client-keys.ts";
import type { LoginSource } from "./login.ts";
import { inspectFrame, inspectRequestBody, parseJsonObject, upstreamTarget } from "./policy.ts";

const MAX_BODY_BYTES = 64 * 1024 * 1024;
const CLOSE_HANDSHAKE_MS = 1000;
const CLOSE_GOING_AWAY = 1001;
const CLOSE_UNSUPPORTED = 1003;
const CLOSE_POLICY = 1008;
const CLOSE_INTERNAL = 1011;

/** Headers Codex sends that upstream or the pipeline may need. Nothing else from a client is forwarded. */
const FORWARDED_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "openai-beta",
  "originator",
  "session-id",
  "session_id",
  "thread-id",
  "traceparent",
  "tracestate",
  "user-agent",
  "version",
  "x-client-request-id",
  "x-openai-internal-codex-responses-lite",
  "x-openai-memgen-request",
  "x-openai-subagent",
  "x-responsesapi-include-timing-metrics",
]);
const FORWARDED_REQUEST_PREFIX = "x-codex-";
const WITHHELD_RESPONSE_HEADERS = [
  "connection",
  "content-length",
  "keep-alive",
  "location",
  "set-cookie",
  "transfer-encoding",
];

export interface SharedLoginListenerOptions {
  host: string;
  port: number;
  /** Shared with the localhost entrance; gets only checked requests, never the Client Key. */
  pipeline: RequestPipeline;
  keys: ClientKeyStore;
  login: LoginSource;
  tls?: { cert: string; key: string };
  /** ChatGPT Apps that clients may use, read for every request; none when omitted. */
  approvedApps?: () => readonly ApprovedApp[];
  /**
   * Called when the upstream refuses the login itself; resolves true once a different login is
   * on disk, so the refused request can be sent again. With `renew: false` it only records the
   * refusal. See LoginRefresher.rejected.
   */
  onRejected?: (report: { code: string; expiresAt: string; renew?: boolean }) => Promise<boolean>;
  log: (line: string) => void;
}

export interface SharedLoginListener {
  origin: string;
  close(): Promise<void>;
}

type Client = Bun.ServerWebSocket<SocketData>;

/**
 * The Shared Login entrance: checks the Client Key and the request against the allowlist, then
 * hands the pipeline a request built from what passed.
 */
export async function startSharedLoginListener(
  options: SharedLoginListenerOptions,
): Promise<SharedLoginListener> {
  const { keys, login, log, pipeline } = options;
  const onRejected = options.onRejected ?? (async () => false);
  const apps = createApprovedAppsGate(options.approvedApps ?? (() => []));
  const clients = new Set<Client>();
  const stopRevocations = keys.onRevoke((id) => {
    for (const client of clients) if (clientKey(client).id === id) refuseRevoked(client);
  });
  const refuseClient = (client: Client, code: number, reason: string) => {
    log(`refused ${clientKey(client).name} websocket: ${reason}`);
    pipeline.disconnect(client, code, reason);
  };
  const refuseRevoked = (client: Client) =>
    refuseClient(client, CLOSE_POLICY, "Client Key revoked");
  const isActive = (client: Client) => keys.list().some(({ id }) => id === clientKey(client).id);

  const nativeLogin = async (): Promise<NativeLogin> => {
    const { accessToken, accountId, expiresAt } = await login.credential();
    return { authorization: `Bearer ${accessToken}`, accountId, expiresAt };
  };
  /** Reports a refused login and, once it has been renewed, reads the new one. */
  const loginRefusalHandler =
    (label: string): LoginRefusalHandler =>
    async ({ login: refused, code, renew }) => {
      log(`${label}: upstream rejected the ${renew ? "login" : "renewed login too"} (${code})`);
      const report = { code, expiresAt: refused.expiresAt ?? "" };
      if (!renew) {
        await onRejected({ ...report, renew });
        return undefined;
      }
      if (!(await onRejected(report))) return undefined;
      try {
        return await nativeLogin();
      } catch (error) {
        if (error instanceof LoginUnavailableError) return undefined;
        throw error;
      }
    };

  const handle = async (
    request: Request,
    serving: Bun.Server<SocketData>,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const key = keys.verify(bearerToken(request));
    if (key === undefined) {
      log(`refused ${request.method} ${url.pathname}: invalid key`);
      return clientError(401, "invalid_client_key", "Invalid Client Key");
    }
    const label = `${key.name} ${request.method} ${url.pathname}`;
    const refuse = (status: number, code: string, message: string) => {
      log(`refused ${label}: ${message}`);
      return clientError(status, code, message);
    };

    const context = {
      source: { kind: "client-key" as const, id: key.id, name: key.name },
      nativeLogin,
      onLoginRefused: loginRefusalHandler(label),
      logFailure: (cause: string) => log(`failed ${label}: ${cause}`),
    };

    const webSocket = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    if (!webSocket) {
      // Streams can pause for long stretches; do not let Bun's idle timer cut them.
      serving.timeout(request, 0);
      const answer = await apps.handle(
        {
          method: request.method,
          path: url.pathname,
          search: url.searchParams,
          headers: request.headers,
          keyId: key.id,
          body: async () =>
            request.headers.has("content-encoding")
              ? undefined
              : parseJsonObject(await request.arrayBuffer()),
        },
        async ({ method, path, headers, body }) => {
          headers.set("accept-encoding", "identity");
          const upstream = new Request(new URL(path, url.origin).href, {
            method,
            headers,
            ...(body === undefined ? {} : { body }),
            signal: request.signal,
          });
          const response = await pipeline.handle(upstream, () => false, context);
          if (response === undefined) throw new Error("Apps request became a WebSocket");
          return response;
        },
      );
      if (answer !== undefined) {
        log(
          answer.refused === undefined
            ? `${label} ${answer.response.status}`
            : `refused ${label}: ${answer.refused}`,
        );
        return new Response(answer.response.body, {
          status: answer.response.status,
          headers: clientHeaders(answer.response.headers),
        });
      }
    }

    const path = upstreamTarget(request.method, url.pathname, url.searchParams, webSocket);
    if (path === undefined)
      return refuse(403, "path_not_allowed", "Path not available through Shared Login");
    const target = new URL(path, url.origin);

    let body: string | undefined;
    if (request.method === "POST") {
      if (request.headers.has("content-encoding"))
        return refuse(415, "encoded_body", "Compressed request bodies are not accepted");
      const verdict = inspectRequestBody(await request.arrayBuffer(), target.pathname);
      if ("refused" in verdict) return refuse(400, "payload_refused", verdict.refused);
      body = verdict.forward;
    }

    const response = await pipeline.handle(
      new Request(target.href, {
        method: request.method,
        headers: checkedHeaders(request.headers, webSocket),
        body,
        signal: request.signal,
      }),
      (data) => serving.upgrade(request, { data }),
      context,
    );
    if (response === undefined) return undefined;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return refuse(502, "upstream_redirect", "Upstream answered with a redirect");
    }
    log(`${label} ${response.status}`);
    return new Response(response.body, {
      status: response.status,
      headers: clientHeaders(response.headers),
    });
  };

  const internalError = (context: string, error: unknown) => {
    log(`failed ${context}: ${errorMessage(error)}`);
    return clientError(500, "internal", "Internal error");
  };

  const server = Bun.serve<SocketData>({
    hostname: options.host,
    port: options.port,
    tls: options.tls,
    development: false,
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(request, serving) {
      try {
        return await handle(request, serving);
      } catch (error) {
        return internalError(`${request.method} ${new URL(request.url).pathname}`, error);
      }
    },
    error: (error) => internalError("request", error),
    websocket: {
      idleTimeout: 255,
      maxPayloadLength: MAX_BODY_BYTES,
      backpressureLimit: MAX_BODY_BYTES,
      closeOnBackpressureLimit: true,
      async open(client) {
        clients.add(client);
        // The key can be revoked while the upstream connection is made.
        if (!isActive(client)) return refuseRevoked(client);
        log(`${clientKey(client).name} websocket open`);
        await pipeline.websocket.open?.(client);
      },
      async message(client, frame) {
        // Revocation also closes the socket at once; this covers a frame already in flight.
        if (!isActive(client)) return refuseRevoked(client);
        if (typeof frame !== "string")
          return refuseClient(client, CLOSE_UNSUPPORTED, "binary frames are not accepted");
        try {
          const verdict = inspectFrame(frame);
          if ("refused" in verdict) return refuseClient(client, CLOSE_POLICY, verdict.refused);
          await pipeline.websocket.message(client, verdict.forward);
        } catch (error) {
          log(`failed ${clientKey(client).name} websocket: ${errorMessage(error)}`);
          pipeline.disconnect(client, CLOSE_INTERNAL, "internal error");
        }
      },
      async close(client, code, reason) {
        clients.delete(client);
        log(`${clientKey(client).name} websocket closed ${code}`);
        await pipeline.websocket.close?.(client, code, reason);
      },
    },
  });

  return {
    origin: server.url.origin,
    async close() {
      stopRevocations();
      for (const client of clients)
        pipeline.disconnect(client, CLOSE_GOING_AWAY, "Shared Login stopped");
      // Bun keeps counting a closed WebSocket until its closing handshake finishes, and
      // stop(true) waits for that count rather than forcing it. Give clients a bounded moment.
      const deadline = Date.now() + CLOSE_HANDSHAKE_MS;
      while (server.pendingWebSockets > 0 && Date.now() < deadline) await Bun.sleep(10);
      await Promise.race([server.stop(true), Bun.sleep(CLOSE_HANDSHAKE_MS)]);
    },
  };
}

/** Codex only takes a login token that starts with `at-`, so a Client Key may carry that prefix. */
function bearerToken(request: Request): string {
  return /^Bearer (?:at-)?(.*)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
}

/** The Client Key, cookies and any login the client sent stay behind here. */
function checkedHeaders(incoming: Headers, webSocket: boolean): Headers {
  const headers = new Headers();
  for (const [name, value] of incoming) {
    if (FORWARDED_REQUEST_HEADERS.has(name) || name.startsWith(FORWARDED_REQUEST_PREFIX))
      headers.set(name, value);
  }
  // Answers are passed on as they arrive, so ask for a form every client reads.
  headers.set("accept-encoding", "identity");
  if (webSocket) headers.set("upgrade", "websocket");
  return headers;
}

function clientKey(client: Client): { id: string; name: string } {
  const { source } = client.data.context;
  if (source.kind !== "client-key") throw new Error("Shared Login socket without a Client Key");
  return source;
}

function clientHeaders(upstream: Headers): Headers {
  const headers = new Headers(upstream);
  for (const name of WITHHELD_RESPONSE_HEADERS) headers.delete(name);
  return headers;
}

function clientError(status: number, code: string, message: string): Response {
  return Response.json({ error: { message, code } }, { status });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
