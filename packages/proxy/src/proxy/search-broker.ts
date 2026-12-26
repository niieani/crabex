import { DEFAULT_SEARCH_BROKER, type SearchBrokerConfig } from "../config/proxy-config-store.ts";
import {
  fetchWithFailover,
  isNativeFailoverStatus,
  NATIVE_QUOTA_BREAKER_KEY,
  observedUpstreamModelSlugs,
  parseUsageLimitReset,
  type FailoverResult,
  type TargetBreakers,
} from "../routing/failover.ts";
import {
  authorizationFor,
  responseTargetUrl,
  routedHeaders,
  type ModelRoute,
} from "../routing/model-routes.ts";
import { sendWithNativeLogin, withNativeLogin, type NativeLoginSource } from "./native-login.ts";
import { parseSseEvents } from "./responses-bridge.ts";
import { fetchNative } from "./upstream-connection.ts";

/** Each source gets its own budget, so a stalled one cannot use up the next one's. */
const BROKER_TIMEOUT_MS = 45_000;
const MAX_BROKER_BYTES = 4 * 1024 * 1024;

const BROKER_INSTRUCTIONS =
  "Use web search. Return a concise factual answer with source URLs. Do not invent sources.";
const NATIVE_RESPONSES_PATH = "/backend-api/codex/responses";
/** The login itself plus the client identity Codex sends with it; nothing else is forwarded. */
const NATIVE_LOGIN_HEADERS = [
  "authorization",
  "chatgpt-account-id",
  "x-openai-fedramp",
  "originator",
  "user-agent",
  "version",
];

export interface BrokerResult {
  text: string;
  sources: { url: string; title: string }[];
  usage: { inputTokens: number; outputTokens: number };
  /** Label of the broker source that answered. */
  servedBy?: string;
  /** Sources that were unavailable or failed, in order. Safe to show. */
  failedSources?: FailedSource[];
  error?: BrokerFailure;
}

export interface FailedSource {
  source: string;
  reason: string;
}

export interface BrokerFailure {
  code:
    | "http_error"
    | "timeout"
    | "broker_error"
    | "response_failed"
    | "response_incomplete"
    | "response_too_large"
    | "incomplete_stream"
    | "call_limit"
    | "quota_exhausted";
  status?: number;
}

class BrokerCallError extends Error {
  readonly failure: BrokerFailure;
  /** False when another source would get the same answer, such as a refused request body. */
  readonly tryNext: boolean;

  constructor(failure: BrokerFailure, tryNext = true) {
    super(failure.code);
    this.failure = failure;
    this.tryNext = tryNext;
  }
}

function failureReason(failure: BrokerFailure): string {
  return failure.status === undefined ? failure.code : `HTTP ${failure.status} (${failure.code})`;
}

export function failedSourcesSummary(failed: readonly FailedSource[]): string {
  return failed.map(({ source, reason }) => `${source}: ${reason}`).join("; ");
}

/** Names every source that was tried; never includes upstream error bodies. */
export function brokerErrorSummary(result: Pick<BrokerResult, "error" | "failedSources">): string {
  if (result.failedSources?.length) return failedSourcesSummary(result.failedSources);
  return result.error === undefined ? "" : failureReason(result.error);
}

/**
 * The ChatGPT login of one incoming Codex request, bound to the native upstream. Its headers must
 * never be sent anywhere but `url`, logged, or captured.
 */
export interface NativeSearchLogin {
  url: URL;
  headers: Record<string, string>;
  /** Lets a search renew a refused login; omitted when the client owns the login. */
  source?: NativeLoginSource;
}

/** An API key also arrives as a bearer token, but without an account id. */
export function hasNativeLogin(incoming: Headers): boolean {
  return (
    /^Bearer\s+\S/i.test(incoming.get("authorization") ?? "") &&
    Boolean(incoming.get("chatgpt-account-id")?.trim())
  );
}

/** Undefined when the request carries no ChatGPT login. */
export function nativeSearchLogin(
  incoming: Headers,
  upstreamOrigin: URL,
  cloudflareCookie?: string,
  source?: NativeLoginSource,
): NativeSearchLogin | undefined {
  if (!hasNativeLogin(incoming)) return undefined;
  const headers: Record<string, string> = {};
  for (const name of NATIVE_LOGIN_HEADERS) {
    const value = incoming.get(name);
    if (value !== null) headers[name] = value;
  }
  if (cloudflareCookie !== undefined) headers.cookie = cloudflareCookie;
  return {
    url: new URL(NATIVE_RESPONSES_PATH, upstreamOrigin),
    headers,
    ...(source === undefined ? {} : { source }),
  };
}

