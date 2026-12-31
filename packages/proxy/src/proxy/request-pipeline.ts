import { anthropicFetch } from "./anthropic/adapter.ts";
import { geminiFetch } from "./gemini/adapter.ts";
import {
  brokerErrorSummary,
  nativeSearchLogin,
  SearchBrokerRouteError,
  type BrokerResult,
  type NativeSearchLogin,
  type SearchBroker,
} from "./search-broker.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { CaptureRouting, CaptureUpstreamOrigin } from "../recording/capture.ts";
import { classifyHarness, type HarnessIdentity } from "../context/harness.ts";
import type { Transformation } from "../context/transformation.ts";
import { switchesFor, type EntranceSwitches } from "../config/entrance-switches.ts";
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
import { isModelsRequest, isResponsesPath, isResponsesRequest } from "../routing/paths.ts";
import { rejectedLoginCode } from "./login-rejection.ts";
import { CloudflareCookieJar } from "./cloudflare-cookie-jar.ts";
import { observePayload } from "../recording/payload-observation.ts";
import { CaptureFailure, EventRecorder, processClientPayload } from "./event-recorder.ts";
import { LiveRequestStore } from "../requests/live-request-store.ts";
import {
  downstreamHeaders,
  errorMessage,
  forwardedHeaders,
  forwardedWebSocketHeaders,
  sanitizeCloseCode,
  targetUrl,
  translatedHeaders,
} from "./forwarding.ts";
import {
  LoginUnavailableError,
  sendWithNativeLogin,
  withNativeLogin,
  withoutNativeLogin,
  type NativeLogin,
  type NativeLoginSource,
} from "./native-login.ts";
import {
  connectWebSocket,
  fetchNative,
  UpstreamRefusedError,
  UpstreamUnreachableError,
} from "./upstream-connection.ts";
import type { RequestSource } from "../recording/source.ts";

const DEFAULT_MAX_REQUEST_BYTES = 64 * 1024 * 1024;

/** Responses a remote client may continue on one WebSocket; Codex only uses the last. */
const MAX_OWN_RESPONSES = 64;

/**
 * What the entrance that accepted a request knows about it. Its login is the only one sent to
 * ChatGPT: the pipeline never forwards one from request headers.
 */
export interface RequestContext extends NativeLoginSource {
  source: RequestSource;
  /**
   * Set when the client must not see details of this host, such as paths and variable names.
   * Gets the cause of a failure, and the client gets a general message.
   */
  logFailure?: (cause: string) => void;
}

export interface RequestPipelineOptions {
  upstreamOrigin: URL;
  recorder: EventRecorder;
  cookies: CloudflareCookieJar;
  /** Persistent 32-byte key for encrypted Anthropic reasoning and compaction replay. */
  anthropicKey?: Uint8Array;
  proxyConfigSource?: Pick<ProxyConfigStore, "get">;
  maxRequestBytes?: number;
  transformationSource?: TransformationSource;
  modelRouteSource?: ModelRouteSource;
  upstreamCache?: UpstreamCacheStore;
  /** Dynamic model catalog store; falls back to the packaged fixture when omitted. */
  modelCatalog?: Pick<ModelCatalogStore, "models">;
  /** Baked-in model catalog override (mainly for tests); defaults to modelCatalog or packaged fixture. */
  fixtureModels?: ModelDefinition[];
  /** Shared circuit-breaker registry for route targets; defaults to a fresh one. */
  breakers?: TargetBreakers;
  project?: string;
  liveRequests?: LiveRequestStore;
  /** Persist route continuation state beside the proxy's other data files. */
  sessionCacheDirectory?: string;
}

/**
 * Handles requests to the native upstream and model routes, whichever listener accepted them.
 * The listener must pass its WebSocket events to `websocket`.
 */
export interface RequestPipeline {
  /**
   * `upgrade` accepts the client's WebSocket with the given data; `request` need not be the one
   * the client sent. Resolves to undefined once upgraded.
   */
  handle(
    request: Request,
    upgrade: (data: SocketData) => boolean,
    context: RequestContext,
  ): Promise<Response | undefined>;
  websocket: Bun.WebSocketHandler<SocketData>;
  /** Closes a client's WebSocket and stops its upstream work, without waiting for the client. */
  disconnect(client: Bun.ServerWebSocket<SocketData>, code: number, reason: string): void;
  /** Writes pending session state to disk. Call after the listeners have stopped. */
  flush(): Promise<void>;
}

interface PipelineDependencies {
  upstreamOrigin: URL;
  recorder: EventRecorder;
  cookies: CloudflareCookieJar;
  anthropicKey: Uint8Array;
  proxyConfigSource?: Pick<ProxyConfigStore, "get">;
  maxRequestBytes: number;
  transformationSource: TransformationSource;
  modelRouteSource: ModelRouteSource;
  upstreamCache?: UpstreamCacheStore;
  getFixtureModels: () => ModelDefinition[];
  breakers: TargetBreakers;
  project?: string;
  liveRequests: LiveRequestStore;
  storedResponses: StoredResponseRegistry;
  loadedTools: LoadedToolRegistry;
  routedAgentRegistry: RoutedAgentRegistry;
}

