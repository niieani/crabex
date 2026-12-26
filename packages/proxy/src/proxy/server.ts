import {
  bundleServeMode,
  localBundleWithWorkaround,
  resolveBrowserWorkaround,
  type BrowserWorkaroundSource,
} from "../config/browser-workaround.ts";
import { allowRoutingOnlyFastMode, mergeConfigBundles } from "../config/config-bundle-merge.ts";
import { switchesFor } from "../config/entrance-switches.ts";
import { EMPTY_CONFIG_BUNDLE_OVERRIDE } from "../config/config-bundle-store.ts";
import { hasNativeLogin } from "./search-broker.ts";
import { randomUUID } from "node:crypto";
import type { CaptureSink } from "../recording/capture.ts";
import { LOCAL_SOURCE } from "../recording/source.ts";
import type { StatsStore } from "../recording/stats-store.ts";
import { classifyHarness } from "../context/harness.ts";
import type { ConfigBundleOverride } from "../config/config-bundle-store.ts";
import type { ProxyConfigStore } from "../config/proxy-config-store.ts";
import type { UpstreamCacheStore } from "../config/upstream-cache.ts";
import { decodeBody } from "../routing/model-list.ts";
import { isConfigBundleRequest, isModelsRequest, isResponsesPath } from "../routing/paths.ts";
import { CloudflareCookieJar } from "./cloudflare-cookie-jar.ts";
import { AppsAuthRelay } from "./apps-auth-relay.ts";
import { EventRecorder } from "./event-recorder.ts";
import type { LocalApi } from "../api/local-api.ts";
import {
  downstreamHeaders,
  errorMessage,
  forwardedHeaders,
  parseUpstreamOrigin,
  targetUrl,
} from "./forwarding.ts";
import { loginFromRequest } from "./native-login.ts";
import {
  createRequestPipeline,
  type RequestPipeline,
  type RequestPipelineOptions,
  type SocketData,
} from "./request-pipeline.ts";

export interface SharedPipelineOptions extends Omit<
  RequestPipelineOptions,
  "upstreamOrigin" | "recorder" | "cookies"
> {
  upstreamOrigin: string;
  captureSink: CaptureSink;
  now?: () => Date;
  createSessionId?: () => string;
  /** Persisted telemetry counters fed by the event recorder. */
  stats?: StatsStore;
}

/** The request pipeline and what the localhost entrance shares with it. */
export interface SharedPipeline {
  pipeline: RequestPipeline;
  upstreamOrigin: URL;
  recorder: EventRecorder;
  cookies: CloudflareCookieJar;
}

/** Opens the pipeline every listener uses. Flush it once they have all closed. */
export async function openSharedPipeline(options: SharedPipelineOptions): Promise<SharedPipeline> {
  const upstreamOrigin = parseUpstreamOrigin(options.upstreamOrigin);
  const recorder = new EventRecorder(
    options.captureSink,
    options.now ?? (() => new Date()),
    options.createSessionId ?? randomUUID,
    options.stats,
    (source) => switchesFor(options.proxyConfigSource?.get(), source).capture,
  );
  const cookies = new CloudflareCookieJar();
  const pipeline = await createRequestPipeline({ ...options, upstreamOrigin, recorder, cookies });
  return { pipeline, upstreamOrigin, recorder, cookies };
}

export interface LocalEntranceOptions {
  /** Reuse observed ChatGPT credentials for unauthenticated Apps MCP requests. Single account only. */
  appsAuthRelay?: boolean;
  proxyConfigSource?: Pick<ProxyConfigStore, "get" | "subscribe">;
  host?: string;
  tls?: { cert: string; key: string };
  port?: number;
  project?: string;
  upstreamCache?: UpstreamCacheStore;
  configBundleSource?: ConfigBundleSource;
  browserWorkaround?: BrowserWorkaroundSource;
  localApi?: LocalApi;
  webUi?: (request: Request) => Promise<Response | undefined>;
  /** Called when a Codex request carries a ChatGPT login; the login itself is not passed. */
  onNativeLogin?: () => void;
}

export interface ConfigBundleSource {
  get(): ConfigBundleOverride;
}