export type SearchSource =
  | { kind: "native"; model: string; login: NativeSearchLogin }
  | { kind: "route"; route: ModelRoute };

/** The sources one request may use, in order, and the configured ones it cannot. */
export interface SearchBroker {
  sources: SearchSource[];
  unavailable: FailedSource[];
}

function nativeLabel(model: string): string {
  return `Native login (${model})`;
}

function routeLabel(slug: string): string {
  return `Route "${slug}"`;
}

export class SearchBrokerRouteError extends Error {}

export type BrokerRouteEligibility =
  | { eligible: true }
  | {
      eligible: false;
      code: "disabled" | "api" | "web_search" | "authorization";
      reason: string;
    };

/** Shared by broker execution and the route editor's read-only eligibility metadata. */
export function brokerRouteEligibility(
  route: ModelRoute,
  environment: Readonly<Record<string, string | undefined>>,
): BrokerRouteEligibility {
  const slug = route.model.slug;
  if (!route.enabled)
    return {
      eligible: false,
      code: "disabled",
      reason: `Search broker route "${slug}" is disabled.`,
    };
  if (route.api === "anthropic-messages")
    return {
      eligible: false,
      code: "api",
      reason: `Search broker route "${slug}" must use OpenAI Responses or Gemini.`,
    };
  if (route.api === "gemini") {
    if (route.toolPolicy.web_search !== "translate")
      return {
        eligible: false,
        code: "web_search",
        reason: `Search broker route "${slug}" needs web_search: translate (effective: ${route.toolPolicy.web_search}).`,
      };
  } else if (route.toolPolicy.web_search !== "pass")
    return {
      eligible: false,
      code: "web_search",
      reason: `Search broker route "${slug}" needs web_search: pass (effective: ${route.toolPolicy.web_search}).`,
    };
  try {
    authorizationFor(route, environment);
  } catch {
    return {
      eligible: false,
      code: "authorization",
      reason: `Search broker route "${slug}" has no usable authorization.`,
    };
  }
  return { eligible: true };
}

/** The policy alone does not make ordinary Claude turns depend on the broker. */
export function needsSearchBroker(route: ModelRoute, tools: unknown): boolean {
  return (
    route.toolPolicy.web_search === "broker" &&
    Array.isArray(tools) &&
    tools.some((tool) => record(tool) && tool.type === "web_search")
  );
}

export type NativeSearchEligibility = { eligible: true } | { eligible: false; reason: string };

/** Shared by broker resolution and the settings page. */
export function nativeSearchEligibility(
  hasLogin: boolean,
  model: string,
  observedModelsBody: unknown,
): NativeSearchEligibility {
  if (!hasLogin) return { eligible: false, reason: "no ChatGPT login" };
  const observed = observedUpstreamModelSlugs(observedModelsBody);
  if (observed !== undefined && !observed.has(model))
    return { eligible: false, reason: `model "${model}" is not in the ChatGPT model list` };
  return { eligible: true };
}

/**
 * Picks the usable sources in configured order. Throws when none is usable, so a request that
 * declares web search fails visibly instead of losing the tool.
 */
export function resolveSearchBroker(options: {
  route: ModelRoute;
  routes: readonly ModelRoute[];
  config?: Readonly<SearchBrokerConfig>;
  login?: NativeSearchLogin;
  observedModelsBody?: unknown;
}): SearchBroker {
  const config = options.config ?? DEFAULT_SEARCH_BROKER;
  const broker: SearchBroker = { sources: [], unavailable: [] };
  for (const kind of config.sources) {
    if (kind === "native") {
      const model = config.native_model;
      const { login } = options;
      const eligibility = nativeSearchEligibility(
        login !== undefined,
        model,
        options.observedModelsBody,
      );
      if (login !== undefined && eligibility.eligible) broker.sources.push({ kind, model, login });
      else if (!eligibility.eligible)
        broker.unavailable.push({ source: nativeLabel(model), reason: eligibility.reason });
      continue;
    }
    const slug = options.route.searchBrokerRoute ?? config.route;
    const route = options.routes.find((candidate) => candidate.model.slug === slug);
    const eligibility: BrokerRouteEligibility | undefined =
      route && brokerRouteEligibility(route, process.env);
    if (route !== undefined && eligibility?.eligible) broker.sources.push({ kind, route });
    else
      broker.unavailable.push({
        source: routeLabel(slug),
        reason: eligibility?.eligible === false ? eligibility.reason : "route is missing",
      });
  }
  if (broker.sources.length === 0)
    throw new SearchBrokerRouteError(
      `model route "${options.route.model.slug}" has no usable web search broker source: ${failedSourcesSummary(broker.unavailable)}`,
    );
  return broker;
}

