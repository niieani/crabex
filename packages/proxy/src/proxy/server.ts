import { deviceCheckCookies } from "./devicecheck-cookies.ts";
import {
  bundleServeMode,
  localBundleWithWorkaround,
  resolveBrowserWorkaround,
  type BrowserWorkaroundSource,
} from "../config/browser-workaround.ts";
import { allowRoutingOnlyFastMode, mergeConfigBundles } from "../config/config-bundle-merge.ts";
import { EMPTY_CONFIG_BUNDLE_OVERRIDE } from "../config/config-bundle-store.ts";
import { anthropicFetch } from "./anthropic/adapter.ts";
import { geminiFetch } from "./gemini/adapter.ts";
import {
  brokerErrorSummary,
  hasNativeLogin,
  nativeSearchLogin,
  SearchBrokerRouteError,
  type BrokerResult,
  type NativeSearchLogin,
  type SearchBroker,
} from "./search-broker.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";

import type { CaptureRouting, CaptureSink, CaptureUpstreamOrigin } from "../recording/capture.ts";
import type { StatsStore } from "../recording/stats-store.ts";
import { classifyHarness, type HarnessIdentity } from "../context/harness.ts";
import type { Transformation } from "../context/transformation.ts";
import type { ConfigBundleOverride } from "../config/config-bundle-store.ts";
import type { ModelCatalogStore } from "../config/model-catalog-store.ts";
import type { ProxyConfigStore } from "../config/proxy-config-store.ts";
import type { UpstreamCacheStore } from "../config/upstream-cache.ts";
import { transformModelDefinitions } from "../context/transform.ts";
import {
  decodeBody,
  type ModelDefinition,
  transformModelsResponse,
} from "../routing/model-list.ts";
import { modelsFixture } from "../routing/models-fixture.ts";
import {
  authorizationFor,
  inspectResponseModel,
  modelRouteFor,
  responseTargetUrl,
  routedHeaders,
  RouteUnavailable,
  type ModelAdjustment,
  type ModelRoute,
  type RouteTarget,
} from "../routing/model-routes.ts";
import {
  breakerKey,
  fetchWithFailover,
  isNativeFailoverStatus,
  NATIVE_QUOTA_BREAKER_KEY,
  observeWhamUsageBody,
  parseUsageLimitReset,
  shouldPreferNativeTarget,
  TargetBreakers,
  type FailoverEvent,
} from "../routing/failover.ts";
import {
  applyRouteToolPolicy,
  ToolPolicyError,
  warnOmittedToolTypes,
} from "../routing/tool-policy.ts";
import {
  parseSseEvents,
  rewriteBridgedEvent,
  SseEventScanner,
  warmupCompletionEvents,
  wrappedErrorEvent,
} from "./responses-bridge.ts";
import { translateResponsesStream, type ResponsesToolBridge } from "./responses-tool-bridge.ts";
import { LoadedToolRegistry } from "./tool-search.ts";
import { prepareRoutedRequest } from "./routed-request.ts";
import { UnreadableAgentMessage } from "./multi-agent-handoff.ts";
import {
  ForeignHistoryError,
  NATIVE_REASONING_FAMILY,
  routedReasoningFamily,
  sanitizeMixedProviderHistory,
} from "./mixed-provider-history.ts";
import {
  NativeRoutedAgentsBridge,
  RoutedAgentRegistry,
  RoutedAgentsError,
  translateNativeRoutedAgentsStream,
} from "./native-routed-agents.ts";
import {
  completedStoredResponse,
  continuationSessionKey,
  StoredResponseRegistry,
  type PreparedStoredRequest,
  type StoredResponseState,
} from "./stored-response-continuation.ts";
import {
  isConfigBundleRequest,
  isModelsRequest,
  isResponsesPath,
  isResponsesRequest,
} from "../routing/paths.ts";
import { CloudflareCookieJar } from "./cloudflare-cookie-jar.ts";
import { AppsAuthRelay } from "./apps-auth-relay.ts";
import { observePayload } from "../recording/payload-observation.ts";
import { CaptureFailure, EventRecorder, processClientPayload } from "./event-recorder.ts";
import type { LocalApi } from "../api/local-api.ts";
import { LiveRequestStore } from "../requests/live-request-store.ts";

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024;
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

export interface ReverseProxyOptions {
  /** Persistent 32-byte key for encrypted Anthropic reasoning and compaction replay. */
  anthropicKey?: Uint8Array;
  /** Reuse observed ChatGPT credentials for unauthenticated Apps MCP requests. Single account only. */
  appsAuthRelay?: boolean;
  proxyConfigSource?: Pick<ProxyConfigStore, "get" | "subscribe">;
  host?: string;
  tls?: { cert: string; key: string };
  port?: number;
  upstreamOrigin: string;
  captureSink: CaptureSink;
  maxRequestBytes?: number;
  now?: () => Date;
  createSessionId?: () => string;
  transformationSource?: TransformationSource;
  modelRouteSource?: ModelRouteSource;
  configBundleSource?: ConfigBundleSource;
  browserWorkaround?: BrowserWorkaroundSource;
  upstreamCache?: UpstreamCacheStore;
  /** Dynamic model catalog store; falls back to the packaged fixture when omitted. */
  modelCatalog?: Pick<ModelCatalogStore, "models">;
  /** Baked-in model catalog override (mainly for tests); defaults to modelCatalog or packaged fixture. */
  fixtureModels?: ModelDefinition[];
  /** Shared circuit-breaker registry for route targets; defaults to a fresh one. */
  breakers?: TargetBreakers;
  /** Persisted telemetry counters fed by the event recorder. */
  stats?: StatsStore;
  project?: string;
  localApi?: LocalApi;
  webUi?: (request: Request) => Promise<Response | undefined>;
  liveRequests?: LiveRequestStore;
  /** Called when a Codex request carries a ChatGPT login; the login itself is not passed. */
  onNativeLogin?: () => void;
  /** Persist route continuation state beside the proxy's other data files. */
  sessionCacheDirectory?: string;
}

export interface TransformationSource {
  get(): Transformation[];
}

export interface ModelRouteSource {
  get(): { routes: ModelRoute[]; adjustments: ModelAdjustment[]; fixturePins: string[] };
}

export interface ConfigBundleSource {
  get(): ConfigBundleOverride;
}

export interface RunningProxy {
  origin: string;
  close(): Promise<void>;
}

interface BridgeContext {
  getRoutes: () => readonly ModelRoute[];
  search: string;
  baseHeaders: Record<string, string>;
  /** The handshake's ChatGPT login; only the search broker's native source may send it. */
  searchLogin?: NativeSearchLogin;
  breakers: TargetBreakers;
  upstreamCache?: UpstreamCacheStore;
}

interface PendingNativeFailover {
  route: ModelRoute;
  inspected: { payload: Record<string, unknown>; model: string };
  rawMessage: string | ArrayBuffer | Uint8Array;
  encoding: "utf8" | "base64";
  processed: ReturnType<typeof processClientPayload>;
  sourceFamily?: string;
  targetFamily?: string;
  agentScope?: string;
  nativeTarget: RouteTarget;
}

interface SocketData {
  anthropicKey: Uint8Array;
  proxyConfigSource?: Pick<ProxyConfigStore, "get">;
  responsesSocket: boolean;
  bridgeAbort?: AbortController;
  httpBridgeResponse?: boolean;
  bridgeControlGeneration?: number;
  upstream?: WebSocket;
  recorder: EventRecorder;
  client?: Bun.ServerWebSocket<SocketData>;
  clientToUpstream: Promise<void>;
  upstreamToClient: Promise<void>;
  pendingUpstream: MessageEvent[];
  harness: HarnessIdentity;
  project?: string;
  transformationSource: TransformationSource;
  bridge?: BridgeContext;
  connectedRoute?: ModelRoute;
  connectUpstream?: (firstValue: string | ArrayBuffer | Uint8Array) => Promise<{
    value: string | ArrayBuffer | Uint8Array;
    routing?: CaptureRouting;
  }>;
  /** Last routed request on this socket; used to attribute completed usage. */
  lastRouting?: CaptureRouting;
  /** Origin of the live ChatGPT/gateway WebSocket peer. */
  upstreamOrigin?: CaptureUpstreamOrigin;
  liveRequests: LiveRequestStore;
  activeRequestId?: string;
  turnStartedAt?: number;
  turnFirstTokenAt?: number;
  continuationSession?: string;
  agentHeaders: Headers;
  storedResponses: StoredResponseRegistry;
  storedResponse?: StoredResponseState;
  loadedTools: LoadedToolRegistry;
  routedAgentRegistry: RoutedAgentRegistry;
  nativeRoutedAgents?: NativeRoutedAgentsBridge;
  pendingNativeFailover?: PendingNativeFailover;
}