/**
 * The dependencies as the entrance's switches leave them. Each is a live view, so a changed switch
 * also applies to WebSockets that are already open.
 */
function throughEntrance(
  dependencies: PipelineDependencies,
  source: RequestSource,
): PipelineDependencies & { switches: () => Readonly<EntranceSwitches> } {
  const { proxyConfigSource, transformationSource, modelRouteSource } = dependencies;
  const switches = () => switchesFor(proxyConfigSource?.get(), source);
  const captures = () => switches().capture;
  return {
    ...dependencies,
    switches,
    recorder: dependencies.recorder.forSource(source),
    transformationSource: { get: () => (switches().transform ? transformationSource.get() : []) },
    modelRouteSource: { get: () => (switches().routes ? modelRouteSource.get() : NO_ROUTES) },
    ...(proxyConfigSource === undefined
      ? {}
      : {
          proxyConfigSource: {
            // Routed agents hand work to model routes, so they go with them.
            get() {
              const config = proxyConfigSource.get();
              return switches().routes
                ? config
                : { ...config, routed_agents: { ...config.routed_agents, enabled: false } };
            },
          },
        }),
    // These two hold tool definitions and agent names from requests; the others only hashes.
    loadedTools: dependencies.loadedTools.persistingWhile(captures),
    routedAgentRegistry: dependencies.routedAgentRegistry.persistingWhile(captures),
  };
}

export interface TransformationSource {
  get(): Transformation[];
}

export interface ModelRouteSource {
  get(): { routes: ModelRoute[]; adjustments: ModelAdjustment[]; fixturePins: string[] };
}

const NO_ROUTES: ReturnType<ModelRouteSource["get"]> = {
  routes: [],
  adjustments: [],
  fixturePins: [],
};