/** Tries each source in order. Client aborts throw and never reach the next source. */
export async function runSearchBroker(
  broker: SearchBroker,
  query: string,
  breakers: TargetBreakers,
  signal?: AbortSignal,
  declaration?: Record<string, unknown>,
): Promise<BrokerResult> {
  const failedSources = [...broker.unavailable];
  let failure: BrokerFailure = { code: "broker_error" };
  for (const source of broker.sources) {
    signal?.throwIfAborted();
    const label =
      source.kind === "native" ? nativeLabel(source.model) : routeLabel(source.route.model.slug);
    const timeout = AbortSignal.timeout(BROKER_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const result =
        source.kind === "native"
          ? await searchNative(source, query, breakers, combined, declaration)
          : source.route.api === "gemini"
            ? await searchGeminiRoute(source.route, query, breakers, combined)
            : await searchResponsesRoute(source.route, query, breakers, combined, declaration);
      return { ...result, servedBy: label, failedSources };
    } catch (error) {
      if (signal?.aborted) throw error;
      failure =
        error instanceof BrokerCallError
          ? error.failure
          : combined.aborted
            ? { code: "timeout" }
            : { code: "broker_error" };
      failedSources.push({ source: label, reason: failureReason(failure) });
      if (error instanceof BrokerCallError && !error.tryNext) break;
    }
  }
  return {
    text: "",
    sources: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    failedSources,
    error: failure,
  };
}

async function searchNative(
  { model, login }: Extract<SearchSource, { kind: "native" }>,
  query: string,
  breakers: TargetBreakers,
  signal: AbortSignal,
  declaration?: Record<string, unknown>,
): Promise<BrokerResult> {
  if (breakers.isOpen(NATIVE_QUOTA_BREAKER_KEY))
    throw new BrokerCallError({ code: "quota_exhausted" });
  const request = (headers: Record<string, string>) => ({
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      accept: "text/event-stream",
    },
    body: JSON.stringify({
      ...searchRequest(model, declaration),
      // Codex sends its instructions as a developer message, not as `instructions`.
      input: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: BROKER_INSTRUCTIONS }],
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `Search the web for: ${query}` }],
        },
      ],
    }),
    signal,
    redirect: "manual" as const,
  });
  const { response } =
    login.source === undefined
      ? await fetchNative(login.url, request(login.headers))
      : await sendWithNativeLogin(
          login.source,
          (current) => fetchNative(login.url, request(withNativeLogin(login.headers, current))),
          (answer) => answer.loginRefusal,
        );
  if (!response.ok) {
    const { status } = response;
    const quota = parseUsageLimitReset(status, response.headers, await response.text());
    if (quota.isQuotaLimit && quota.resetsAtMs !== undefined)
      breakers.openUntil(NATIVE_QUOTA_BREAKER_KEY, quota.resetsAtMs, quota.reason);
    // A 401 refuses this login, not the search: the next source has its own credential.
    throw new BrokerCallError(
      { code: "http_error", status },
      status === 401 || isNativeFailoverStatus(status),
    );
  }
  return brokerResult(await completedResponse(response));
}

async function searchResponsesRoute(
  route: ModelRoute,
  query: string,
  breakers: TargetBreakers,
  signal: AbortSignal,
  declaration?: Record<string, unknown>,
): Promise<BrokerResult> {
  const authorization = authorizationFor(route, process.env);
  const result = await fetchWithFailover({
    route,
    breakers,
    signal,
    requestFor: (target) => ({
      url: responseTargetUrl(route, ""),
      init: {
        method: "POST",
        headers: routedHeaders(
          { "content-type": "application/json", accept: "text/event-stream" },
          authorization,
        ),
        body: JSON.stringify({
          ...searchRequest(target.upstreamModel ?? route.model.slug, declaration),
          input: [{ role: "user", content: `Search the web for: ${query}` }],
          instructions: BROKER_INSTRUCTIONS,
        }),
        redirect: "manual",
      },
    }),
  });
  await requireServed(result);
  return brokerResult(await completedResponse(result.response));
}