export async function startReverseProxy(options: ReverseProxyOptions): Promise<RunningProxy> {
  const anthropicKey = options.anthropicKey ?? randomBytes(32);
  const host = options.host ?? "127.0.0.1";
  const upstreamOrigin = parseUpstreamOrigin(options.upstreamOrigin);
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
  const recorder = new EventRecorder(
    options.captureSink,
    options.now ?? (() => new Date()),
    options.createSessionId ?? randomUUID,
    options.stats,
  );
  const cookies = new CloudflareCookieJar();
  const transformationSource = options.transformationSource ?? { get: () => [] };
  const modelRouteSource = options.modelRouteSource ?? {
    get: () => ({ routes: [], adjustments: [], fixturePins: [] }),
  };
  const getFixtureModels = () =>
    options.fixtureModels ?? options.modelCatalog?.models() ?? modelsFixture();
  const breakers = options.breakers ?? new TargetBreakers();
  const liveRequests = options.liveRequests ?? new LiveRequestStore();
  const storedResponses = options.sessionCacheDirectory
    ? await StoredResponseRegistry.open(
        join(options.sessionCacheDirectory, "stored-responses-cache.json"),
      )
    : new StoredResponseRegistry();
  const loadedTools = options.sessionCacheDirectory
    ? await LoadedToolRegistry.open(join(options.sessionCacheDirectory, "loaded-tools-cache.json"))
    : new LoadedToolRegistry();
  const routedAgentRegistry = options.sessionCacheDirectory
    ? await RoutedAgentRegistry.open(
        join(options.sessionCacheDirectory, "routed-agents-cache.json"),
      )
    : new RoutedAgentRegistry();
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
      if (isWebSocketUpgrade(request)) {
        return upgradeWebSocket(
          request,
          bunServer,
          upstreamOrigin,
          recorder,
          cookies,
          transformationSource,
          modelRouteSource,
          options.project,
          breakers,
          liveRequests,
          storedResponses,
          loadedTools,
          routedAgentRegistry,
          anthropicKey,
          options.proxyConfigSource,
          upstreamCache,
        );
      }
      return proxyHttpRequest(
        request,
        upstreamOrigin,
        recorder,
        cookies,
        options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
        transformationSource,
        modelRouteSource,
        upstreamCache,
        options.project,
        getFixtureModels,
        breakers,
        liveRequests,
        storedResponses,
        loadedTools,
        routedAgentRegistry,
        anthropicKey,
        options.proxyConfigSource,
      );
    },
    websocket: {
      data: {} as SocketData,
      idleTimeout: 0,
      maxPayloadLength: DEFAULT_MAX_REQUEST_BYTES,
      perMessageDeflate: true,
      open(client) {
        client.data.client = client;
        for (const event of client.data.pendingUpstream.splice(0)) {
          queueUpstreamMessage(client.data, event);
        }
      },
      message(client, message) {
        const data = client.data;
        if (
          (data.bridgeAbort !== undefined ||
            (data.bridge !== undefined && data.httpBridgeResponse !== false)) &&
          typeof message === "string"
        ) {
          try {
            const type = JSON.parse(message).type;
            if (type === "response.cancel" || type === "response.interrupt") {
              // HTTP turns never create a native WebSocket to receive control events.
              data.bridgeControlGeneration = (data.bridgeControlGeneration ?? 0) + 1;
              data.bridgeAbort?.abort();
              return;
            }
          } catch {
            /* ordinary frame */
          }
        }
        const incomingCreate = inspectResponseModel(message);
        if (incomingCreate !== undefined)
          data.httpBridgeResponse = matchBridgeRoute(data.bridge, message) !== undefined;
        const controlGeneration = data.bridgeControlGeneration ?? 0;
        const encoding = typeof message === "string" ? "utf8" : "base64";
        data.clientToUpstream = data.clientToUpstream
          .then(async () => {
            const processed = processClientPayload(
              message,
              encoding,
              data.transformationSource.get(),
              data.harness,
              data.project,
            );
            let outbound = processed.value;
            let routing: CaptureRouting | undefined;
            let captureEffectivePayload = processed.effectivePayload;
            let omittedTypes: string[] = [];
            const agentInspected = inspectResponseModel(processed.value);
            const agentRoute =
              agentInspected === undefined
                ? undefined
                : (data.connectedRoute ??
                  modelRouteFor(data.bridge?.getRoutes() ?? [], agentInspected.model));
            const targetFamily =
              agentRoute === undefined
                ? NATIVE_REASONING_FAMILY
                : routedReasoningFamily(agentRoute, process.env, data.anthropicKey);
            const historySourceFamily =
              agentInspected === undefined
                ? undefined
                : data.routedAgentRegistry.sourceFamily(data.agentHeaders, agentInspected.payload);
            const agentScope =
              agentInspected !== undefined
                ? data.routedAgentRegistry.observeAgent(
                    data.agentHeaders,
                    agentInspected.model,
                    agentInspected.payload,
                    targetFamily,
                  )
                : undefined;
            const bridged = matchBridgeRoute(data.bridge, processed.value);
            if (agentInspected !== undefined) data.httpBridgeResponse = bridged !== undefined;
            if (bridged !== undefined) {
              try {
                await runBridgedCreate(
                  data,
                  bridged.route,
                  bridged.inspected,
                  message,
                  encoding,
                  processed,
                  controlGeneration,
                  historySourceFamily,
                  targetFamily,
                  agentScope,
                );
              } catch (error) {
                if (!data.bridgeAbort?.signal.aborted) throw error;
                finishActiveRequest(data, {
                  state: "failed",
                  detail: "Request cancelled",
                });
                data.bridgeAbort = undefined;
                if (client.readyState === WebSocket.OPEN)
                  client.send(wrappedErrorEvent(499, "Request cancelled"));
              }
              return;
            }
            const liveInspected = inspectResponseModel(processed.value);
            if (liveInspected !== undefined) {
              const matchedRoute =
                data.bridge === undefined
                  ? undefined
                  : modelRouteFor(data.bridge.getRoutes(), liveInspected.model);
              const nativeDecision =
                matchedRoute !== undefined && data.bridge !== undefined
                  ? shouldPreferNativeTarget(
                      matchedRoute,
                      data.bridge.breakers,
                      data.bridge.upstreamCache?.get().models?.body,
                    )
                  : undefined;
              const route = nativeDecision?.preferNative ? undefined : matchedRoute;
              if (
                matchedRoute !== undefined &&
                nativeDecision?.preferNative &&
                nativeDecision.hasUpstreamFallback &&
                nativeDecision.nativeTarget !== undefined
              ) {
                data.pendingNativeFailover = {
                  route: matchedRoute,
                  inspected: liveInspected,
                  rawMessage: message,
                  encoding,
                  processed,
                  sourceFamily: historySourceFamily,
                  targetFamily,
                  agentScope,
                  nativeTarget: nativeDecision.nativeTarget,
                };
              } else {
                data.pendingNativeFailover = undefined;
              }
              finishActiveRequest(data, {
                state: "failed",
                detail: "Superseded by a new request on the same WebSocket",
              });
              data.activeRequestId = data.liveRequests.start({
                transport: "websocket",
                requestedModel: liveInspected.model,
                ...(route === undefined ? {} : { routeSlug: route.model.slug }),
                upstream:
                  route === undefined
                    ? (data.upstreamOrigin?.url ?? "ChatGPT WebSocket upstream")
                    : responseTargetUrl(route, data.bridge?.search ?? "").toString(),
                ...(route === undefined
                  ? {}
                  : { targetModel: route.upstreamModel ?? route.model.slug }),
              });
              data.turnStartedAt = performance.now();
              data.turnFirstTokenAt = undefined;
              data.liveRequests.update(data.activeRequestId, { state: "connecting" });
              const policyRoute = data.connectedRoute ?? route;
              if (policyRoute !== undefined) {
                const policy = applyRouteToolPolicy(policyRoute, liveInspected.payload);
                const sanitized = sanitizeMixedProviderHistory(policy.payload, {
                  target:
                    policyRoute.api === "anthropic-messages"
                      ? "anthropic"
                      : policyRoute.api === "gemini"
                        ? "gemini"
                        : "responses",
                  sourceFamily: historySourceFamily,
                  targetFamily,
                });
                omittedTypes = policy.omittedTypes;
                noteToolOmissions(
                  policyRoute,
                  omittedTypes,
                  data.liveRequests,
                  data.activeRequestId,
                );
                if (sanitized !== liveInspected.payload) {
                  outbound = JSON.stringify(sanitized);
                  captureEffectivePayload = outbound;
                }
                if (omittedTypes.length > 0) {
                  routing = {
                    action: "routed",
                    routeSlugs: [policyRoute.model.slug],
                    upstream: policyRoute.upstream.origin,
                    requestedModel: liveInspected.model,
                    upstreamModel: policyRoute.upstreamModel ?? policyRoute.model.slug,
                    omittedToolTypes: omittedTypes,
                  };
                }
              } else {
                const sanitized = sanitizeMixedProviderHistory(liveInspected.payload, {
                  target: "native",
                  sourceFamily: historySourceFamily,
                  targetFamily,
                });
                const scope = agentScope ?? data.continuationSession;
                const nativeBridge =
                  data.proxyConfigSource?.get().routed_agents.enabled && scope !== undefined
                    ? new NativeRoutedAgentsBridge(
                        routedAgentModels(data.bridge?.getRoutes() ?? []),
                        scope,
                        data.routedAgentRegistry,
                        data.routedAgentRegistry.callerPath(
                          data.agentHeaders,
                          agentInspected?.payload ?? {},
                        ),
                        data.proxyConfigSource?.get().routed_agents.instructions,
                      )
                    : undefined;
                const translated = nativeBridge?.request(sanitized) ?? sanitized;
                const finalNativePayload =
                  nativeDecision?.nativeTarget?.stripServiceTier && isFastServiceTier(translated)
                    ? stripServiceTierFromPayload(translated)
                    : translated;
                data.nativeRoutedAgents = nativeBridge;
                if (finalNativePayload !== liveInspected.payload) {
                  outbound = JSON.stringify(finalNativePayload);
                  captureEffectivePayload = outbound;
                }
              }
            }
            if (data.upstream === undefined) {
              if (data.connectUpstream === undefined) {
                throw new Error("upstream websocket is not open");
              }
              const connected = await data.connectUpstream(outbound);
              outbound = connected.value;
              routing =
                connected.routing === undefined
                  ? routing
                  : {
                      ...connected.routing,
                      ...(omittedTypes.length === 0 ? {} : { omittedToolTypes: omittedTypes }),
                    };
            }
            if (
              data.responsesSocket &&
              data.upstreamOrigin?.kind === "chatgpt-websocket" &&
              data.proxyConfigSource?.get().routing_only_fast_mode
            ) {
              const standardPayload = stripFastTierFromJson(outbound);
              if (standardPayload !== undefined) {
                outbound = standardPayload;
                captureEffectivePayload = outbound;
              }
            }
            if (routing !== undefined) data.lastRouting = routing;
            await data.recorder.record("websocket", "client_to_upstream", message, encoding, {
              effectivePayload: captureEffectivePayload,
              requestSummary: processed.requestSummary,
              transformationChanged: processed.transformationChanged,
              transformationExecutions: processed.transformationExecutions,
              harness: data.harness,
              project: data.project,
              routing,
              ...(data.upstreamOrigin === undefined ? {} : { origin: data.upstreamOrigin }),
            });
            const upstream = data.upstream;
            if (upstream === undefined || upstream.readyState !== WebSocket.OPEN) {
              throw new Error("upstream websocket is not open");
            }
            upstream.send(outbound);
          })
          .catch((error) => {
            if (
              error instanceof ToolPolicyError ||
              error instanceof RoutedAgentsError ||
              error instanceof ForeignHistoryError
            ) {
              const status = error instanceof ToolPolicyError ? 400 : 422;
              finishActiveRequest(data, {
                state: "failed",
                status,
                detail: error.message,
              });
              if (client.readyState === WebSocket.OPEN) {
                client.send(wrappedErrorEvent(status, error.message));
              }
              return;
            }
            closePair(data, 1011, "capture failed");
          });
      },
      close(client, code, reason) {
        client.data.bridgeAbort?.abort();
        finishActiveRequest(client.data, {
          state: "failed",
          detail: reason || `Client WebSocket closed (${code})`,
        });
        if (client.data.upstream !== undefined) closeUpstream(client.data.upstream, code, reason);
      },
    },
  });

  let closePromise: Promise<void> | undefined;
  return {
    origin: server.url.origin,
    close: () =>
      (closePromise ??= (async () => {
        unsubscribeProxyConfig?.();
        appsAuthRelay?.close();
        try {
          // Bun 1.3.14 leaks pendingWebSockets after a server-initiated ws.close(), leaving
          // server.stop(true)'s Promise unresolved even though the listener closes immediately.
          await stopServerBounded(server);
        } finally {
          await Promise.all([
            storedResponses.flush(),
            loadedTools.flush(),
            routedAgentRegistry.flush(),
          ]);
        }
      })()),
  };
}