interface BridgeContext {
  getRoutes: () => readonly ModelRoute[];
  search: string;
  /** Forwarded handshake headers, without the ChatGPT login. */
  baseHeaders: Record<string, string>;
  /** The ChatGPT login; only the search broker's native source may send it. */
  searchLogin: () => Promise<NativeSearchLogin | undefined>;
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

export interface SocketData {
  context: RequestContext;
  switches: () => Readonly<EntranceSwitches>;
  /** Set once the client is gone, so nothing queued for it starts upstream work. */
  closed: boolean;
  /** Ids of responses this socket received; see refuseForeignResponse. */
  ownResponses: Set<string>;
  anthropicKey: Uint8Array;
  proxyConfigSource?: Pick<ProxyConfigStore, "get">;
  responsesSocket: boolean;
  bridgeAbort?: AbortController;
  /** Origin of an in-flight bridged HTTP response.create on this WebSocket. */
  activeBridgedOrigin?: CaptureUpstreamOrigin;
  /** Which peer served the most recent response.create on this WebSocket. */
  lastTurnTarget?: "bridged-http" | "upstream-ws";
  /** Origin of the most recent bridged HTTP turn on this WebSocket. */
  lastBridgedOrigin?: CaptureUpstreamOrigin;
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

export async function createRequestPipeline(
  options: RequestPipelineOptions,
): Promise<RequestPipeline> {
  const { sessionCacheDirectory } = options;
  const storedResponses = sessionCacheDirectory
    ? await StoredResponseRegistry.open(join(sessionCacheDirectory, "stored-responses-cache.json"))
    : new StoredResponseRegistry();
  const loadedTools = sessionCacheDirectory
    ? await LoadedToolRegistry.open(join(sessionCacheDirectory, "loaded-tools-cache.json"))
    : new LoadedToolRegistry();
  const routedAgentRegistry = sessionCacheDirectory
    ? await RoutedAgentRegistry.open(join(sessionCacheDirectory, "routed-agents-cache.json"))
    : new RoutedAgentRegistry();
  const dependencies: PipelineDependencies = {
    upstreamOrigin: options.upstreamOrigin,
    recorder: options.recorder,
    cookies: options.cookies,
    anthropicKey: options.anthropicKey ?? randomBytes(32),
    proxyConfigSource: options.proxyConfigSource,
    maxRequestBytes: options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
    transformationSource: options.transformationSource ?? { get: () => [] },
    modelRouteSource: options.modelRouteSource ?? { get: () => NO_ROUTES },
    upstreamCache: options.upstreamCache,
    getFixtureModels: () =>
      options.fixtureModels ?? options.modelCatalog?.models() ?? modelsFixture(),
    breakers: options.breakers ?? new TargetBreakers(),
    project: options.project,
    liveRequests: options.liveRequests ?? new LiveRequestStore(),
    storedResponses,
    loadedTools,
    routedAgentRegistry,
  };
  return {
    handle(request, upgrade, context) {
      const scoped = throughEntrance(dependencies, context.source);
      return isWebSocketUpgrade(request)
        ? upgradeWebSocket(request, upgrade, context, scoped)
        : proxyHttpRequest(request, context, scoped);
    },
    websocket: socketHandler,
    disconnect(client, code, reason) {
      stopSocket(client.data, code, reason);
      closeClient(client, code, reason);
    },
    async flush() {
      await Promise.all([
        storedResponses.flush(),
        loadedTools.flush(),
        routedAgentRegistry.flush(),
      ]);
    },
  };
}

const socketHandler: Bun.WebSocketHandler<SocketData> = {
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
    const encoding = typeof message === "string" ? "utf8" : "base64";
    const frame = data.responsesSocket ? parseResponsesSocketFrame(message) : undefined;
    if (frame !== undefined && frame.kind !== "response.create") {
      if (frame.kind === "response.cancel" && data.bridgeAbort !== undefined) {
        data.bridgeAbort.abort();
        return;
      }
      if (data.activeBridgedOrigin !== undefined) {
        const origin = data.activeBridgedOrigin;
        if (frame.kind === "response.interrupt") {
          try {
            refuseForeignResponse(data, message);
          } catch (error) {
            if (isAnswerable(error)) {
              const { event } = failureEvent(error, data.context);
              if (client.readyState === WebSocket.OPEN) client.send(event);
              return;
            }
            data.context.logFailure?.(errorMessage(error));
            closePair(data, 1011, "capture failed");
            return;
          }
          void recordAndRejectBridgedInterrupt(data, message as string, frame.responseId, origin);
          return;
        }
        if (frame.kind === "other") {
          void recordIgnoredControlFrame(data, message, encoding, frame.frameType, origin);
          return;
        }
      }
    }
    data.clientToUpstream = data.clientToUpstream
      .then(async () => {
        if (data.closed) return;
        refuseForeignResponse(data, message);
        if (
          frame !== undefined &&
          frame.kind !== "response.create" &&
          (data.lastTurnTarget === "bridged-http" || data.upstream === undefined)
        ) {
          if (frame.kind === "response.interrupt") {
            await recordAndRejectBridgedInterrupt(
              data,
              message as string,
              frame.responseId,
              data.lastBridgedOrigin,
            );
          } else if (frame.kind === "other") {
            await recordIgnoredControlFrame(
              data,
              message,
              encoding,
              frame.frameType,
              data.lastBridgedOrigin,
            );
          }
          return;
        }
        if (data.connectedRoute !== undefined && !data.switches().routes) leaveRoute(data);
        const processed = processClientPayload(message, encoding, data.transformationSource.get(), {
          source: data.context.source,
          harness: data.harness,
          project: data.project,
        });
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
        if (bridged !== undefined) {
          try {
            await runBridgedCreate(
              data,
              bridged.route,
              bridged.inspected,
              message,
              encoding,
              processed,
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
            source: data.context.source,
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
            noteToolOmissions(policyRoute, omittedTypes, data.liveRequests, data.activeRequestId);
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
          let connected: Awaited<ReturnType<typeof data.connectUpstream>>;
          try {
            connected = await data.connectUpstream(outbound);
          } catch (error) {
            const failover = data.pendingNativeFailover;
            if (!(error instanceof LoginUnavailableError) || failover === undefined) throw error;
            data.pendingNativeFailover = undefined;
            finishActiveRequest(data, {
              state: "failed",
              detail: "ChatGPT login unavailable; failing over to upstream",
            });
            await runPendingFailover(data, failover);
            return;
          }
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
        // A native turn after a routed one is not the route's usage.
        else if (liveInspected !== undefined && data.connectedRoute === undefined)
          data.lastRouting = undefined;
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
        if (frame === undefined || frame.kind === "response.create")
          data.lastTurnTarget = "upstream-ws";
        upstream.send(outbound);
      })
      .catch((error) => {
        if (data.closed) return;
        if (isAnswerable(error)) {
          const { status, event } = failureEvent(error, data.context);
          finishActiveRequest(data, { state: "failed", status, detail: errorMessage(error) });
          if (client.readyState === WebSocket.OPEN) client.send(event);
          return;
        }
        data.context.logFailure?.(errorMessage(error));
        closePair(data, 1011, "capture failed");
      });
  },
  close(client, code, reason) {
    stopSocket(client.data, code, reason);
  },
};

/** Drops the connection to a route's upstream, so the next request connects to ChatGPT. */
function leaveRoute(data: SocketData): void {
  const { upstream } = data;
  data.upstream = undefined;
  data.upstreamOrigin = undefined;
  data.connectedRoute = undefined;
  if (data.lastTurnTarget === "upstream-ws") data.lastTurnTarget = undefined;
  if (upstream !== undefined) closeUpstream(upstream, 1000, "model routes turned off");
}

function stopSocket(data: SocketData, code: number, reason: string): void {
  data.closed = true;
  data.bridgeAbort?.abort();
  finishActiveRequest(data, {
    state: "failed",
    detail: reason || `Client WebSocket closed (${code})`,
  });
  if (data.upstream !== undefined) closeUpstream(data.upstream, code, reason);
}

/**
 * The headers that key state kept between requests. A remote client chooses its session ids, so
 * the login headers it cannot choose are replaced with its key's id; `client-key:` is never a
 * ChatGPT account.
 */
function sessionHeaders(headers: Headers, source: RequestSource): Headers {
  if (source.kind === "local") return headers;
  const scoped = new Headers(headers);
  scoped.delete("authorization");
  scoped.set("chatgpt-account-id", `client-key:${source.id}`);
  return scoped;
}

/** Codex retries this code with the full request. */
class ForeignResponseError extends Error {
  readonly code = "previous_response_not_found";

  constructor() {
    super("Previous response not found");
  }
}

/**
 * Upstreams store responses per login, which all remote clients share, so a remote client may
 * only continue a response it received on the same WebSocket. That is all Codex does. It never
 * refers to stored items either.
 */
function refuseForeignResponse(
  data: Pick<SocketData, "context" | "ownResponses" | "activeBridgedOrigin" | "lastTurnTarget">,
  body: string | ArrayBuffer | Uint8Array,
): void {
  if (data.context.source.kind === "local") return;
  const frame = parseResponsesSocketFrame(body);
  if (frame.kind === "response.interrupt") {
    const ownStatelessBridge =
      frame.responseId === "" &&
      (data.activeBridgedOrigin !== undefined || data.lastTurnTarget === "bridged-http");
    if (!ownStatelessBridge && !data.ownResponses.has(frame.responseId)) {
      throw new ForeignResponseError();
    }
    return;
  }
  const payload = inspectResponseModel(body)?.payload;
  if (
    Array.isArray(payload?.input) &&
    payload.input.some((item: { type?: unknown } | null) => item?.type === "item_reference")
  )
    throw new ForeignResponseError();
  const previous = payload?.previous_response_id;
  if (previous === undefined || previous === null || previous === "") return;
  if (typeof previous !== "string" || !data.ownResponses.has(previous))
    throw new ForeignResponseError();
}

function rememberOwnResponse(data: SocketData, message: string | ArrayBuffer | Uint8Array): void {
  if (data.context.source.kind === "local" || typeof message !== "string") return;
  try {
    const event = JSON.parse(message) as { response?: { id?: unknown } } | null;
    const id = event?.response?.id;
    if (typeof id !== "string" || id === "") return;
    data.ownResponses.delete(id);
    data.ownResponses.add(id);
    for (const oldest of data.ownResponses) {
      if (data.ownResponses.size <= MAX_OWN_RESPONSES) break;
      data.ownResponses.delete(oldest);
    }
  } catch {
    // Not a Responses event.
  }
}

/** For uses where a request can do without the login, such as an optional search source. */
async function loginIfAvailable(context: RequestContext): Promise<NativeLogin> {
  try {
    return await context.nativeLogin();
  } catch (error) {
    context.logFailure?.(errorMessage(error));
    return {};
  }
}

async function searchLoginFor(
  context: RequestContext,
  headers: Record<string, string>,
  upstreamOrigin: URL,
  cloudflareCookie: string | undefined,
): Promise<NativeSearchLogin | undefined> {
  const login = await loginIfAvailable(context);
  return nativeSearchLogin(
    new Headers(withNativeLogin(headers, login)),
    upstreamOrigin,
    cloudflareCookie,
    { nativeLogin: async () => login, onLoginRefused: context.onLoginRefused },
  );
}

interface Failure {
  status: number;
  code: string;
  /** What a client that must not see host details is told. */
  message: string;
}

function describeFailure(error: unknown): Failure {
  const message = errorMessage(error);
  if (error instanceof RequestTooLarge) return { status: 413, code: "request_too_large", message };
  if (error instanceof ForeignResponseError) return { status: 400, code: error.code, message };
  if (error instanceof ToolPolicyError) return { status: 400, code: "invalid_request", message };
  if (
    error instanceof UnreadableAgentMessage ||
    error instanceof RoutedAgentsError ||
    error instanceof ForeignHistoryError
  )
    return { status: 422, code: "invalid_request", message };
  if (error instanceof SearchBrokerRouteError)
    return {
      status: 400,
      code: "web_search_unavailable",
      message: "No web search source is available for this model",
    };
  if (error instanceof RouteUnavailable)
    return { status: 502, code: "route_unavailable", message: "Model route is unavailable" };
  if (error instanceof LoginUnavailableError)
    return { status: 503, code: "login_unavailable", message: "Shared Login is unavailable" };
  if (error instanceof UpstreamUnreachableError)
    return {
      status: 502,
      code: "upstream_unreachable",
      message: "Upstream could not be reached",
    };
  return { status: 500, code: "internal", message: "Internal error" };
}

/** Failures of one request, after which its WebSocket stays usable. */
function isAnswerable(error: unknown): boolean {
  return error instanceof UpstreamRefusedError || describeFailure(error).status !== 500;
}

function failureEvent(error: unknown, context: RequestContext): { status: number; event: string } {
  context.logFailure?.(errorMessage(error));
  if (error instanceof UpstreamRefusedError)
    return { status: error.status, event: wrappedErrorEvent(error.status, error.body) };
  const { status, code, message } = describeFailure(error);
  if (context.logFailure === undefined && !(error instanceof ForeignResponseError))
    return { status, event: wrappedErrorEvent(status, errorMessage(error)) };
  return {
    status,
    event: wrappedErrorEvent(status, JSON.stringify({ error: { code, message } })),
  };
}

function failureResponse(error: unknown, context: RequestContext): Response {
  if (error instanceof UpstreamRefusedError)
    return new Response(error.body, {
      status: error.status,
      headers: downstreamHeaders(error.headers),
    });
  const { status, code, message } = describeFailure(error);
  if (context.logFailure !== undefined) {
    context.logFailure(errorMessage(error));
    return Response.json({ error: { message, code } }, { status });
  }
  return new Response(error instanceof CaptureFailure ? "capture failed" : errorMessage(error), {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

async function proxyHttpRequest(
  request: Request,
  context: RequestContext,
  dependencies: PipelineDependencies,
): Promise<Response> {
  const {
    upstreamOrigin,
    recorder,
    cookies,
    maxRequestBytes,
    transformationSource,
    modelRouteSource,
    upstreamCache,
    project,
    getFixtureModels,
    breakers,
    liveRequests,
    storedResponses,
    loadedTools,
    routedAgentRegistry,
    anthropicKey,
    proxyConfigSource,
  } = dependencies;
  let liveRequestId: string | undefined;
  try {
    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > maxRequestBytes) throw new RequestTooLarge();
    const rawBody = Buffer.from(await request.arrayBuffer());
    if (rawBody.byteLength > maxRequestBytes) throw new RequestTooLarge();
    const contentEncoding = request.headers.get("content-encoding")?.toLowerCase() ?? "identity";
    const body = Buffer.from(await decodeBody(rawBody, contentEncoding));
    // Over HTTP no earlier response counts as the client's own; Codex always sends full input.
    refuseForeignResponse({ context, ownResponses: new Set() }, body);
    const stateHeaders = sessionHeaders(request.headers, context.source);
    const harness = classifyHarness(request.headers);
    const processed = processClientPayload(body, "utf8", transformationSource.get(), {
      source: context.source,
      harness,
      project,
    });

    const requestUrl = new URL(request.url);
    const routeSet = modelRouteSource.get();
    const routes = routeSet.routes;
    const target = targetUrl(upstreamOrigin, request.url);
    const isResponses = isResponsesRequest(request.method, requestUrl.pathname);
    const routingOnlyFastMode = proxyConfigSource?.get().routing_only_fast_mode !== undefined;
    // Login-free: the login is added only where a request leaves for ChatGPT.
    let headers = withoutNativeLogin(forwardedHeaders(request.headers, cookies.header()));
    if (contentEncoding !== "identity" && contentEncoding.length > 0) {
      delete headers["content-encoding"];
      delete headers["content-length"];
    }
    const sendNative = async (
      nativeHeaders: Record<string, string>,
      nativeBody: string | ArrayBuffer | Uint8Array,
    ): Promise<Response> => {
      const { response } = await sendWithNativeLogin(
        context,
        (login) =>
          fetchNative(target, {
            method: request.method,
            headers: withNativeLogin(nativeHeaders, login),
            body: request.method === "GET" || request.method === "HEAD" ? undefined : nativeBody,
            redirect: "manual",
            decompress: false,
          }),
        (answer) => answer.loginRefusal,
      );
      return response;
    };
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
      const sanitizedNative = sanitizeMixedProviderHistory(matchedRoute.inspected.payload, {
        target: "native",
      });
      const stripFast =
        (routingOnlyFastMode || nativeHttpDecision.nativeTarget?.stripServiceTier) &&
        isFastServiceTier(sanitizedNative);
      const nativeBody =
        sanitizedNative !== matchedRoute.inspected.payload || stripFast
          ? JSON.stringify(
              stripFast ? stripServiceTierFromPayload(sanitizedNative) : sanitizedNative,
            )
          : undefined;
      const nativeHeaders = { ...headers };
      if (nativeBody !== undefined) {
        captureEffectivePayload = nativeBody;
        delete nativeHeaders["content-encoding"];
        delete nativeHeaders["content-length"];
      }
      const nativeCandidate = await sendNative(nativeHeaders, nativeBody ?? outbound).catch(
        (error: unknown) => {
          if (error instanceof LoginUnavailableError) return undefined;
          throw error;
        },
      );
      if (nativeCandidate === undefined) {
        routedRequest = matchedRoute;
      } else if (!nativeCandidate.ok && isNativeFailoverStatus(nativeCandidate.status)) {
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
        : routedAgentRegistry.sourceFamily(stateHeaders, inspectedAgent.payload);
    const agentScope =
      inspectedAgent !== undefined
        ? routedAgentRegistry.observeAgent(
            stateHeaders,
            inspectedAgent.model,
            inspectedAgent.payload,
            targetFamily,
          )
        : undefined;
    if (isResponses) {
      const inspected = inspectResponseModel(processed.value);
      const route = routedRequest?.route;
      liveRequestId = liveRequests.start({
        source: context.source,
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
      const scope = agentScope ?? continuationSessionKey(stateHeaders);
      const prepared = prepareRoutedRequest({
        route,
        routes,
        payload: inspected.payload,
        search: requestUrl.search,
        sessionKey: continuationSessionKey(stateHeaders),
        sourceFamily: historySourceFamily,
        targetFamily,
        plaintextHandoffEnabled: proxyConfig?.routed_agents.enabled,
        ...(proxyConfig?.routed_agents.enabled && scope !== undefined
          ? {
              routedAgents: {
                registry: routedAgentRegistry,
                scope,
                callerPath: routedAgentRegistry.callerPath(stateHeaders, inspected.payload),
                instructions: proxyConfig.routed_agents.instructions,
              },
            }
          : {}),
        searchBroker: {
          config: proxyConfig?.search_broker,
          login: await searchLoginFor(context, headers, upstreamOrigin, cookies.header()),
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
      const scope = agentScope ?? continuationSessionKey(stateHeaders);
      if (scope !== undefined && proxyConfigSource?.get().routed_agents.enabled) {
        nativeStreamRequested = inspectedAgent.payload.stream === true;
        nativeRoutedAgents = new NativeRoutedAgentsBridge(
          routedAgentModels(routes),
          scope,
          routedAgentRegistry,
          routedAgentRegistry.callerPath(stateHeaders, inspectedAgent.payload),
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
        ? (nativeHttpFallbackResponse ?? (await sendNative(headers, outbound)))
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
            source: context.source,
            harness,
            project,
          }).models,
      });
    }
    if (isWhamUsageRequest(request.method, requestUrl.pathname)) {
      return await observeWhamUsageResponse(downstream, breakers);
    }
    return downstream;
  } catch (error) {
    if (liveRequestId !== undefined) {
      liveRequests.finish(liveRequestId, { state: "failed", detail: errorMessage(error) });
    }
    return failureResponse(error, context);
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
  upgrade: (data: SocketData) => boolean,
  context: RequestContext,
  dependencies: ReturnType<typeof throughEntrance>,
): Promise<Response | undefined> {
  const {
    upstreamOrigin,
    recorder,
    cookies,
    transformationSource,
    modelRouteSource,
    project,
    breakers,
    liveRequests,
    storedResponses,
    loadedTools,
    routedAgentRegistry,
    anthropicKey,
    proxyConfigSource,
    upstreamCache,
    switches,
  } = dependencies;
  try {
    const requestUrl = new URL(request.url);
    const getRoutes = () => modelRouteSource.get().routes.filter((route) => route.enabled);
    const responsesSocket = isResponsesPath(requestUrl.pathname);
    const lazyRouting = getRoutes().length > 0 && responsesSocket;
    const cloudflareCookie = cookies.header();
    // Login-free: the login is added only where a connection or search leaves for ChatGPT.
    const baseHeaders = withoutNativeLogin(
      forwardedWebSocketHeaders(request.headers, cloudflareCookie),
    );
    const protocols = requestedProtocols(request.headers.get("sec-websocket-protocol"));
    const connect = async (target: URL, headers: Record<string, string>) => {
      const outcome = await connectWebSocket(target, headers, protocols);
      if (outcome instanceof UpstreamRefusedError) throw outcome;
      return outcome;
    };
    const connectNative = async (target: URL) => {
      const outcome = await sendWithNativeLogin(
        context,
        (login) => connectWebSocket(target, withNativeLogin(baseHeaders, login), protocols),
        (result) =>
          result instanceof UpstreamRefusedError
            ? rejectedLoginCode(result.status, result.headers, result.body)
            : undefined,
      );
      if (outcome instanceof UpstreamRefusedError) throw outcome;
      return outcome;
    };
    const stateHeaders = sessionHeaders(request.headers, context.source);
    const data: SocketData = {
      context,
      switches,
      closed: false,
      ownResponses: new Set(),
      recorder,
      clientToUpstream: Promise.resolve(),
      upstreamToClient: Promise.resolve(),
      pendingUpstream: [],
      harness: classifyHarness(request.headers),
      ...(project === undefined ? {} : { project }),
      transformationSource,
      liveRequests,
      continuationSession: continuationSessionKey(stateHeaders),
      agentHeaders: stateHeaders,
      storedResponses,
      loadedTools,
      routedAgentRegistry,
      anthropicKey,
      proxyConfigSource,
      responsesSocket,
    };

    // Without routes too: they can be turned on while the socket is open.
    if (responsesSocket)
      data.bridge = {
        getRoutes,
        search: requestUrl.search,
        baseHeaders,
        searchLogin: () => searchLoginFor(context, baseHeaders, upstreamOrigin, cloudflareCookie),
        breakers,
        upstreamCache,
      };
    if (lazyRouting) {
      const defaultTarget = webSocketTarget(targetUrl(upstreamOrigin, request.url));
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
        const upstream =
          route === undefined
            ? await connectNative(target)
            : await connect(
                target,
                routedHeaders(baseHeaders, authorizationFor(route, process.env)),
              );
        if (data.closed) {
          upstream.close();
          throw new Error("client websocket is not open");
        }
        data.upstreamOrigin = {
          kind: route === undefined ? "chatgpt-websocket" : "gateway-websocket",
          url: target.toString(),
        };
        data.upstream = upstream;
        attachUpstream(data, upstream);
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
      if (upgrade(data)) return undefined;
      return new Response("WebSocket upgrade failed", { status: 500 });
    }

    const chatgptTarget = webSocketTarget(targetUrl(upstreamOrigin, request.url));
    const upstream = await connectNative(chatgptTarget);
    data.upstreamOrigin = { kind: "chatgpt-websocket", url: chatgptTarget.toString() };
    data.upstream = upstream;
    attachUpstream(data, upstream);

    if (upgrade(data)) return undefined;
    upstream.close(1011, "client upgrade failed");
    return new Response("WebSocket upgrade failed", { status: 500 });
  } catch (error) {
    return failureResponse(error, context);
  }
}

function attachUpstream(data: SocketData, upstream: WebSocket): void {
  upstream.binaryType = "nodebuffer";
  // One that leaveRoute replaced says nothing more to the client.
  const replaced = () => data.upstream !== upstream;
  upstream.addEventListener("message", (event) => {
    if (replaced()) return;
    if (data.client === undefined) data.pendingUpstream.push(event);
    else queueUpstreamMessage(data, event);
  });
  upstream.addEventListener("close", (event) => {
    if (replaced()) return;
    finishActiveRequest(data, {
      state: "failed",
      detail: event.reason || `Upstream WebSocket closed (${event.code})`,
    });
    if (data.client !== undefined) closeClient(data.client, event.code, event.reason);
  });
  upstream.addEventListener("error", () => {
    if (!replaced()) closePair(data, 1011, "upstream error");
  });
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
                  .then(() => runPendingFailover(data, failover))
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
      rememberOwnResponse(data, message);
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

function runPendingFailover(data: SocketData, failover: PendingNativeFailover): Promise<void> {
  return runBridgedCreate(
    data,
    failover.route,
    failover.inspected,
    failover.rawMessage,
    failover.encoding,
    failover.processed,
    failover.sourceFamily,
    failover.targetFamily,
    failover.agentScope,
  );
}

/**
 * Fulfills one response.create against an HTTP-only upstream: failover runs
 * first, the request event is recorded with the attempt trail, then the SSE
 * stream is forwarded to the client as WebSocket messages. Awaiting the whole
 * stream keeps client messages processed in order.
 */
async function runBridgedCreate(
  data: SocketData,
  route: ModelRoute,
  inspected: { payload: Record<string, unknown>; model: string },
  rawMessage: string | ArrayBuffer | Uint8Array,
  encoding: "utf8" | "base64",
  processed: ReturnType<typeof processClientPayload>,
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
    source: data.context.source,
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
  data.activeBridgedOrigin = origin;
  data.lastTurnTarget = "bridged-http";
  data.lastBridgedOrigin = origin;
  try {
    await runBridgedCreateBody(
      data,
      bridge,
      route,
      inspected,
      rawMessage,
      encoding,
      processed,
      liveRequestId,
      routingBase,
      origin,
      sourceFamily,
      targetFamily,
      agentScope,
    );
  } finally {
    data.activeBridgedOrigin = undefined;
  }
}

async function runBridgedCreateBody(
  data: SocketData,
  bridge: BridgeContext,
  route: ModelRoute,
  inspected: { payload: Record<string, unknown>; model: string },
  rawMessage: string | ArrayBuffer | Uint8Array,
  encoding: "utf8" | "base64",
  processed: ReturnType<typeof processClientPayload>,
  liveRequestId: string,
  routingBase: CaptureRouting,
  origin: CaptureUpstreamOrigin,
  sourceFamily?: string,
  targetFamily?: string,
  agentScope?: string,
): Promise<void> {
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
      login: await bridge.searchLogin(),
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
      await queueBridgedMessage(data, failureEvent(error, data.context).event, origin);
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
  data.bridgeAbort = new AbortController();
  // The client may have left while the login was read.
  if (data.closed) data.bridgeAbort.abort();
  const result = await fetchWithFailover({
    route,
    signal: data.bridgeAbort.signal,
    fetchImpl:
      route.api === "anthropic-messages"
        ? anthropicFetch(
            route,
            data.anthropicKey,
            data.bridgeAbort.signal,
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
  for await (const eventData of parseSseEvents(result.response.body)) {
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
      try {
        const type = JSON.parse(translatedEvent).type;
        failed ||= ["response.failed", "response.incomplete", "error"].includes(type);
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
      rememberOwnResponse(data, message);
      if (client.send(message) === 0) throw new Error("client websocket send failed");
      observeResponseEvent(data, message);
    })
    .catch(() => closePair(data, 1011, "capture failed"));
  return data.upstreamToClient;
}

type ResponsesSocketFrame =
  | { kind: "response.create" }
  | { kind: "response.interrupt"; responseId: string }
  | { kind: "response.cancel" }
  | { kind: "other"; frameType?: string };

function parseResponsesSocketFrame(value: string | ArrayBuffer | Uint8Array): ResponsesSocketFrame {
  if (typeof value !== "string") return { kind: "other" };
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { kind: "other" };
    }
    const record = parsed as Record<string, unknown>;
    if (record.type === "response.create") return { kind: "response.create" };
    if (record.type === "response.interrupt") {
      return {
        kind: "response.interrupt",
        responseId: typeof record.response_id === "string" ? record.response_id : "",
      };
    }
    if (record.type === "response.cancel") return { kind: "response.cancel" };
    return {
      kind: "other",
      ...(typeof record.type === "string" ? { frameType: record.type } : {}),
    };
  } catch {
    return { kind: "other" };
  }
}

function interruptFailedEvent(responseId: string, message: string): string {
  return JSON.stringify({
    type: "response.interrupt.failed",
    response_id: responseId,
    error: { code: "interrupt_not_supported", message },
  });
}

function recordAndRejectBridgedInterrupt(
  data: SocketData,
  rawMessage: string,
  responseId: string,
  origin: CaptureUpstreamOrigin | undefined,
): Promise<void> {
  const reply = interruptFailedEvent(
    responseId,
    "Bridged HTTP upstream does not support response interruption",
  );
  // Serialize on upstreamToClient so the acknowledgement never interleaves with
  // an in-flight bridged stream and capture order matches wire order.
  data.upstreamToClient = data.upstreamToClient
    .then(async () => {
      if (data.closed) return;
      await data.recorder.record("websocket", "client_to_upstream", rawMessage, "utf8", {
        harness: data.harness,
        project: data.project,
        ...(origin === undefined ? {} : { origin }),
      });
      await data.recorder.record("websocket", "upstream_to_client", reply, "utf8", {
        harness: data.harness,
        project: data.project,
        ...(origin === undefined ? {} : { origin }),
      });
      const client = data.client;
      if (client === undefined || client.readyState !== WebSocket.OPEN) {
        throw new Error("client websocket is not open");
      }
      if (client.send(reply) === 0) throw new Error("client websocket send failed");
    })
    .catch(() => closePair(data, 1011, "capture failed"));
  return data.upstreamToClient;
}

function recordIgnoredControlFrame(
  data: SocketData,
  rawMessage: string | ArrayBuffer | Uint8Array,
  encoding: "utf8" | "base64",
  frameType: string | undefined,
  origin: CaptureUpstreamOrigin | undefined,
): Promise<void> {
  const label = frameType ?? "non-response.create";
  data.context.logFailure?.(
    `Ignored WebSocket frame "${label}" without an active upstream WebSocket turn`,
  );
  data.upstreamToClient = data.upstreamToClient
    .then(async () => {
      if (data.closed) return;
      await data.recorder.record("websocket", "client_to_upstream", rawMessage, encoding, {
        harness: data.harness,
        project: data.project,
        ...(origin === undefined ? {} : { origin }),
      });
    })
    .catch(() => closePair(data, 1011, "capture failed"));
  return data.upstreamToClient;
}

class RequestTooLarge extends Error {
  constructor() {
    super("request body too large");
  }
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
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