function searchRequest(
  model: string,
  declaration?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    model,
    tools: [webSearchTool(declaration)],
    tool_choice: "required",
    reasoning: { effort: "low" },
    stream: true,
    store: false,
  };
}

/** Route failover already classified the failure; only a fatal one stops at this source. */
async function requireServed({ response, attempts }: FailoverResult): Promise<void> {
  if (response.ok) return;
  await response.body?.cancel();
  throw new BrokerCallError(
    { code: "http_error", status: response.status },
    response.status === 401 || attempts.at(-1)?.outcome !== "fatal",
  );
}

async function searchGeminiRoute(
  route: ModelRoute,
  query: string,
  breakers: TargetBreakers,
  signal: AbortSignal,
): Promise<BrokerResult> {
  const authorization = authorizationFor(route, process.env);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    ...(route.gemini?.auth === "api-key"
      ? { "x-goog-api-key": authorization.replace(/^Bearer /, "") }
      : { authorization }),
  };
  const thinking = route.gemini?.thinking ?? "level";
  const thinkingConfig =
    thinking === "disabled"
      ? undefined
      : thinking === "budget"
        ? { thinkingBudget: Math.min(route.gemini?.budget_tokens ?? 1024, 2048) }
        : { thinkingLevel: "low" };
  const generationConfig: Record<string, unknown> = {
    maxOutputTokens: Math.min(route.gemini?.max_tokens ?? 4096, 4096),
    ...(thinkingConfig === undefined ? {} : { thinkingConfig }),
  };
  const body = JSON.stringify({
    systemInstruction: {
      parts: [
        {
          text: "Use Google Search. Return a concise factual answer with source URLs. Do not invent sources.",
        },
      ],
    },
    contents: [{ role: "user", parts: [{ text: `Search the web for: ${query}` }] }],
    tools: [{ googleSearch: {} }],
    toolConfig: { includeServerSideToolInvocations: true },
    generationConfig,
  });
  const result = await fetchWithFailover({
    route,
    breakers,
    signal,
    requestFor: (target) => ({
      url: responseTargetUrl(route, "", target.upstreamModel),
      init: {
        method: "POST",
        headers,
        body,
        redirect: "manual",
      },
    }),
  });
  await requireServed(result);
  return completedGeminiBrokerResponse(result.response);
}

async function completedGeminiBrokerResponse(response: Response): Promise<BrokerResult> {
  const chunks: Record<string, unknown>[] = [];
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    const value: unknown = await response.json();
    if (Array.isArray(value)) {
      for (const item of value) {
        if (record(item)) chunks.push(item);
      }
    } else if (record(value)) {
      chunks.push(value);
    } else {
      throw new Error("Invalid Gemini broker response");
    }
  } else {
    if (!response.body) throw new Error("Gemini broker response has no body");
    let bytes = 0;
    for await (const data of parseSseEvents(response.body)) {
      bytes += Buffer.byteLength(data);
      if (bytes > MAX_BROKER_BYTES) throw new BrokerCallError({ code: "response_too_large" });
      const parsed: unknown = JSON.parse(data);
      if (record(parsed)) chunks.push(parsed);
    }
  }
  if (chunks.length === 0) throw new BrokerCallError({ code: "incomplete_stream" });

  const textParts: string[] = [];
  const sources = new Map<string, string>();
  let inputTokens = 0;
  let outputTokens = 0;
  let sawTerminal = false;

  for (const chunk of chunks) {
    if (chunk.error !== undefined) throw new BrokerCallError({ code: "response_failed" });
    if (record(chunk.usageMetadata)) {
      inputTokens = Number(chunk.usageMetadata.promptTokenCount ?? inputTokens);
      const candidates = Number(chunk.usageMetadata.candidatesTokenCount ?? 0);
      const thoughts = Number(chunk.usageMetadata.thoughtsTokenCount ?? 0);
      outputTokens = candidates + thoughts;
      sawTerminal = true;
    }
    const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
    const candidate = candidates[0];
    if (!record(candidate)) continue;
    if (typeof candidate.finishReason === "string" && candidate.finishReason.length > 0) {
      sawTerminal = true;
      if (candidate.finishReason !== "STOP" && candidate.finishReason !== "MAX_TOKENS") {
        throw new BrokerCallError({ code: "response_incomplete" });
      }
    }
    if (
      record(candidate.groundingMetadata) &&
      Array.isArray(candidate.groundingMetadata.groundingChunks)
    ) {
      for (const item of candidate.groundingMetadata.groundingChunks) {
        if (!record(item) || !record(item.web)) continue;
        const uri = typeof item.web.uri === "string" ? item.web.uri.trim() : "";
        if (!/^https?:\/\//.test(uri)) continue;
        const title =
          typeof item.web.title === "string" && item.web.title.trim() ? item.web.title.trim() : uri;
        sources.set(uri, title);
      }
    }
    if (record(candidate.content) && Array.isArray(candidate.content.parts)) {
      for (const part of candidate.content.parts) {
        if (!record(part) || part.thought === true) continue;
        if (typeof part.text === "string" && part.text.length > 0) {
          textParts.push(part.text);
        }
      }
    }
  }
  if (!sawTerminal && textParts.length === 0) {
    throw new BrokerCallError({ code: "incomplete_stream" });
  }
  return {
    text: textParts.join("").slice(0, 4000),
    sources: [...sources].slice(0, 8).map(([url, title]) => ({ url, title })),
    usage: { inputTokens, outputTokens },
  };
}