async function proxyHttpRequest(
  request: Request,
  upstreamOrigin: URL,
  recorder: EventRecorder,
  cookies: CloudflareCookieJar,
  maxRequestBytes: number,
  transformationSource: TransformationSource,
  modelRouteSource: ModelRouteSource,
  upstreamCache: UpstreamCacheStore | undefined,
  project: string | undefined,
  getFixtureModels: () => ModelDefinition[],
  breakers: TargetBreakers,
  liveRequests: LiveRequestStore,
  storedResponses: StoredResponseRegistry,
  loadedTools: LoadedToolRegistry,
  routedAgentRegistry: RoutedAgentRegistry,
  anthropicKey: Uint8Array,
  proxyConfigSource?: Pick<ProxyConfigStore, "get">,
): Promise<Response> {
  let liveRequestId: string | undefined;
  try {
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > maxRequestBytes) throw new RequestTooLarge();
    const rawBody = Buffer.from(await request.arrayBuffer());
    if (rawBody.byteLength > maxRequestBytes) throw new RequestTooLarge();
    const contentEncoding = request.headers.get("content-encoding")?.toLowerCase() ?? "identity";
    const body = Buffer.from(await decodeBody(rawBody, contentEncoding));
    const harness = classifyHarness(request.headers);
    const processed = processClientPayload(
      body,
      "utf8",
      transformationSource.get(),
      harness,
      project,
    );

    const requestUrl = new URL(request.url);
    const routeSet = modelRouteSource.get();
    const routes = routeSet.routes;
    const target = targetUrl(upstreamOrigin, request.url);
    const isResponses = isResponsesRequest(request.method, requestUrl.pathname);
    const routingOnlyFastMode = proxyConfigSource?.get().routing_only_fast_mode !== undefined;
    let headers = forwardedHeaders(request.headers, cookies.header());
    if (contentEncoding !== "identity" && contentEncoding.length > 0) {
      delete headers["content-encoding"];
      delete headers["content-length"];
    }
    let outbound = processed.value;
    let routing: CaptureRouting | undefined;
    let translatedPayload: Record<string, unknown> | undefined;
    let toolBridge: ResponsesToolBridge | undefined;
    let captureEffectivePayload = processed.effectivePayload;
    let preparedStoredRequest: PreparedStoredRequest | undefined;
    let responseStateKey: string | undefined;
    let searchBroker: SearchBroker | undefined;
    let nativeRoutedAgents: NativeRoutedAgentsBridge | undefined;
    let nativeStreamRequested = false;
    const matchedRoute = (() => {
      if (routes.length === 0 || !isResponses) {
        return undefined;
      }
      const inspected = inspectResponseModel(processed.value);
      const route = inspected === undefined ? undefined : modelRouteFor(routes, inspected.model);
      return inspected === undefined || route === undefined ? undefined : { inspected, route };
    })();
    const nativeHttpDecision =
      matchedRoute === undefined
        ? undefined
        : shouldPreferNativeTarget(matchedRoute.route, breakers, upstreamCache?.get().models?.body);
    let routedRequest =
      matchedRoute !== undefined && !nativeHttpDecision?.preferNative ? matchedRoute : undefined;
    let nativeHttpFallbackResponse: Response | undefined;
    if (
      matchedRoute !== undefined &&
      nativeHttpDecision?.preferNative &&
      nativeHttpDecision.hasUpstreamFallback
    ) {
      const nativeBody =
        (routingOnlyFastMode || nativeHttpDecision.nativeTarget?.stripServiceTier) &&
        isFastServiceTier(matchedRoute.inspected.payload)
          ? JSON.stringify(stripServiceTierFromPayload(matchedRoute.inspected.payload))
          : undefined;
      let nativeHeaders = headers;
      if (nativeBody !== undefined) {
        captureEffectivePayload = nativeBody;
        nativeHeaders = { ...headers };
        delete nativeHeaders["content-length"];
      }
      const nativeCandidate = await fetch(target, {
        method: request.method,
        headers: nativeHeaders,
        body:
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : (nativeBody ?? outbound),
        redirect: "manual",
        decompress: false,
      });
      if (!nativeCandidate.ok && isNativeFailoverStatus(nativeCandidate.status)) {
        const errorText = await nativeCandidate.text();
        const quota = parseUsageLimitReset(
          nativeCandidate.status,
          nativeCandidate.headers,
          errorText,
        );
        if (quota.isQuotaLimit && quota.resetsAtMs !== undefined) {
          breakers.openUntil(NATIVE_QUOTA_BREAKER_KEY, quota.resetsAtMs, quota.reason);
        } else if (
          nativeHttpDecision.nativeTarget !== undefined &&
          (nativeCandidate.status === 403 ||
            nativeCandidate.status === 404 ||
            nativeCandidate.status === 410)
        ) {
          breakers.openUntil(
            breakerKey(matchedRoute.route, nativeHttpDecision.nativeTarget),
            Date.now() + matchedRoute.route.retry.breaker.cooldownMs,
            `HTTP ${nativeCandidate.status}`,
          );
        }
        routedRequest = matchedRoute;
      } else {
        nativeHttpFallbackResponse = nativeCandidate;
      }
    }
    const passthroughTarget = routedRequest === undefined ? target : undefined;
    const inspectedAgent = isResponses ? inspectResponseModel(processed.value) : undefined;
    const targetFamily =
      routedRequest === undefined
        ? NATIVE_REASONING_FAMILY
        : routedReasoningFamily(routedRequest.route, process.env, anthropicKey);
    const historySourceFamily =
      inspectedAgent === undefined
        ? undefined
        : routedAgentRegistry.sourceFamily(request.headers, inspectedAgent.payload);
    const agentScope =
      inspectedAgent !== undefined
        ? routedAgentRegistry.observeAgent(
            request.headers,
            inspectedAgent.model,
            inspectedAgent.payload,
            targetFamily,
          )
        : undefined;
    if (isResponses) {
      const inspected = inspectResponseModel(processed.value);
      const route = routedRequest?.route;
      liveRequestId = liveRequests.start({
        transport: "http",
        ...(inspected === undefined ? {} : { requestedModel: inspected.model }),
        ...(route === undefined ? {} : { routeSlug: route.model.slug }),
        upstream:
          route === undefined
            ? target.toString()
            : responseTargetUrl(route, requestUrl.search).toString(),
        ...(route?.targets[0]?.upstreamModel === undefined
          ? {}
          : { targetModel: route.targets[0].upstreamModel }),
      });
    }
    if (routedRequest !== undefined) {
      const { inspected, route } = routedRequest;
      const proxyConfig = proxyConfigSource?.get();
      const scope = agentScope ?? continuationSessionKey(request.headers);
      const prepared = prepareRoutedRequest({
        route,
        routes,
        payload: inspected.payload,
        search: requestUrl.search,
        sessionKey: continuationSessionKey(request.headers),
        sourceFamily: historySourceFamily,
        targetFamily,
        plaintextHandoffEnabled: proxyConfig?.routed_agents.enabled,
        ...(proxyConfig?.routed_agents.enabled && scope !== undefined
          ? {
              routedAgents: {
                registry: routedAgentRegistry,
                scope,
                callerPath: routedAgentRegistry.callerPath(request.headers, inspected.payload),
                instructions: proxyConfig.routed_agents.instructions,
              },
            }
          : {}),
        searchBroker: {
          config: proxyConfig?.search_broker,
          login: nativeSearchLogin(request.headers, upstreamOrigin, cookies.header()),
          observedModelsBody: upstreamCache?.get().models?.body,
        },
        storedResponses,
        loadedTools,
      });
      if (prepared.kind === "failed") {
        noteToolOmissions(route, prepared.omittedTypes, liveRequests, liveRequestId);
        throw prepared.error;
      }
      if (prepared.kind !== "ready") throw new Error("HTTP route cannot use local warmup");
      noteToolOmissions(route, prepared.omittedTypes, liveRequests, liveRequestId);
      if (prepared.omittedTypes.length > 0)
        captureEffectivePayload = JSON.stringify(prepared.policyPayload);
      if (prepared.agentPayload !== prepared.policyPayload)
        captureEffectivePayload = JSON.stringify(prepared.agentPayload);
      headers = routedHeaders(headers, prepared.authorization);
      searchBroker = prepared.searchBroker;
      preparedStoredRequest = prepared.storedRequest;
      responseStateKey = prepared.responseStateKey;
      toolBridge = prepared.toolBridge;
      nativeRoutedAgents = prepared.routedAgents;
      nativeStreamRequested = inspected.payload.stream === true;
      translatedPayload = prepared.translatedPayload;
      if (prepared.translated) captureEffectivePayload = JSON.stringify(translatedPayload);
      routing = {
        action: "routed",
        routeSlugs: [route.model.slug],
        upstream: route.upstream.origin,
        requestedModel: inspected.model,
        upstreamModel: route.targets[0]?.upstreamModel ?? route.model.slug,
        ...(prepared.omittedTypes.length === 0 ? {} : { omittedToolTypes: prepared.omittedTypes }),
      };
    } else if (inspectedAgent !== undefined) {
      const sanitized = sanitizeMixedProviderHistory(inspectedAgent.payload, {
        target: "native",
        sourceFamily: historySourceFamily,
        targetFamily,
      });
      const scope = agentScope ?? continuationSessionKey(request.headers);
      if (scope !== undefined && proxyConfigSource?.get().routed_agents.enabled) {
        nativeStreamRequested = inspectedAgent.payload.stream === true;
        nativeRoutedAgents = new NativeRoutedAgentsBridge(
          routedAgentModels(routes),
          scope,
          routedAgentRegistry,
          routedAgentRegistry.callerPath(request.headers, inspectedAgent.payload),
          proxyConfigSource?.get().routed_agents.instructions,
        );
      }
      const converted = nativeRoutedAgents?.request(sanitized) ?? sanitized;
      if (converted !== inspectedAgent.payload) {
        outbound = JSON.stringify(converted);
        captureEffectivePayload = outbound;
        delete headers["content-encoding"];
        delete headers["content-length"];
      }
    } else if (routes.length > 0 && isModelsRequest(request.method, requestUrl.pathname)) {
      routing = {
        action: "models-advertised",
        routeSlugs: routes.map((route) => route.model.slug),
      };
    }

    if (routedRequest === undefined && isResponses && routingOnlyFastMode) {
      const standardPayload = stripFastTierFromJson(outbound);
      if (standardPayload !== undefined) {
        outbound = standardPayload;
        captureEffectivePayload = outbound;
        delete headers["content-encoding"];
        delete headers["content-length"];
      }
    }

    const origin: CaptureUpstreamOrigin =
      routedRequest === undefined
        ? { kind: "chatgpt-http", url: target.toString() }
        : {
            kind: "gateway-http",
            url: responseTargetUrl(routedRequest.route, requestUrl.search).toString(),
          };

    // Non-routed requests record before touching the upstream so a capture
    // failure fails closed; routed requests record after the attempt loop so
    // the event carries the attempt trail.
    if (routedRequest === undefined) {
      await recorder.record("http", "client_to_upstream", body, "utf8", {
        effectivePayload: captureEffectivePayload,
        requestSummary: processed.requestSummary,
        transformationChanged: processed.transformationChanged,
        transformationExecutions: processed.transformationExecutions,
        harness,
        project,
        routing,
        origin,
      });
    }

    const response =
      routedRequest === undefined
        ? (nativeHttpFallbackResponse ??
          (await fetch(target, {
            method: request.method,
            headers,
            body: request.method === "GET" || request.method === "HEAD" ? undefined : outbound,
            redirect: "manual",
            decompress: false,
          })))
        : await fetchWithFailover({
            route: routedRequest.route,
            signal: request.signal,
            fetchImpl:
              routedRequest.route.api === "anthropic-messages"
                ? anthropicFetch(
                    routedRequest.route,
                    anthropicKey,
                    request.signal,
                    requestUrl.pathname.endsWith("/compact"),
                    searchBroker === undefined
                      ? undefined
                      : {
                          search: searchBroker,
                          breakers,
                          onResult: (result) =>
                            noteBrokerResult(liveRequests, liveRequestId, result),
                        },
                  )
                : routedRequest.route.api === "gemini"
                  ? geminiFetch(
                      routedRequest.route,
                      anthropicKey,
                      request.signal,
                      requestUrl.pathname.endsWith("/compact"),
                      searchBroker === undefined
                        ? undefined
                        : {
                            search: searchBroker,
                            breakers,
                            onResult: (result) =>
                              noteBrokerResult(liveRequests, liveRequestId, result),
                          },
                    )
                  : undefined,
            breakers,
            preferFlexTargets:
              (proxyConfigSource?.get().prefer_flex_targets ?? true) &&
              !isFastServiceTier(routedRequest.inspected.payload),
            onEvent:
              liveRequestId === undefined
                ? undefined
                : (event) => updateLiveRequestFromFailover(liveRequests, liveRequestId!, event),
            requestFor: (routeTarget) => ({
              url: responseTargetUrl(
                routedRequest.route,
                requestUrl.search,
                routeTarget.upstreamModel,
              ),
              init: {
                method: request.method,
                headers,
                body: JSON.stringify({
                  ...(isFastServiceTier(translatedPayload)
                    ? stripServiceTierFromPayload(translatedPayload!)
                    : translatedPayload),
                  model: routeTarget.upstreamModel ?? routedRequest.route.model.slug,
                }),
                redirect: "manual",
                decompress: false,
              },
            }),
          }).then((result) => {
            const base: CaptureRouting = routing ?? { action: "routed" };
            routing = {
              ...base,
              ...(result.servedBy === undefined ? {} : { upstreamModel: result.servedBy }),
              attempts: result.attempts,
            };
            return result.response;
          });
    cookies.capture(response.headers);

    if (routedRequest !== undefined) {
      await recorder.record("http", "client_to_upstream", body, "utf8", {
        effectivePayload: captureEffectivePayload,
        requestSummary: processed.requestSummary,
        transformationChanged: processed.transformationChanged,
        transformationExecutions: processed.transformationExecutions,
        harness,
        project,
        routing,
        origin,
      });
    }

    if (!response.ok) {
      if (
        response.status === 501 &&
        typeof preparedStoredRequest?.payload.previous_response_id === "string"
      ) {
        storedResponses.delete(responseStateKey);
      }
      const errorBody = await response.text();
      await recorder.record("http", "upstream_to_client", errorBody, "utf8", {
        harness,
        project,
        origin,
        ...(routing === undefined ? {} : { usageFor: routing }),
      });
      if (liveRequestId !== undefined) {
        liveRequests.finish(liveRequestId, { state: "failed", status: response.status });
      }
      return new Response(errorBody, {
        status: response.status,
        statusText: response.statusText,
        headers: downstreamHeaders(response.headers, passthroughTarget),
      });
    }

    let routedBody = response.body;
    const translatedNativeStream =
      nativeRoutedAgents !== undefined &&
      response.ok &&
      routedBody !== null &&
      (nativeStreamRequested ||
        response.headers.get("content-type")?.includes("text/event-stream"));
    const translatedStream =
      toolBridge !== undefined &&
      routedRequest?.route.api !== "anthropic-messages" &&
      routedRequest?.route.api !== "gemini" &&
      response.ok &&
      routedBody !== null &&
      response.headers.get("content-type")?.includes("text/event-stream");
    if (translatedStream) routedBody = translateResponsesStream(routedBody!, toolBridge!);
    if (translatedNativeStream)
      routedBody = translateNativeRoutedAgentsStream(routedBody!, nativeRoutedAgents!);
    const translatedNativeJson =
      nativeRoutedAgents !== undefined &&
      response.ok &&
      !translatedNativeStream &&
      (!nativeStreamRequested ||
        response.headers.get("content-type")?.includes("application/json"));
    const translatedJson =
      toolBridge !== undefined &&
      routedRequest?.route.api !== "anthropic-messages" &&
      routedRequest?.route.api !== "gemini" &&
      response.ok &&
      !translatedStream &&
      response.headers.get("content-type")?.includes("application/json");
    if (translatedNativeJson || translatedJson) {
      const upstreamJson = await response.json();
      const toolMapped = translatedJson ? toolBridge!.response(upstreamJson) : upstreamJson;
      const rewritten = translatedNativeJson
        ? nativeRoutedAgents!.response(toolMapped)
        : toolMapped;
      routedBody = new Response(JSON.stringify(rewritten)).body;
      const completedEvent = JSON.stringify({ type: "response.completed", response: rewritten });
      const usage = observePayload(completedEvent, "upstream_to_client").responseSummary?.usage;
      if (usage && routing) recorder.recordUsage(routing, usage);
      if (responseStateKey !== undefined && preparedStoredRequest !== undefined) {
        const completed = completedStoredResponse(
          completedEvent,
          routedRequest!.route.model.slug,
          preparedStoredRequest.inputMarkers,
        );
        if (completed !== undefined) storedResponses.set(responseStateKey, completed);
      }
    }
    if (
      (routedRequest?.route.api === "anthropic-messages" ||
        routedRequest?.route.api === "gemini") &&
      routing &&
      response.headers.get("content-type")?.includes("application/json")
    ) {
      const serialized = await response.text();
      routedBody = new Response(serialized).body;
      const result: unknown = JSON.parse(serialized);
      const usage = observePayload(
        JSON.stringify({ type: "response.completed", response: result }),
        "upstream_to_client",
      ).responseSummary?.usage;
      if (usage) recorder.recordUsage(routing, usage);
    }
    let routedStreamFailed = false;
    let downstreamBody =
      routedRequest !== undefined && routing !== undefined && response.ok && routedBody !== null
        ? tapRoutedUsage(routedBody, routing, recorder, (eventData) => {
            try {
              routedStreamFailed ||= ["response.failed", "response.incomplete", "error"].includes(
                JSON.parse(eventData).type,
              );
            } catch {
              /* observation only */
            }
            if (responseStateKey === undefined || preparedStoredRequest === undefined) return;
            const completed = completedStoredResponse(
              eventData,
              routedRequest.route.model.slug,
              preparedStoredRequest.inputMarkers,
            );
            if (completed !== undefined) storedResponses.set(responseStateKey, completed);
          })
        : routedBody;
    if (liveRequestId !== undefined) {
      liveRequests.update(liveRequestId, { state: "streaming", status: response.status });
      if (downstreamBody === null) {
        liveRequests.finish(liveRequestId, { state: "completed", status: response.status });
      } else {
        downstreamBody = trackResponseBody(
          downstreamBody,
          () =>
            liveRequests.finish(liveRequestId!, {
              state: routedStreamFailed ? "failed" : "completed",
              status: response.status,
            }),
          (error) =>
            liveRequests.finish(liveRequestId!, {
              state: "failed",
              status: response.status,
              detail: errorMessage(error),
            }),
        );
      }
    }
    const downstreamResponseHeaders =
      translatedStream || translatedJson || translatedNativeStream || translatedNativeJson
        ? translatedHeaders(response.headers)
        : downstreamHeaders(response.headers, passthroughTarget);
    if (translatedNativeStream && !downstreamResponseHeaders.has("content-type"))
      downstreamResponseHeaders.set("content-type", "text/event-stream");
    const downstream = new Response(downstreamBody, {
      status: response.status,
      statusText: response.statusText,
      headers: downstreamResponseHeaders,
    });
    if (isModelsRequest(request.method, requestUrl.pathname)) {
      const routedAgents = proxyConfigSource?.get().routed_agents;
      return await transformModelsResponse(downstream, {
        routes: routes.filter((route) => route.enabled),
        adjustments: routeSet.adjustments,
        fixture: { models: getFixtureModels(), pins: routeSet.fixturePins },
        preferNativeSpawnModels:
          routedAgents?.enabled === true && routedAgents.prefer_native_spawn_models,
        observe:
          upstreamCache === undefined ? undefined : (body) => upstreamCache.observe("models", body),
        applyTransformations: (models) =>
          transformModelDefinitions(models, transformationSource.get(), {
            harness,
            project,
          }).models,
      });
    }
    if (isConfigBundleRequest(requestUrl.pathname)) {
      return await observePassthrough(downstream, upstreamCache);
    }
    if (isWhamUsageRequest(request.method, requestUrl.pathname)) {
      return await observeWhamUsageResponse(downstream, breakers);
    }
    return downstream;
  } catch (error) {
    if (liveRequestId !== undefined) {
      liveRequests.finish(liveRequestId, { state: "failed", detail: errorMessage(error) });
    }
    return new Response(error instanceof CaptureFailure ? "capture failed" : errorMessage(error), {
      status:
        error instanceof RequestTooLarge
          ? 413
          : error instanceof UnreadableAgentMessage ||
              error instanceof RoutedAgentsError ||
              error instanceof ForeignHistoryError
            ? 422
            : error instanceof ToolPolicyError || error instanceof SearchBrokerRouteError
              ? 400
              : error instanceof RouteUnavailable
                ? 502
                : 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

function noteToolOmissions(
  route: ModelRoute,
  omittedTypes: readonly string[],
  liveRequests: LiveRequestStore,
  liveRequestId: string | undefined,
): void {
  if (omittedTypes.length === 0) return;
  warnOmittedToolTypes(route.model.slug, omittedTypes);
  if (liveRequestId !== undefined) {
    liveRequests.update(liveRequestId, {
      detail: `Omitted tool types: ${omittedTypes.join(", ")}`,
    });
  }
}

function noteBrokerResult(
  liveRequests: LiveRequestStore,
  liveRequestId: string | undefined,
  result: BrokerResult,
): void {
  if (result.error) console.warn(`web search broker failed: ${brokerErrorSummary(result)}`);
  if (liveRequestId !== undefined) liveRequests.recordBroker(liveRequestId, result);
}

function updateLiveRequestFromFailover(
  requests: LiveRequestStore,
  id: string,
  event: FailoverEvent,
): void {
  if (event.type === "breaker-open") {
    requests.update(id, {
      state: "falling-back",
      targetModel: event.upstreamModel,
      targetIndex: event.targetIndex,
      detail: "Circuit breaker open; skipping target",
    });
    return;
  }
  if (event.type === "backoff") {
    requests.update(id, {
      state: "retrying",
      targetModel: event.upstreamModel,
      targetIndex: event.targetIndex,
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      detail: `Backing off for ${event.delayMs}ms`,
    });
    return;
  }
  if (event.type === "attempt-started") {
    requests.update(id, {
      state: event.targetIndex > 0 ? "falling-back" : event.attempt > 1 ? "retrying" : "connecting",
      targetModel: event.upstreamModel,
      targetIndex: event.targetIndex,
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      detail:
        event.targetIndex > 0
          ? "Trying fallback target"
          : event.attempt > 1
            ? "Retrying target"
            : "Connecting to target",
    });
    return;
  }
  requests.update(id, {
    state:
      event.outcome === "served"
        ? "streaming"
        : event.outcome === "retry"
          ? "retrying"
          : event.outcome === "failover" || event.outcome === "network-error"
            ? "falling-back"
            : "failed",
    targetModel: event.upstreamModel,
    targetIndex: event.targetIndex,
    attempt: event.attempt,
    maxAttempts: event.maxAttempts,
    ...(event.status === undefined ? {} : { status: event.status }),
    detail: event.outcome,
  });
}

function trackResponseBody(
  body: ReadableStream<Uint8Array>,
  onComplete: () => void,
  onError: (error: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          onComplete();
          controller.close();
        } else {
          controller.enqueue(next.value);
        }
      } catch (error) {
        onError(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
        onComplete();
      } catch (error) {
        onError(error);
      }
    },
  });
}