export interface RunningProxy {
  origin: string;
  close(): Promise<void>;
}

export { sanitizeCloseCode } from "./forwarding.ts";

export type ReverseProxyOptions = LocalEntranceOptions & SharedPipelineOptions;

/** The localhost entrance with a pipeline of its own. */
export async function startReverseProxy(options: ReverseProxyOptions): Promise<RunningProxy> {
  const shared = await openSharedPipeline(options);
  const entrance = startLocalEntrance(options, shared);
  let closePromise: Promise<void> | undefined;
  return {
    origin: entrance.origin,
    close: () => (closePromise ??= entrance.close().finally(() => shared.pipeline.flush())),
  };
}

/** The localhost entrance: local API, UI, Apps auth and config bundles, then the pipeline. */
export function startLocalEntrance(
  options: LocalEntranceOptions,
  shared: SharedPipeline,
): RunningProxy {
  const host = options.host ?? "127.0.0.1";
  const { pipeline, upstreamOrigin, recorder, cookies } = shared;
  let appsAuthRelay: AppsAuthRelay | undefined;
  const syncAppsAuthRelay = () => {
    const enabled = options.appsAuthRelay ?? options.proxyConfigSource?.get().appsAuthRelay ?? true;
    if (enabled && !["127.0.0.1", "::1", "localhost"].includes(host)) {
      throw new Error(
        "Apps authentication relay requires a loopback listener; disable it in config or with --no-apps-auth-relay",
      );
    }
    if (enabled) appsAuthRelay ??= new AppsAuthRelay();
    else {
      appsAuthRelay?.close();
      appsAuthRelay = undefined;
    }
  };
  let routedAgentsWarningLogged = false;
  const syncProxyConfig = () => {
    syncAppsAuthRelay();
    if (options.proxyConfigSource?.get().routed_agents.enabled && !routedAgentsWarningLogged) {
      console.warn(
        "Experimental routed_agents handoff is enabled; native backend behavior is undocumented",
      );
      routedAgentsWarningLogged = true;
    }
  };
  syncProxyConfig();
  const unsubscribeProxyConfig = options.proxyConfigSource?.subscribe(syncProxyConfig);
  const configBundleSource = options.configBundleSource;
  const upstreamCache = options.upstreamCache;
  let lastBundleObservation = 0;

  // While the bundle override answers locally, refresh the observed upstream
  // bundle in the background (throttled) so the original stays inspectable.
  const observeBundleUpstream = (request: Request): void => {
    if (upstreamCache === undefined) return;
    const nowMs = Date.now();
    if (nowMs - lastBundleObservation < 60_000) return;
    lastBundleObservation = nowMs;
    void fetch(targetUrl(upstreamOrigin, request.url), {
      decompress: false,
      signal: AbortSignal.timeout(10_000),
      headers: forwardedHeaders(request.headers, cookies.header()),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("upstream status");
        const bytes = new Uint8Array(await response.arrayBuffer());
        const encoding = response.headers.get("content-encoding")?.toLowerCase() ?? "identity";
        const body: unknown = JSON.parse(
          new TextDecoder().decode(await decodeBody(bytes, encoding)),
        );
        await upstreamCache.observe("configBundle", body);
      })
      .catch(() => {
        console.warn("config bundle upstream observation failed");
      });
  };

  const server = Bun.serve<SocketData>({
    hostname: host,
    tls: options.tls,
    port: options.port ?? 8765,
    async fetch(request, bunServer) {
      const localResponse = await options.localApi?.handle(
        request,
        bunServer.requestIP(request)?.address,
      );
      if (localResponse !== undefined) return localResponse;
      const webResponse = await options.webUi?.(request);
      if (webResponse !== undefined) return webResponse;
      // Directory lookups can take tens of seconds before returning headers,
      // and MCP/SSE streams can pause. Do not let Bun's HTTP idle timer reset
      // the downstream socket while the upstream request is still running.
      bunServer.timeout(request, 0);
      appsAuthRelay?.observe(request);
      if (appsAuthRelay !== undefined) {
        const authenticated = await appsAuthRelay.authenticate(request);
        if (authenticated instanceof Response) return authenticated;
        request = authenticated;
      }
      const requestPath = new URL(request.url).pathname;
      if (
        (isResponsesPath(requestPath) || isModelsRequest(request.method, requestPath)) &&
        hasNativeLogin(request.headers)
      )
        options.onNativeLogin?.();
      const bundleOverride = configBundleSource?.get() ?? EMPTY_CONFIG_BUNDLE_OVERRIDE;
      const fastMode = options.proxyConfigSource?.get().routing_only_fast_mode;
      const localMerge =
        bundleOverride.enabled || bundleOverride.workarounds?.cua_repl_browser_access;
      if ((localMerge || fastMode) && isConfigBundleRequest(requestPath)) {
        const workaround = await resolveBrowserWorkaround(
          bundleOverride,
          options.browserWorkaround,
        );
        const localBundle = localBundleWithWorkaround(bundleOverride, workaround);
        const mode = bundleServeMode(bundleOverride);
        try {
          await recorder.record("http", "client_to_upstream", "", "utf8", {
            harness: classifyHarness(request.headers),
            project: options.project,
            routing: {
              action: mode === "merge" ? "bundle-merge" : "bundle-override",
            },
          });
        } catch {
          return new Response("capture failed", {
            status: 500,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        if (mode === "merge") {
          let base = upstreamCache?.get().configBundle?.body;
          try {
            const upstream = targetUrl(upstreamOrigin, request.url);
            const response = await fetch(upstream, {
              decompress: false,
              method: request.method,
              headers: forwardedHeaders(request.headers, cookies.header()),
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) {
              if (!localMerge) {
                return new Response(response.body, {
                  status: response.status,
                  statusText: response.statusText,
                  headers: downstreamHeaders(response.headers, upstream),
                });
              }
              throw new Error("upstream bundle request failed");
            }
            const bytes = new Uint8Array(await response.arrayBuffer());
            const encoding = response.headers.get("content-encoding")?.toLowerCase() ?? "identity";
            base = JSON.parse(new TextDecoder().decode(await decodeBody(bytes, encoding)));
            await upstreamCache?.observe("configBundle", base);
          } catch {
            if (!localMerge) {
              return Response.json(
                { error: "upstream config bundle unavailable" },
                { status: 502 },
              );
            }
            console.warn("config bundle upstream merge observation failed; using cached bundle");
          }
          return Response.json(
            allowRoutingOnlyFastMode(
              localMerge ? mergeConfigBundles(base, localBundle) : base,
              fastMode?.requirement_fragment_id,
            ),
          );
        }
        observeBundleUpstream(request);
        return Response.json(localBundle);
      }
      const accepted = request;
      const response = await pipeline.handle(
        accepted,
        (data) => bunServer.upgrade(accepted, { data }),
        { source: LOCAL_SOURCE, nativeLogin: loginFromRequest(accepted.headers) },
      );
      return response !== undefined && isConfigBundleRequest(requestPath)
        ? observeBundleResponse(response, upstreamCache)
        : response;
    },
    websocket: pipeline.websocket,
  });

  let closePromise: Promise<void> | undefined;
  return {
    origin: server.url.origin,
    close: () =>
      (closePromise ??= (async () => {
        unsubscribeProxyConfig?.();
        appsAuthRelay?.close();
        // Bun 1.3.14 leaks pendingWebSockets after a server-initiated ws.close(), leaving
        // server.stop(true)'s Promise unresolved even though the listener closes immediately.
        await stopServerBounded(server);
      })()),
  };
}

async function observeBundleResponse(
  response: Response,
  upstreamCache: UpstreamCacheStore | undefined,
): Promise<Response> {
  if (!response.ok || upstreamCache === undefined) return response;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    return new Response(errorMessage(error), {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  try {
    const encoding = response.headers.get("content-encoding")?.toLowerCase() ?? "identity";
    const body: unknown = JSON.parse(new TextDecoder().decode(await decodeBody(bytes, encoding)));
    await upstreamCache.observe("configBundle", body);
  } catch {
    // observation is best-effort; pass the response through untouched
  }
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

const SERVER_STOP_GRACE_MS = 250;

async function stopServerBounded(server: Bun.Server<SocketData>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      server.stop(true),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SERVER_STOP_GRACE_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