function webSearchTool(declaration?: Record<string, unknown>): Record<string, unknown> {
  if (!declaration) return { type: "web_search" };
  const fields = [
    "external_web_access",
    "indexed_web_access",
    "filters",
    "user_location",
    "search_context_size",
    "search_content_types",
  ];
  return {
    type: "web_search",
    ...Object.fromEntries(
      fields
        .filter((field) => declaration[field] !== undefined)
        .map((field) => [field, declaration[field]]),
    ),
  };
}

async function completedResponse(response: Response): Promise<Record<string, unknown>> {
  // The native backend streams without declaring an event-stream content type.
  if (response.headers.get("content-type")?.includes("json")) {
    const value: unknown = await response.json();
    if (!record(value)) throw new Error("Invalid broker response");
    return value;
  }
  if (!response.body) throw new Error("Broker response has no body");
  let bytes = 0;
  const items: unknown[] = [];
  for await (const data of parseSseEvents(response.body)) {
    bytes += Buffer.byteLength(data);
    if (bytes > MAX_BROKER_BYTES) throw new BrokerCallError({ code: "response_too_large" });
    const event: unknown = JSON.parse(data);
    if (!record(event)) continue;
    if (event.type === "response.output_item.done") items.push(event.item);
    if (event.type === "response.completed" && record(event.response)) {
      // The native backend completes with an empty output; its items arrive only as events.
      const { output } = event.response;
      return Array.isArray(output) && output.length > 0
        ? event.response
        : { ...event.response, output: items };
    }
    if (event.type === "response.failed") throw new BrokerCallError({ code: "response_failed" });
    if (event.type === "response.incomplete")
      throw new BrokerCallError({ code: "response_incomplete" });
  }
  throw new BrokerCallError({ code: "incomplete_stream" });
}

export function brokerResult(response: Record<string, unknown>): BrokerResult {
  const sources = new Map<string, string>();
  const paragraphs: string[] = [];
  for (const item of Array.isArray(response.output) ? response.output : []) {
    if (!record(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (!record(part) || part.type !== "output_text") continue;
      if (typeof part.text === "string") paragraphs.push(part.text);
      for (const annotation of Array.isArray(part.annotations) ? part.annotations : []) {
        if (!record(annotation) || annotation.type !== "url_citation") continue;
        if (typeof annotation.url !== "string" || !/^https?:\/\//.test(annotation.url)) continue;
        sources.set(
          annotation.url,
          typeof annotation.title === "string" ? annotation.title : annotation.url,
        );
      }
    }
  }
  const usage = record(response.usage) ? response.usage : {};
  return {
    text: paragraphs.join("\n").slice(0, 4000),
    sources: [...sources].slice(0, 8).map(([url, title]) => ({ url, title })),
    usage: {
      inputTokens: Number(usage.input_tokens ?? 0),
      outputTokens: Number(usage.output_tokens ?? 0),
    },
  };
}

export function brokerToolResult(result: BrokerResult): string {
  if (result.error) return `Web search failed: ${brokerErrorSummary(result)}`;
  const sources = result.sources.map(({ title, url }) => `- ${title}: ${url}`).join("\n");
  return `${result.text || "No answer text returned."}${sources ? `\n\nSources:\n${sources}` : "\n\nNo source URLs returned."}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