async function upgradeWebSocket(
  request: Request,
  server: Bun.Server<SocketData>,
  upstreamOrigin: URL,
  recorder: EventRecorder,
  cookies: CloudflareCookieJar,
  transformationSource: TransformationSource,
  modelRouteSource: ModelRouteSource,
  project: string | undefined,
  breakers: TargetBreakers,
  liveRequests: LiveRequestStore,
  storedResponses: StoredResponseRegistry,
  loadedTools: LoadedToolRegistry,
  routedAgentRegistry: RoutedAgentRegistry,
  anthropicKey: Uint8Array,
  proxyConfigSource?: Pick<ProxyConfigStore, "get">,
  upstreamCache?: UpstreamCacheStore,
): Promise<Response | undefined> {
  try {
    const requestUrl = new URL(request.url);
    const getRoutes = () => modelRouteSource.get().routes.filter((route) => route.enabled);
    const responsesSocket = isResponsesPath(requestUrl.pathname);
    const lazyRouting = getRoutes().length > 0 && responsesSocket;
    const baseHeaders = forwardedWebSocketHeaders(request.headers, cookies.header());
    const protocols = requestedProtocols(request.headers.get("sec-websocket-protocol"));
    const data: SocketData = {
      recorder,
      clientToUpstream: Promise.resolve(),
      upstreamToClient: Promise.resolve(),
      pendingUpstream: [],
      harness: classifyHarness(request.headers),
      ...(project === undefined ? {} : { project }),
      transformationSource,
      liveRequests,
      continuationSession: continuationSessionKey(request.headers),
      agentHeaders: request.headers,
      storedResponses,
      loadedTools,
      routedAgentRegistry,
      anthropicKey,
      proxyConfigSource,
      responsesSocket,
    };

    if (lazyRouting) {
      const defaultTarget = webSocketTarget(targetUrl(upstreamOrigin, request.url));
      data.bridge = {
        getRoutes,
        search: requestUrl.search,
        baseHeaders,
        searchLogin: nativeSearchLogin(request.headers, upstreamOrigin, cookies.header()),
        breakers,
        upstreamCache,
      };
      data.connectUpstream = async (firstValue) => {
        const inspected = inspectResponseModel(firstValue);
        const matched =
          inspected === undefined ? undefined : modelRouteFor(getRoutes(), inspected.model);
        const route =
          matched !== undefined &&
          shouldPreferNativeTarget(matched, breakers, upstreamCache?.get().models?.body)
            .preferNative
            ? undefined
            : matched;
        const target =
          route === undefined
            ? defaultTarget
            : webSocketTarget(responseTargetUrl(route, requestUrl.search));
        const headers =
          route === undefined
            ? baseHeaders
            : routedHeaders(baseHeaders, authorizationFor(route, process.env));
        const upstream = await connectWebSocket(target, headers, protocols);
        data.upstreamOrigin = {
          kind: route === undefined ? "chatgpt-websocket" : "gateway-websocket",
          url: target.toString(),
        };
        attachUpstream(data, upstream);
        data.upstream = upstream;
        data.connectedRoute = route;
        if (route === undefined || inspected === undefined) return { value: firstValue };
        return {
          value: JSON.stringify({
            ...inspected.payload,
            model: route.upstreamModel ?? route.model.slug,
          }),
          routing: {
            action: "routed" as const,
            routeSlugs: [route.model.slug],
            upstream: route.upstream.origin,
            requestedModel: inspected.model,
            upstreamModel: route.upstreamModel ?? route.model.slug,
          },
        };
      };
      if (server.upgrade(request, { data })) return undefined;
      return new Response("WebSocket upgrade failed", { status: 500 });
    }

    const chatgptTarget = webSocketTarget(targetUrl(upstreamOrigin, request.url));
    const upstream = await connectWebSocket(chatgptTarget, baseHeaders, protocols);
    data.upstreamOrigin = { kind: "chatgpt-websocket", url: chatgptTarget.toString() };
    data.upstream = upstream;
    attachUpstream(data, upstream);

    if (server.upgrade(request, { data })) return undefined;
    upstream.close(1011, "client upgrade failed");
    return new Response("WebSocket upgrade failed", { status: 500 });
  } catch (error) {
    return new Response(errorMessage(error), {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}

function attachUpstream(data: SocketData, upstream: WebSocket): void {
  upstream.binaryType = "nodebuffer";
  upstream.addEventListener("message", (event) => {
    if (data.client === undefined) data.pendingUpstream.push(event);
    else queueUpstreamMessage(data, event);
  });
  upstream.addEventListener("close", (event) => {
    finishActiveRequest(data, {
      state: "failed",
      detail: event.reason || `Upstream WebSocket closed (${event.code})`,
    });
    if (data.client !== undefined) closeClient(data.client, event.code, event.reason);
  });
  upstream.addEventListener("error", () => closePair(data, 1011, "upstream error"));
}

function webSocketTarget(target: URL): URL {
  target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
  return target;
}

function queueUpstreamMessage(data: SocketData, event: MessageEvent): void {
  data.upstreamToClient = data.upstreamToClient
    .then(async () => {
      const original = await websocketMessage(event.data);
      if (typeof original === "string" && data.upstreamOrigin?.kind === "chatgpt-websocket") {
        try {
          const parsed = JSON.parse(original) as Record<string, unknown>;
          if (parsed.type === "error") {
            const status = typeof parsed.status === "number" ? parsed.status : 429;
            const quota = parseUsageLimitReset(
              status,
              typeof parsed.headers === "object" && parsed.headers !== null
                ? (parsed.headers as Record<string, string | undefined>)
                : undefined,
              parsed,
            );
            if (quota.isQuotaLimit && quota.resetsAtMs !== undefined) {
              data.bridge?.breakers.openUntil(
                NATIVE_QUOTA_BREAKER_KEY,
                quota.resetsAtMs,
                quota.reason,
              );
              if (data.pendingNativeFailover !== undefined) {
                const failover = data.pendingNativeFailover;
                data.pendingNativeFailover = undefined;
                finishActiveRequest(data, {
                  state: "failed",
                  status,
                  detail: `Native quota reached (${quota.reason ?? "usage_limit_reached"}); failing over to upstream`,
                });
                data.clientToUpstream = data.clientToUpstream
                  .then(() =>
                    runBridgedCreate(
                      data,
                      failover.route,
                      failover.inspected,
                      failover.rawMessage,
                      failover.encoding,
                      failover.processed,
                      failover.sourceFamily,
                      failover.targetFamily,
                      failover.agentScope,
                    ),
                  )
                  .catch(() => closePair(data, 1011, "native failover failed"));
                return;
              }
            }
          } else if (
            parsed.type === "response.created" ||
            parsed.type === "response.output_text.delta" ||
            parsed.type === "response.completed"
          ) {
            data.pendingNativeFailover = undefined;
          }
        } catch {
          // non-JSON or unrelated WS frame
        }
      }
      const message =
        typeof original === "string" && data.nativeRoutedAgents !== undefined
          ? data.nativeRoutedAgents.event(original)
          : original;
      const encoding = typeof original === "string" ? "utf8" : "base64";
      const timing = typeof message === "string" ? trackStreamTiming(data, message) : undefined;
      await data.recorder.record("websocket", "upstream_to_client", original, encoding, {
        ...(message === original || typeof message !== "string"
          ? {}
          : { effectivePayload: message }),
        harness: data.harness,
        project: data.project,
        ...(data.lastRouting === undefined ? {} : { usageFor: data.lastRouting }),
        ...(timing === undefined ? {} : { timing }),
        ...(data.upstreamOrigin === undefined ? {} : { origin: data.upstreamOrigin }),
      });
      const client = data.client;
      if (client === undefined || client.readyState !== WebSocket.OPEN) {
        throw new Error("client websocket is not open");
      }
      if (client.send(message) === 0) throw new Error("client websocket send failed");
      observeResponseEvent(data, message);
    })
    .catch((error) => {
      if (error instanceof RoutedAgentsError && data.client?.readyState === WebSocket.OPEN) {
        data.client.send(wrappedErrorEvent(422, error.message));
        finishActiveRequest(data, {
          state: "failed",
          status: 422,
          detail: error.message,
        });
        closePair(data, 1011, "routed agent call rejected");
      } else closePair(data, 1011, "capture failed");
    });
}

function matchBridgeRoute(
  bridge: BridgeContext | undefined,
  value: string | ArrayBuffer | Uint8Array,
):
  | { route: ModelRoute; inspected: { payload: Record<string, unknown>; model: string } }
  | undefined {
  if (bridge === undefined) return undefined;
  const inspected = inspectResponseModel(value);
  if (inspected === undefined) return undefined;
  const route = modelRouteFor(bridge.getRoutes(), inspected.model);
  if (route === undefined || route.transport !== "http") return undefined;
  const decision = shouldPreferNativeTarget(
    route,
    bridge.breakers,
    bridge.upstreamCache?.get().models?.body,
  );
  if (decision.preferNative) return undefined;
  return { route, inspected };
}

function routedAgentModels(routes: readonly ModelRoute[]): { slug: string; guidance?: string }[] {
  return routes
    .filter(
      (route) => route.enabled && route.transport === "http" && route.handoffClass === "plaintext",
    )
    .map((route) => ({
      slug: route.model.slug,
      ...(route.agentGuidance ? { guidance: route.agentGuidance } : {}),
    }));
}

/**
 * Fulfills one response.create against an HTTP-only upstream: failover runs
 * first, the request event is recorded with the attempt trail, then the SSE
 * stream is forwarded to the client as WebSocket messages. Awaiting the whole
 * response keeps client messages processed in order, without waiting for HTTP EOF.
 */
async function runBridgedCreate(
  data: SocketData,
  route: ModelRoute,
  inspected: { payload: Record<string, unknown>; model: string },
  rawMessage: string | ArrayBuffer | Uint8Array,
  encoding: "utf8" | "base64",
  processed: ReturnType<typeof processClientPayload>,
  controlGeneration: number,
  sourceFamily?: string,
  targetFamily?: string,
  agentScope?: string,
): Promise<void> {
  const bridge = data.bridge;
  if (bridge === undefined) return;
  finishActiveRequest(data, {
    state: "failed",
    detail: "Superseded by a new request on the same WebSocket",
  });
  const liveRequestId = data.liveRequests.start({
    transport: "websocket",
    requestedModel: inspected.model,
    routeSlug: route.model.slug,
    upstream: responseTargetUrl(route, bridge.search).toString(),
    targetModel: route.targets[0]?.upstreamModel ?? route.model.slug,
  });
  data.activeRequestId = liveRequestId;
  data.turnStartedAt = performance.now();
  data.turnFirstTokenAt = undefined;
  const routingBase: CaptureRouting = {
    action: "routed",
    routeSlugs: [route.model.slug],
    upstream: route.upstream.origin,
    requestedModel: inspected.model,
    upstreamModel: route.targets[0]?.upstreamModel ?? route.model.slug,
  };
  const origin: CaptureUpstreamOrigin = {
    kind: "gateway-http",
    url: responseTargetUrl(route, bridge.search).toString(),
  };
  let captureEffectivePayload = processed.effectivePayload;
  const recordRequest = (routing: CaptureRouting) =>
    data.recorder.record("websocket", "client_to_upstream", rawMessage, encoding, {
      effectivePayload: captureEffectivePayload,
      requestSummary: processed.requestSummary,
      transformationChanged: processed.transformationChanged,
      transformationExecutions: processed.transformationExecutions,
      harness: data.harness,
      project: data.project,
      routing,
      origin,
    });

  const proxyConfig = data.proxyConfigSource?.get();
  const scope = agentScope ?? data.continuationSession;
  const prepared = prepareRoutedRequest({
    route,
    routes: bridge.getRoutes(),
    payload: inspected.payload,
    search: bridge.search,
    sessionKey: data.continuationSession,
    sourceFamily,
    targetFamily,
    plaintextHandoffEnabled: proxyConfig?.routed_agents.enabled,
    ...(proxyConfig?.routed_agents.enabled && scope !== undefined
      ? {
          routedAgents: {
            registry: data.routedAgentRegistry,
            scope,
            callerPath: data.routedAgentRegistry.callerPath(data.agentHeaders, inspected.payload),
            instructions: proxyConfig.routed_agents.instructions,
          },
        }
      : {}),
    searchBroker: {
      config: proxyConfig?.search_broker,
      login: bridge.searchLogin,
      observedModelsBody: bridge.upstreamCache?.get().models?.body,
    },
    localWarmup: true,
    storedResponses: data.storedResponses,
    fallbackStoredResponse: data.storedResponse,
    loadedTools: data.loadedTools,
  });
  if (prepared.kind === "failed") {
    const error = prepared.error;
    if (
      prepared.phase === "preflight" &&
      (error instanceof UnreadableAgentMessage || error instanceof ForeignHistoryError)
    ) {
      await recordRequest(routingBase);
      await queueBridgedMessage(data, wrappedErrorEvent(422, error.message), origin);
      data.liveRequests.finish(liveRequestId, {
        state: "failed",
        status: 422,
        detail: error.message,
      });
      if (data.activeRequestId === liveRequestId) data.activeRequestId = undefined;
      return;
    }
    if (prepared.phase === "upstream") {
      noteToolOmissions(route, prepared.omittedTypes, data.liveRequests, liveRequestId);
      if (prepared.omittedTypes.length > 0) {
        routingBase.omittedToolTypes = prepared.omittedTypes;
        captureEffectivePayload = JSON.stringify(prepared.policyPayload);
      }
      if (prepared.agentPayload !== prepared.policyPayload)
        captureEffectivePayload = JSON.stringify(prepared.agentPayload);
      await recordRequest(routingBase);
      await queueBridgedMessage(
        data,
        wrappedErrorEvent(error instanceof SearchBrokerRouteError ? 400 : 502, errorMessage(error)),
        origin,
      );
      data.liveRequests.finish(liveRequestId, { state: "failed", detail: errorMessage(error) });
      if (data.activeRequestId === liveRequestId) data.activeRequestId = undefined;
      return;
    }
    if (prepared.phase === "translation")
      noteToolOmissions(route, prepared.omittedTypes, data.liveRequests, liveRequestId);
    throw error;
  }

  // Warmup creates (generate: false) are answered locally: forwarding them
  // would bill a real generation for a response the client ignores.
  if (prepared.kind === "warmup") {
    if (prepared.agentPayload !== prepared.policyPayload)
      captureEffectivePayload = JSON.stringify(prepared.agentPayload);
    await recordRequest(routingBase);
    for (const event of warmupCompletionEvents(inspected.model)) {
      await queueBridgedMessage(data, event, origin);
    }
    data.liveRequests.finish(liveRequestId, { state: "completed", detail: "Local warmup" });
    if (data.activeRequestId === liveRequestId) data.activeRequestId = undefined;
    return;
  }

  noteToolOmissions(route, prepared.omittedTypes, data.liveRequests, liveRequestId);
  if (prepared.omittedTypes.length > 0) {
    routingBase.omittedToolTypes = prepared.omittedTypes;
    captureEffectivePayload = JSON.stringify(prepared.policyPayload);
  }
  if (prepared.agentPayload !== prepared.policyPayload)
    captureEffectivePayload = JSON.stringify(prepared.agentPayload);
  const {
    authorization,
    searchBroker,
    responseStateKey,
    storedRequest,
    toolBridge,
    routedAgents,
    translatedPayload,
  } = prepared;
  if (prepared.translated) captureEffectivePayload = JSON.stringify(translatedPayload);
  const controller = new AbortController();
  data.bridgeAbort = controller;
  const signal = controller.signal;
  if ((data.bridgeControlGeneration ?? 0) !== controlGeneration) data.bridgeAbort.abort();
  const result = await fetchWithFailover({
    route,
    signal,
    fetchImpl:
      route.api === "anthropic-messages"
        ? anthropicFetch(
            route,
            data.anthropicKey,
            signal,
            false,
            searchBroker === undefined
              ? undefined
              : {
                  search: searchBroker,
                  breakers: bridge.breakers,
                  onResult: (result) => noteBrokerResult(data.liveRequests, liveRequestId, result),
                },
          )
        : route.api === "gemini"
          ? geminiFetch(
              route,
              data.anthropicKey,
              data.bridgeAbort.signal,
              false,
              searchBroker === undefined
                ? undefined
                : {
                    search: searchBroker,
                    breakers: bridge.breakers,
                    onResult: (result) =>
                      noteBrokerResult(data.liveRequests, liveRequestId, result),
                  },
            )
          : undefined,
    breakers: bridge.breakers,
    preferFlexTargets:
      (data.proxyConfigSource?.get().prefer_flex_targets ?? true) &&
      !isFastServiceTier(inspected.payload),
    onEvent: (event) => updateLiveRequestFromFailover(data.liveRequests, liveRequestId, event),
    requestFor: (target) => ({
      url: responseTargetUrl(route, bridge.search, target.upstreamModel),
      init: {
        method: "POST",
        signal,
        headers: {
          ...routedHeaders(bridge.baseHeaders, authorization),
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({
          ...(isFastServiceTier(translatedPayload)
            ? stripServiceTierFromPayload(translatedPayload)
            : translatedPayload),
          model: target.upstreamModel ?? route.model.slug,
          stream: true,
        }),
        redirect: "manual",
      },
    }),
  });
  const routing: CaptureRouting = {
    ...routingBase,
    ...(result.servedBy === undefined ? {} : { upstreamModel: result.servedBy }),
    attempts: result.attempts,
  };
  data.lastRouting = routing;
  await recordRequest(routing);

  if (!result.response.ok || result.response.body === null) {
    if (
      result.response.status === 501 &&
      typeof translatedPayload.previous_response_id === "string"
    ) {
      if (responseStateKey === undefined) data.storedResponse = undefined;
      else data.storedResponses.delete(responseStateKey);
    }
    data.bridgeAbort = undefined;
    const detail = await result.response.text();
    await queueBridgedMessage(data, wrappedErrorEvent(result.response.status, detail), origin);
    data.liveRequests.finish(liveRequestId, {
      state: "failed",
      status: result.response.status,
      detail,
    });
    if (data.activeRequestId === liveRequestId) data.activeRequestId = undefined;
    return;
  }
  data.liveRequests.update(liveRequestId, {
    state: "streaming",
    status: result.response.status,
  });
  let failed = false;
  events: for await (const eventData of parseSseEvents(result.response.body)) {
    for (const toolEvent of toolBridge?.event(eventData) ?? [eventData]) {
      let translatedEvent: string;
      try {
        translatedEvent = routedAgents?.event(toolEvent) ?? toolEvent;
      } catch (error) {
        if (!(error instanceof RoutedAgentsError)) throw error;
        await queueBridgedMessage(data, wrappedErrorEvent(422, error.message), origin);
        data.liveRequests.finish(liveRequestId, {
          state: "failed",
          status: 422,
          detail: error.message,
        });
        if (data.activeRequestId === liveRequestId) data.activeRequestId = undefined;
        data.bridgeAbort = undefined;
        return;
      }
      let terminal = false;
      try {
        const type = JSON.parse(translatedEvent).type;
        failed ||= ["response.failed", "response.incomplete", "error"].includes(type);
        terminal = [
          "response.completed",
          "response.failed",
          "response.incomplete",
          "error",
        ].includes(type);
        if (terminal) data.bridgeAbort = undefined;
      } catch {
        /* upstream data is recorded verbatim */
      }
      if (data.client === undefined || data.client.readyState !== WebSocket.OPEN) break;
      const completed = completedStoredResponse(
        translatedEvent,
        route.model.slug,
        storedRequest?.inputMarkers,
      );
      if (completed !== undefined) {
        if (responseStateKey === undefined) data.storedResponse = completed;
        else data.storedResponses.set(responseStateKey, completed);
      }
      await queueBridgedMessage(
        data,
        rewriteBridgedEvent(translatedEvent, route.model.slug, {
          preserveResponseId: route.bridgeResponseState === "stored",
        }),
        origin,
      );
      if (terminal) {
        // Abort pending HTTP reads before closing the SSE iterator.
        controller.abort();
        break events;
      }
    }
  }
  data.bridgeAbort = undefined;
  data.liveRequests.finish(liveRequestId, {
    state: failed ? "failed" : "completed",
    status: result.response.status,
  });
  if (data.activeRequestId === liveRequestId) data.activeRequestId = undefined;
}

function queueBridgedMessage(
  data: SocketData,
  message: string,
  origin: CaptureUpstreamOrigin,
): Promise<void> {
  data.upstreamToClient = data.upstreamToClient
    .then(async () => {
      const timing = trackStreamTiming(data, message);
      await data.recorder.record("websocket", "upstream_to_client", message, "utf8", {
        harness: data.harness,
        project: data.project,
        ...(data.lastRouting === undefined ? {} : { usageFor: data.lastRouting }),
        ...(timing === undefined ? {} : { timing }),
        origin,
      });
      const client = data.client;
      if (client === undefined || client.readyState !== WebSocket.OPEN) {
        throw new Error("client websocket is not open");
      }
      if (client.send(message) === 0) throw new Error("client websocket send failed");
      observeResponseEvent(data, message);
    })
    .catch(() => closePair(data, 1011, "capture failed"));
  return data.upstreamToClient;
}

function connectWebSocket(
  url: URL,
  headers: Record<string, string>,
  protocols: string[],
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers,
      protocols,
      perMessageDeflate: true,
    });
    const onOpen = () => {
      socket.removeEventListener("error", onError);
      resolve(socket);
    };
    const onError = () => {
      socket.removeEventListener("open", onOpen);
      reject(new Error("upstream WebSocket connection failed"));
    };
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
  });
}

class RequestTooLarge extends Error {
  constructor() {
    super("request body too large");
  }
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

function forwardedHeaders(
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

function forwardedWebSocketHeaders(
  incoming: Headers,
  cloudflareCookie: string | undefined,
): Record<string, string> {
  const headers = forwardedHeaders(incoming, cloudflareCookie);
  for (const name of WEBSOCKET_HANDSHAKE_HEADERS) delete headers[name];
  return headers;
}

function downstreamHeaders(incoming: Headers, target?: URL): Headers {
  const headers = new Headers(incoming);
  for (const name of [...HOP_BY_HOP_HEADERS, "set-cookie"]) headers.delete(name);
  for (const cookie of deviceCheckCookies(incoming, target)) headers.append("set-cookie", cookie);
  return headers;
}

function translatedHeaders(incoming: Headers): Headers {
  const headers = downstreamHeaders(incoming);
  for (const name of ["content-length", "content-encoding", "etag"]) headers.delete(name);
  return headers;
}

async function observePassthrough(
  response: Response,
  upstreamCache: UpstreamCacheStore | undefined,
): Promise<Response> {
  if (!response.ok || upstreamCache === undefined) return response;
  const bytes = new Uint8Array(await response.arrayBuffer());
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

async function observeWhamUsageResponse(
  response: Response,
  breakers: TargetBreakers,
): Promise<Response> {
  if (!response.ok) return response;
  const bytes = new Uint8Array(await response.arrayBuffer());
  try {
    const encoding = response.headers.get("content-encoding")?.toLowerCase() ?? "identity";
    const body: unknown = JSON.parse(new TextDecoder().decode(await decodeBody(bytes, encoding)));
    observeWhamUsageBody(body, breakers);
  } catch {
    // observation is best-effort; pass the response through untouched
  }
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function isFastServiceTier(payload: Record<string, unknown> | undefined): boolean {
  return payload?.service_tier === "priority" || payload?.service_tier === "fast";
}

function stripServiceTierFromPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(payload, "service_tier")) return payload;
  const next = { ...payload };
  delete next.service_tier;
  return next;
}

function stripFastTierFromJson(value: string | ArrayBuffer | Uint8Array): string | undefined {
  try {
    const payload = JSON.parse(typeof value === "string" ? value : new TextDecoder().decode(value));
    if (isFastServiceTier(payload)) return JSON.stringify(stripServiceTierFromPayload(payload));
  } catch {
    // Non-JSON payloads carry no Responses service tier.
  }
  return undefined;
}

function isWhamUsageRequest(method: string, pathname: string): boolean {
  return method === "GET" && pathname.endsWith("/wham/usage");
}

function targetUrl(upstreamOrigin: URL, requestUrl: string): URL {
  const incoming = new URL(requestUrl);
  return new URL(`${incoming.pathname}${incoming.search}`, upstreamOrigin);
}

function parseUpstreamOrigin(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`unsupported upstream protocol: ${url.protocol}`);
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error("upstreamOrigin must contain only scheme and authority");
  }
  return url;
}

function requestedProtocols(value: string | null): string[] {
  return value
    ? value
        .split(",")
        .map((protocol) => protocol.trim())
        .filter(Boolean)
    : [];
}

async function websocketMessage(value: unknown): Promise<string | Uint8Array> {
  if (typeof value === "string") return value;
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error(`unsupported WebSocket message: ${typeof value}`);
}

function finishActiveRequest(
  data: SocketData,
  update: { state: "completed" | "failed"; status?: number; detail?: string },
): void {
  if (data.activeRequestId === undefined) return;
  const id = data.activeRequestId;
  data.activeRequestId = undefined;
  data.liveRequests.finish(id, update);
}

function closePair(data: SocketData, code: number, reason: string): void {
  finishActiveRequest(data, { state: "failed", detail: reason });
  if (data.client !== undefined) closeClient(data.client, code, reason);
  if (data.upstream !== undefined) closeUpstream(data.upstream, code, reason);
}

function observeResponseEvent(data: SocketData, message: string | ArrayBuffer | Uint8Array): void {
  if (data.activeRequestId === undefined || typeof message !== "string") return;
  try {
    const event = JSON.parse(message) as { type?: unknown; status?: unknown };
    if (event.type === "response.created") {
      data.liveRequests.update(data.activeRequestId, { state: "streaming" });
      return;
    }
    if (event.type === "response.completed") {
      finishActiveRequest(data, { state: "completed" });
      return;
    }
    if (event.type === "response.incomplete") {
      finishActiveRequest(data, { state: "failed", detail: "Response incomplete" });
      return;
    }
    if (
      event.type === "error" ||
      event.type === "response.failed" ||
      event.type === "response.error" ||
      event.type === "response.cancelled"
    ) {
      finishActiveRequest(data, {
        state: "failed",
        ...(typeof event.status === "number" ? { status: event.status } : {}),
        ...(event.type === "response.cancelled" ? { detail: "Response cancelled" } : {}),
      });
    }
  } catch {
    // Non-JSON WebSocket frames are unrelated to Responses lifecycle state.
  }
}

function closeClient(socket: Bun.ServerWebSocket<SocketData>, code: number, reason: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const valid = sanitizeCloseCode(code);
  if (valid === undefined) socket.close();
  else socket.close(valid, reason);
}

const FIRST_TOKEN_EVENTS = new Set([
  "response.output_text.delta",
  "response.reasoning_summary_text.delta",
  "response.reasoning_text.delta",
  "response.function_call_arguments.delta",
  "response.output_item.added",
]);

function trackStreamTiming(
  data: SocketData,
  message: string,
): { ttftMs: number; streamMs: number } | undefined {
  if (data.turnStartedAt === undefined) return undefined;
  try {
    const event = JSON.parse(message) as { type?: unknown };
    if (typeof event.type !== "string") return undefined;
    const now = performance.now();
    if (data.turnFirstTokenAt === undefined && FIRST_TOKEN_EVENTS.has(event.type)) {
      data.turnFirstTokenAt = now;
      return undefined;
    }
    if (event.type === "response.completed") {
      const startedAt = data.turnStartedAt;
      const firstAt = data.turnFirstTokenAt ?? now;
      data.turnStartedAt = undefined;
      data.turnFirstTokenAt = undefined;
      return {
        ttftMs: Math.max(0, Math.round(firstAt - startedAt)),
        streamMs: Math.max(0, Math.round(now - firstAt)),
      };
    }
  } catch {
    // Non-JSON frames are ignored.
  }
  return undefined;
}

/** Observe each complete SSE event before its bytes reach the HTTP client. */
function tapRoutedUsage(
  body: ReadableStream<Uint8Array>,
  routing: CaptureRouting,
  recorder: EventRecorder,
  onEvent?: (eventData: string) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const scanner = new SseEventScanner();
  const startedAt = performance.now();
  let firstTokenAt: number | undefined;
  const observe = (eventData: string) => {
    try {
      onEvent?.(eventData);
    } catch {
      // Continuation metadata is best-effort.
    }
    try {
      const now = performance.now();
      const parsed = JSON.parse(eventData) as { type?: unknown };
      if (
        firstTokenAt === undefined &&
        typeof parsed.type === "string" &&
        FIRST_TOKEN_EVENTS.has(parsed.type)
      ) {
        firstTokenAt = now;
      }
      const usage = observePayload(eventData, "upstream_to_client").responseSummary?.usage;
      if (usage !== undefined) {
        const firstAt = firstTokenAt ?? now;
        recorder.recordUsage(routing, usage, undefined, {
          ttftMs: Math.max(0, Math.round(firstAt - startedAt)),
          streamMs: Math.max(0, Math.round(now - firstAt)),
        });
      }
    } catch {
      // Usage observation must not interrupt the upstream stream.
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          for (const eventData of scanner.finish()) observe(eventData);
          reader.releaseLock();
          controller.close();
          return;
        }
        for (const eventData of scanner.push(value)) observe(eventData);
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
      reader.releaseLock();
    },
  });
}

function closeUpstream(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const valid = sanitizeCloseCode(code);
  if (valid === undefined) socket.close();
  else socket.close(valid, reason);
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
