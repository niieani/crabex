import {
  effectiveToolPolicy,
  parseToolConfiguration,
  type ToolPolicy,
  type ToolPolicyConfig,
} from "./tool-policy.ts";

export type ModelOverrides = Readonly<Record<string, unknown>>;
type Environment = Readonly<Record<string, string | undefined>>;

const PROTECTED_MODEL_OVERRIDE_FIELDS = new Set([
  "description",
  "display_name",
  "priority",
  "slug",
  "upgrade",
]);

export interface AdvertisedModelConfig {
  description: string;
  display_name: string;
  overrides?: ModelOverrides;
  priority: number;
  slug: string;
  template_slug: string;
  /** Exact, single-occurrence edits to the template model's instructions. */
  template_replacements?: { find: string; replace: string }[];
}

export interface RoutePricingConfig {
  /** USD per 1M uncached input tokens. */
  input?: number;
  /** USD per 1M output tokens. */
  output?: number;
  /** USD per 1M cached input tokens. */
  cache_read?: number;
  /** USD per 1M cache-write tokens. */
  cache_write?: number;
}

export interface RouteTargetConfig {
  /** "upstream" (default) routes to route.upstream; "native" passes through to the default upstream with client OAuth headers. */
  kind?: "upstream" | "native";
  /** Model name sent to the upstream; defaults to the advertised slug. */
  upstream_model?: string;
  /** Attempts for this target before moving to the next one; default 1. */
  attempts?: number;
  /** Whether this target is active; default true. */
  enabled?: boolean;
  /** For "native" targets: only attempt when the slug is advertised in the observed upstream /models list. */
  when_advertised?: boolean;
  /** For "native" targets: strip Codex's service_tier (e.g. "priority"/"fast") before forwarding to native upstream. */
  strip_service_tier?: boolean;
  /** Optional human-readable label (e.g. "Enterprise", "Flex", "Standard"). */
  label?: string;
  /** Optional USD per 1M token pricing metadata for usage cost estimates. */
  pricing?: RoutePricingConfig;
}

export interface RouteBreakerConfig {
  /** Consecutive exhausted-target episodes before the breaker opens; default 3. */
  failures?: number;
  /** How long an open breaker skips the target, in ms; default 60000. */
  cooldown_ms?: number;
}

export interface RouteRetryConfig {
  /** Statuses worth retrying on the same target; default [429, 500, 502, 503, 504]. */
  on_status?: number[];
  /** Backoff between attempts in ms; the last value repeats; default [250, 1000]. */
  backoff_ms?: number[];
  breaker?: RouteBreakerConfig;
}

export interface AnthropicOptions {
  /** Includes thinking and visible output. */
  max_tokens?: number;
  thinking?: "adaptive" | "budget" | "disabled";
  thinking_required?: boolean;
  drop_mismatched_thinking?: boolean;
  budget_tokens?: number;
  auth?: "bearer" | "api-key";
  cache_prompt?: boolean;
  beta?: string[];
}

export interface GeminiOptions {
  /** Includes thinking and visible output; default 65536. */
  max_tokens?: number;
  thinking?: "level" | "budget" | "disabled";
  thinking_required?: boolean;
  include_thoughts?: boolean;
  budget_tokens?: number;
  auth?: "bearer" | "api-key";
}

export interface ModelRouteConfig {
  api?: "responses" | "anthropic-messages" | "gemini";
  /** Agent-message wire contract. Anthropic, Gemini, and adapted Responses routes default to plaintext. */
  handoff_class?: "native-encrypted" | "plaintext";
  /** Optional guidance shown beside this slug in routed_agents. */
  agent_guidance?: string;
  anthropic?: AnthropicOptions;
  gemini?: GeminiOptions;
  /** OpenAI Responses route used when this Anthropic or Gemini route brokers hosted web search. */
  search_broker?: { route: string };
  authorization_env: string;
  enabled?: boolean;
  model: AdvertisedModelConfig;
  upstream: string;
  upstream_model?: string;
  /** Optional USD per 1M token pricing metadata for single-target routes. */
  pricing?: RoutePricingConfig;
  /** Ordered failover targets; mutually exclusive with upstream_model. */
  targets?: RouteTargetConfig[];
  retry?: RouteRetryConfig;
  /** Upstream transport; default "ws" (Responses-over-WebSocket). */
  transport?: "http" | "ws";
  /** Keep upstream response IDs so the HTTP bridge can continue stored responses. */
  bridge_response_state?: "replay" | "stored";
  /** Per-type route behavior. Omitted entries use the provider defaults. */
  tool_policy?: ToolPolicyConfig;
  /** @deprecated Use tool_policy. Listed types use provider defaults; others are omitted. */
  allowed_tool_types?: string[];
  /**
   * Forward ChatGPT `access_programs` to this upstream. Default false — custom
   * API-key gateways reject the field unless the org has it enabled.
   */
  forward_access_programs?: boolean;
}

export interface ModelAdjustment {
  slug: string;
  overrides: Record<string, unknown>;
}

export interface SourceTargetOverride {
  id: string;
  enabled?: boolean;
}

export interface SourceRouteOverride {
  enabled?: boolean;
  priority?: number;
  targets?: SourceTargetOverride[];
}

export interface ModelRouteSetData {
  routes: ModelRouteConfig[];
  adjustments: ModelAdjustment[];
  /** Slugs served from the baked-in fixture instead of the fetched upstream list. */
  fixture_pins: string[];
  /** Per-slug local overrides applied to routes supplied by external route_sources. */
  source_overrides?: Record<string, SourceRouteOverride>;
}

export interface AdvertisedModel {
  description: string;
  displayName: string;
  overrides: ModelOverrides;
  priority: number;
  slug: string;
  templateSlug: string;
  templateReplacements: readonly { find: string; replace: string }[];
}

export interface RouteTarget {
  kind: "upstream" | "native";
  upstreamModel?: string;
  attempts: number;
  enabled: boolean;
  whenAdvertised: boolean;
  stripServiceTier: boolean;
  label?: string;
  pricing?: RoutePricingConfig;
}

export function routeTargetId(
  target: { kind?: "upstream" | "native"; upstream_model?: string; upstreamModel?: string },
  routeSlug: string,
): string {
  if (target.kind === "native") return "native";
  return target.upstream_model ?? target.upstreamModel ?? routeSlug;
}

export interface RouteRetryPolicy {
  onStatus: number[];
  backoffMs: number[];
  breaker: { failures: number; cooldownMs: number };
}

export const DEFAULT_RETRY_ON_STATUS = [429, 500, 502, 503, 504];
export const DEFAULT_RETRY_BACKOFF_MS = [250, 1000];
export const DEFAULT_BREAKER = { failures: 3, cooldownMs: 60_000 };

export interface ModelRoute {
  api?: "responses" | "anthropic-messages" | "gemini";
  handoffClass: "native-encrypted" | "plaintext";
  agentGuidance?: string;
  anthropic?: AnthropicOptions;
  gemini?: GeminiOptions;
  searchBrokerRoute?: string;
  authorizationEnv: string;
  enabled: boolean;
  model: AdvertisedModel;
  upstream: URL;
  upstreamModel?: string;
  targets: RouteTarget[];
  retry: RouteRetryPolicy;
  transport: "http" | "ws";
  bridgeResponseState: "replay" | "stored";
  toolPolicy: ToolPolicy;
  allowedToolTypes?: readonly string[];
  forwardAccessPrograms: boolean;
}

export class RouteUnavailable extends Error {}

export function parseModelRouteSet(value: unknown): ModelRouteSetData {
  const set = routeSetValue(value);
  const sourceOverrides = sourceOverridesConfig(set.sourceOverrides);
  return {
    routes: set.routes.map((route, index) => routeConfig(route, `route[${index}]`)),
    adjustments: set.adjustments.map((adjustment, index) =>
      adjustmentConfig(adjustment, `adjustment[${index}]`),
    ),
    fixture_pins: set.fixturePins.map((pin, index) =>
      nonEmptyString(pin, `fixture_pins[${index}]`),
    ),
    ...(sourceOverrides === undefined ? {} : { source_overrides: sourceOverrides }),
  };
}

function isTranslatedHttpApi(api: string | undefined): boolean {
  return api === "anthropic-messages" || api === "gemini";
}

export function modelRouteFromConfig(config: ModelRouteConfig): ModelRoute {
  const transport = config.transport ?? (isTranslatedHttpApi(config.api) ? "http" : "ws");
  const toolPolicy = effectiveToolPolicy(config);
  requireResponsesTranslationBridge(
    toolPolicy.custom,
    transport,
    "model route.tool_policy.custom",
    config.api ?? "responses",
  );
  requireResponsesTranslationBridge(
    toolPolicy.tool_search,
    transport,
    "model route.tool_policy.tool_search",
    config.api ?? "responses",
  );
  return {
    authorizationEnv: config.authorization_env,
    handoffClass:
      config.handoff_class ??
      (isTranslatedHttpApi(config.api) ||
      config.bridge_response_state === "stored" ||
      toolPolicy.custom === "translate"
        ? "plaintext"
        : "native-encrypted"),
    ...(config.agent_guidance === undefined ? {} : { agentGuidance: config.agent_guidance }),
    ...(config.api === undefined ? {} : { api: config.api }),
    ...(config.anthropic === undefined ? {} : { anthropic: config.anthropic }),
    ...(config.gemini === undefined ? {} : { gemini: config.gemini }),
    ...(config.search_broker === undefined
      ? {}
      : { searchBrokerRoute: config.search_broker.route }),
    enabled: config.enabled ?? true,
    model: {
      description: config.model.description,
      displayName: config.model.display_name,
      overrides: config.model.overrides ?? {},
      priority: config.model.priority,
      slug: config.model.slug,
      templateSlug: config.model.template_slug,
      templateReplacements: config.model.template_replacements ?? [],
    },
    upstream: new URL(config.upstream),
    ...(config.upstream_model === undefined ? {} : { upstreamModel: config.upstream_model }),
    targets: (
      config.targets ?? [
        {
          upstream_model: config.upstream_model,
          ...(config.pricing === undefined ? {} : { pricing: config.pricing }),
        },
      ]
    ).map((target) => ({
      kind: target.kind ?? "upstream",
      ...(target.upstream_model === undefined ? {} : { upstreamModel: target.upstream_model }),
      attempts: target.attempts ?? 1,
      enabled: target.enabled ?? true,
      whenAdvertised: target.when_advertised === true,
      stripServiceTier: target.strip_service_tier === true,
      ...(target.label === undefined ? {} : { label: target.label }),
      ...(target.pricing === undefined ? {} : { pricing: target.pricing }),
    })),
    retry: {
      onStatus: config.retry?.on_status ?? [...DEFAULT_RETRY_ON_STATUS],
      backoffMs: config.retry?.backoff_ms ?? [...DEFAULT_RETRY_BACKOFF_MS],
      breaker: {
        failures: config.retry?.breaker?.failures ?? DEFAULT_BREAKER.failures,
        cooldownMs: config.retry?.breaker?.cooldown_ms ?? DEFAULT_BREAKER.cooldownMs,
      },
    },
    transport,
    bridgeResponseState: config.bridge_response_state ?? "replay",
    toolPolicy,
    ...(config.allowed_tool_types === undefined
      ? {}
      : { allowedToolTypes: config.allowed_tool_types }),
    forwardAccessPrograms: config.forward_access_programs === true,
  };
}

export function authorizationFor(route: ModelRoute, env: Environment): string {
  const token = env[route.authorizationEnv];
  if (token === undefined || token.length === 0) {
    throw new RouteUnavailable(
      `model route ${route.model.slug} requires unset authorization env: ${route.authorizationEnv}`,
    );
  }
  return `Bearer ${token}`;
}

export function modelRouteFor(
  routes: readonly ModelRoute[],
  model: string,
): ModelRoute | undefined {
  return routes.find((route) => route.enabled && route.model.slug === model);
}

export function responseTargetUrl(route: ModelRoute, search: string, upstreamModel?: string): URL {
  const target = new URL(route.upstream);
  const basePath = target.pathname.replace(/\/$/, "");
  if (route.api === "gemini") {
    const model =
      upstreamModel ?? route.targets[0]?.upstreamModel ?? route.upstreamModel ?? route.model.slug;
    const hasVersion = /\/v1(?:beta)?$/.test(basePath);
    target.pathname = `${basePath}${hasVersion ? "" : "/v1beta"}/models/${encodeURIComponent(model)}:streamGenerateContent`;
    const params = new URLSearchParams(search);
    params.set("alt", "sse");
    target.search = `?${params.toString()}`;
    return target;
  }
  target.pathname =
    route.api === "anthropic-messages"
      ? basePath.endsWith("/v1/messages")
        ? basePath
        : basePath.endsWith("/v1")
          ? `${basePath}/messages`
          : `${basePath}/v1/messages`
      : `${basePath}/responses`;
  target.search = search;
  return target;
}

export function routedHeaders(
  headers: Record<string, string>,
  authorization: string,
): Record<string, string> {
  const routed = { ...headers };
  delete routed.authorization;
  delete routed["chatgpt-account-id"];
  delete routed["content-encoding"];
  delete routed["content-length"];
  delete routed.cookie;
  routed.authorization = authorization;
  return routed;
}

export function inspectResponseModel(
  value: string | ArrayBuffer | Uint8Array,
): { payload: Record<string, unknown>; model: string } | undefined {
  const text = typeof value === "string" ? value : new TextDecoder().decode(value);
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      isRecord(parsed) &&
      typeof parsed.model === "string" &&
      (parsed.type === undefined || parsed.type === "response.create")
    ) {
      return { payload: parsed, model: parsed.model };
    }
  } catch {
    // not a JSON payload; leave unrouted
  }
  return undefined;
}

function routeSetValue(value: unknown): {
  routes: unknown[];
  adjustments: unknown[];
  fixturePins: unknown[];
  sourceOverrides: unknown;
} {
  if (Array.isArray(value))
    return { routes: value, adjustments: [], fixturePins: [], sourceOverrides: undefined };
  const set = objectValue(value);
  if (set?.version === 1 && Array.isArray(set.routes)) {
    if (set.adjustments !== undefined && !Array.isArray(set.adjustments)) {
      throw new Error("model route set adjustments must be an array");
    }
    if (set.fixture_pins !== undefined && !Array.isArray(set.fixture_pins)) {
      throw new Error("model route set fixture_pins must be an array");
    }
    return {
      routes: set.routes,
      adjustments: set.adjustments ?? [],
      fixturePins: set.fixture_pins ?? [],
      sourceOverrides: set.source_overrides,
    };
  }
  throw new Error("unsupported model route set");
}

function sourceOverridesConfig(value: unknown): Record<string, SourceRouteOverride> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new Error("model route set source_overrides must be an object");
  }
  const result: Record<string, SourceRouteOverride> = {};
  for (const [slug, entry] of Object.entries(value)) {
    if (slug.trim().length === 0) {
      throw new Error("source_overrides keys must be non-empty strings");
    }
    if (!isRecord(entry)) {
      throw new Error(`source_overrides["${slug}"] must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "enabled" && key !== "priority" && key !== "targets") {
        throw new Error(`source_overrides["${slug}"].${key} is unknown`);
      }
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw new Error(`source_overrides["${slug}"].enabled must be a boolean`);
    }
    if (
      entry.priority !== undefined &&
      (typeof entry.priority !== "number" || !Number.isFinite(entry.priority))
    ) {
      throw new Error(`source_overrides["${slug}"].priority must be a finite number`);
    }
    let targets: SourceTargetOverride[] | undefined;
    if (entry.targets !== undefined) {
      if (!Array.isArray(entry.targets)) {
        throw new Error(`source_overrides["${slug}"].targets must be an array`);
      }
      targets = entry.targets.map((item, index) => {
        if (!isRecord(item)) {
          throw new Error(`source_overrides["${slug}"].targets[${index}] must be an object`);
        }
        const id = nonEmptyString(item.id, `source_overrides["${slug}"].targets[${index}].id`);
        if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
          throw new Error(
            `source_overrides["${slug}"].targets[${index}].enabled must be a boolean`,
          );
        }
        return {
          id,
          ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
        };
      });
    }
    if (entry.enabled !== undefined || entry.priority !== undefined || targets !== undefined) {
      result[slug] = {
        ...(entry.enabled === undefined ? {} : { enabled: entry.enabled }),
        ...(entry.priority === undefined ? {} : { priority: entry.priority }),
        ...(targets === undefined ? {} : { targets }),
      };
    }
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function adjustmentConfig(value: unknown, source: string): ModelAdjustment {
  if (!isRecord(value)) {
    throw new Error(`${source} must be an object`);
  }
  const overrides = value.overrides === undefined ? {} : value.overrides;
  if (!isRecord(overrides)) {
    throw new Error(`${source}.overrides must be an object`);
  }
  if (Object.hasOwn(overrides, "slug")) {
    throw new Error(`${source}.overrides.slug is not allowed`);
  }
  return { slug: nonEmptyString(value.slug, `${source}.slug`), overrides };
}

function routeConfig(value: unknown, source: string): ModelRouteConfig {
  if (!isRecord(value)) {
    throw new Error(`${source} must be an object`);
  }
  const api = value.api;
  if (
    api !== undefined &&
    api !== "responses" &&
    api !== "anthropic-messages" &&
    api !== "gemini"
  ) {
    throw new Error(`${source}.api must be responses, anthropic-messages, or gemini`);
  }
  if (
    value.handoff_class !== undefined &&
    value.handoff_class !== "native-encrypted" &&
    value.handoff_class !== "plaintext"
  )
    throw new Error(`${source}.handoff_class must be native-encrypted or plaintext`);
  if (
    value.agent_guidance !== undefined &&
    (typeof value.agent_guidance !== "string" || value.agent_guidance.length > 240)
  )
    throw new Error(`${source}.agent_guidance must be a string of at most 240 characters`);
  const anthropic =
    value.anthropic === undefined ? undefined : anthropicOptions(value.anthropic, source);
  const gemini = value.gemini === undefined ? undefined : geminiOptions(value.gemini, source);
  const searchBroker = value.search_broker;
  if (searchBroker !== undefined) {
    if (!isTranslatedHttpApi(api) || !isRecord(searchBroker))
      throw new Error(`${source}.search_broker requires an Anthropic or Gemini route and object`);
    nonEmptyString(searchBroker.route, `${source}.search_broker.route`);
  }
  if (anthropic !== undefined && api !== "anthropic-messages")
    throw new Error(`${source}.anthropic requires anthropic-messages api`);
  if (gemini !== undefined && api !== "gemini")
    throw new Error(`${source}.gemini requires gemini api`);
  if (
    api === "anthropic-messages" &&
    (value.transport === "ws" || value.bridge_response_state === "stored")
  ) {
    throw new Error(`${source}: Anthropic requires HTTP transport and replay response state`);
  }
  if (api === "gemini" && (value.transport === "ws" || value.bridge_response_state === "stored")) {
    throw new Error(`${source}: Gemini requires HTTP transport and replay response state`);
  }
  const enabled = value.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new Error(`${source}.enabled must be a boolean`);
  }
  if (value.upstream_model !== undefined && value.targets !== undefined) {
    throw new Error(`${source} cannot set both upstream_model and targets`);
  }
  const transport = value.transport;
  if (transport !== undefined && transport !== "http" && transport !== "ws") {
    throw new Error(`${source}.transport must be "http" or "ws"`);
  }
  if (value.handoff_class === "native-encrypted" && api === "anthropic-messages")
    throw new Error(`${source}.handoff_class native-encrypted is unavailable for Anthropic`);
  if (value.handoff_class === "native-encrypted" && api === "gemini")
    throw new Error(`${source}.handoff_class native-encrypted is unavailable for Gemini`);
  if (
    value.handoff_class === "plaintext" &&
    (transport ?? (isTranslatedHttpApi(api) ? "http" : "ws")) === "ws"
  )
    throw new Error(`${source}.handoff_class plaintext requires HTTP upstream transport`);
  const bridgeResponseState = value.bridge_response_state;
  if (
    bridgeResponseState !== undefined &&
    bridgeResponseState !== "replay" &&
    bridgeResponseState !== "stored"
  ) {
    throw new Error(`${source}.bridge_response_state must be "replay" or "stored"`);
  }
  if (bridgeResponseState === "stored" && transport !== "http") {
    throw new Error(`${source}.bridge_response_state "stored" requires http transport`);
  }
  if (
    bridgeResponseState === "stored" &&
    Array.isArray(value.targets) &&
    value.targets.length !== 1
  ) {
    throw new Error(`${source}.bridge_response_state "stored" requires one target`);
  }
  const toolConfiguration = parseToolConfiguration(
    value.tool_policy,
    value.allowed_tool_types,
    api ?? "responses",
    source,
  );
  requireResponsesTranslationBridge(
    toolConfiguration.tool_policy?.custom,
    transport ?? (isTranslatedHttpApi(api) ? "http" : "ws"),
    `${source}.tool_policy.custom`,
    api ?? "responses",
  );
  requireResponsesTranslationBridge(
    toolConfiguration.tool_policy?.tool_search,
    transport ?? (isTranslatedHttpApi(api) ? "http" : "ws"),
    `${source}.tool_policy.tool_search`,
    api ?? "responses",
  );
  const forwardAccessPrograms = value.forward_access_programs;
  if (forwardAccessPrograms !== undefined && typeof forwardAccessPrograms !== "boolean") {
    throw new Error(`${source}.forward_access_programs must be a boolean`);
  }
  return {
    ...(api === undefined ? {} : { api }),
    ...(value.handoff_class === undefined ? {} : { handoff_class: value.handoff_class }),
    ...(value.agent_guidance === undefined ? {} : { agent_guidance: value.agent_guidance }),
    ...(anthropic === undefined ? {} : { anthropic }),
    ...(gemini === undefined ? {} : { gemini }),
    ...(searchBroker === undefined
      ? {}
      : { search_broker: { route: searchBroker.route as string } }),
    authorization_env: nonEmptyString(value.authorization_env, `${source}.authorization_env`),
    ...(enabled === undefined ? {} : { enabled }),
    model: advertisedModelConfig(value.model, `${source}.model`),
    upstream: upstreamString(value.upstream, `${source}.upstream`),
    upstream_model:
      value.upstream_model === undefined
        ? undefined
        : nonEmptyString(value.upstream_model, `${source}.upstream_model`),
    ...(value.pricing === undefined
      ? {}
      : { pricing: pricingConfig(value.pricing, `${source}.pricing`) }),
    ...(value.targets === undefined
      ? {}
      : { targets: targetsConfig(value.targets, `${source}.targets`, api ?? "responses") }),
    ...(value.retry === undefined ? {} : { retry: retryConfig(value.retry, `${source}.retry`) }),
    ...(transport === undefined ? {} : { transport }),
    ...(bridgeResponseState === undefined ? {} : { bridge_response_state: bridgeResponseState }),
    ...toolConfiguration,
    ...(forwardAccessPrograms === undefined
      ? {}
      : { forward_access_programs: forwardAccessPrograms }),
  };
}

function requireResponsesTranslationBridge(
  action: string | undefined,
  transport: "http" | "ws",
  source: string,
  api: "responses" | "anthropic-messages" | "gemini" = "responses",
): void {
  if (api === "responses" && action === "translate" && transport !== "http") {
    throw new Error(`${source} action "translate" requires http transport`);
  }
}

function targetsConfig(
  value: unknown,
  source: string,
  api: "responses" | "anthropic-messages" | "gemini" = "responses",
): RouteTargetConfig[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${source} must be a non-empty array`);
  }
  return value.map((target, index) => {
    const targetSource = `${source}[${index}]`;
    if (!isRecord(target)) {
      throw new Error(`${targetSource} must be an object`);
    }
    const kind = target.kind;
    if (kind !== undefined && kind !== "upstream" && kind !== "native") {
      throw new Error(`${targetSource}.kind must be "upstream" or "native"`);
    }
    if (kind === "native" && api !== "responses") {
      throw new Error(`${targetSource}.kind "native" is only supported on OpenAI Responses routes`);
    }
    const attempts = target.attempts;
    if (
      attempts !== undefined &&
      (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1)
    ) {
      throw new Error(`${targetSource}.attempts must be a positive integer`);
    }
    if (target.enabled !== undefined && typeof target.enabled !== "boolean") {
      throw new Error(`${targetSource}.enabled must be a boolean`);
    }
    if (target.when_advertised !== undefined && typeof target.when_advertised !== "boolean") {
      throw new Error(`${targetSource}.when_advertised must be a boolean`);
    }
    if (target.when_advertised === true && kind !== "native") {
      throw new Error(`${targetSource}.when_advertised requires kind: "native"`);
    }
    if (target.strip_service_tier !== undefined && typeof target.strip_service_tier !== "boolean") {
      throw new Error(`${targetSource}.strip_service_tier must be a boolean`);
    }
    if (target.strip_service_tier === true && kind !== "native") {
      throw new Error(`${targetSource}.strip_service_tier requires kind: "native"`);
    }
    if (
      target.label !== undefined &&
      (typeof target.label !== "string" || target.label.trim().length === 0)
    ) {
      throw new Error(`${targetSource}.label must be a non-empty string`);
    }
    const pricing =
      target.pricing === undefined
        ? undefined
        : pricingConfig(target.pricing, `${targetSource}.pricing`);
    return {
      ...(kind === undefined ? {} : { kind }),
      ...(target.upstream_model === undefined
        ? {}
        : {
            upstream_model: nonEmptyString(target.upstream_model, `${targetSource}.upstream_model`),
          }),
      ...(attempts === undefined ? {} : { attempts }),
      ...(target.enabled === undefined ? {} : { enabled: target.enabled }),
      ...(target.when_advertised === undefined ? {} : { when_advertised: target.when_advertised }),
      ...(target.strip_service_tier === undefined
        ? {}
        : { strip_service_tier: target.strip_service_tier }),
      ...(target.label === undefined ? {} : { label: target.label }),
      ...(pricing === undefined ? {} : { pricing }),
    };
  });
}

function pricingConfig(value: unknown, source: string): RoutePricingConfig {
  if (!isRecord(value)) {
    throw new Error(`${source} must be an object`);
  }
  const result: RoutePricingConfig = {};
  for (const key of ["input", "output", "cache_read", "cache_write"] as const) {
    const raw = value[key];
    if (raw !== undefined) {
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
        throw new Error(`${source}.${key} must be a non-negative finite number`);
      }
      result[key] = raw;
    }
  }
  return result;
}

function retryConfig(value: unknown, source: string): RouteRetryConfig {
  if (!isRecord(value)) {
    throw new Error(`${source} must be an object`);
  }
  const onStatus = value.on_status;
  if (
    onStatus !== undefined &&
    (!Array.isArray(onStatus) ||
      onStatus.some(
        (status) =>
          typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599,
      ))
  ) {
    throw new Error(`${source}.on_status must be an array of HTTP status codes`);
  }
  const backoffMs = value.backoff_ms;
  if (
    backoffMs !== undefined &&
    (!Array.isArray(backoffMs) ||
      backoffMs.length === 0 ||
      backoffMs.some((ms) => typeof ms !== "number" || ms < 0))
  ) {
    throw new Error(`${source}.backoff_ms must be a non-empty array of non-negative numbers`);
  }
  const breaker = value.breaker;
  if (breaker !== undefined && !isRecord(breaker)) {
    throw new Error(`${source}.breaker must be an object`);
  }
  const failures = breaker?.failures;
  if (
    failures !== undefined &&
    (typeof failures !== "number" || !Number.isInteger(failures) || failures < 1)
  ) {
    throw new Error(`${source}.breaker.failures must be a positive integer`);
  }
  const cooldownMs = breaker?.cooldown_ms;
  if (cooldownMs !== undefined && (typeof cooldownMs !== "number" || cooldownMs < 0)) {
    throw new Error(`${source}.breaker.cooldown_ms must be a non-negative number`);
  }
  return {
    ...(onStatus === undefined ? {} : { on_status: onStatus }),
    ...(backoffMs === undefined ? {} : { backoff_ms: backoffMs }),
    ...(breaker === undefined
      ? {}
      : {
          breaker: {
            ...(failures === undefined ? {} : { failures }),
            ...(cooldownMs === undefined ? {} : { cooldown_ms: cooldownMs }),
          },
        }),
  };
}

function advertisedModelConfig(value: unknown, source: string): AdvertisedModelConfig {
  if (!isRecord(value)) {
    throw new Error(`${source} must be an object`);
  }
  if (typeof value.priority !== "number" || !Number.isFinite(value.priority)) {
    throw new Error(`${source}.priority must be a finite number`);
  }
  const templateReplacements = value.template_replacements;
  if (
    templateReplacements !== undefined &&
    (!Array.isArray(templateReplacements) ||
      templateReplacements.some(
        (replacement) =>
          !isRecord(replacement) ||
          typeof replacement.find !== "string" ||
          replacement.find.length === 0 ||
          typeof replacement.replace !== "string",
      ))
  ) {
    throw new Error(`${source}.template_replacements must contain find/replace strings`);
  }
  return {
    description: nonEmptyString(value.description, `${source}.description`),
    display_name: nonEmptyString(value.display_name, `${source}.display_name`),
    overrides: modelOverrides(value.overrides, `${source}.overrides`),
    priority: value.priority,
    slug: nonEmptyString(value.slug, `${source}.slug`),
    template_slug: nonEmptyString(value.template_slug, `${source}.template_slug`),
    ...(templateReplacements === undefined ? {} : { template_replacements: templateReplacements }),
  };
}

function modelOverrides(value: unknown, source: string): ModelOverrides | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error(`${source} must be an object`);
  }
  for (const field of Object.keys(value)) {
    if (PROTECTED_MODEL_OVERRIDE_FIELDS.has(field)) {
      throw new Error(`${source}.${field} is not allowed`);
    }
  }
  return value;
}

function upstreamString(value: unknown, source: string): string {
  const upstream = nonEmptyString(value, source);
  let parsed: URL;
  try {
    parsed = new URL(upstream);
  } catch {
    throw new Error(`${source} must be an absolute URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${source} must use http or https`);
  }
  return upstream;
}

function nonEmptyString(value: unknown, source: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${source} must be a non-empty string`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function anthropicOptions(value: unknown, source: string): AnthropicOptions {
  if (!isRecord(value)) throw new Error(`${source}.anthropic must be an object`);
  const allowed = new Set([
    "max_tokens",
    "thinking",
    "thinking_required",
    "drop_mismatched_thinking",
    "budget_tokens",
    "auth",
    "cache_prompt",
    "beta",
  ]);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new Error(`${source}.anthropic.${key} is unknown`);
  for (const key of ["max_tokens", "budget_tokens"]) {
    const n = value[key];
    if (
      n !== undefined &&
      (typeof n !== "number" ||
        !Number.isSafeInteger(n) ||
        n < (key === "budget_tokens" ? 1024 : 1))
    )
      throw new Error(`${source}.anthropic.${key} is invalid`);
  }
  if (
    value.thinking !== undefined &&
    (typeof value.thinking !== "string" ||
      !["adaptive", "budget", "disabled"].includes(value.thinking))
  )
    throw new Error(`${source}.anthropic.thinking is invalid`);
  for (const field of ["thinking_required", "drop_mismatched_thinking"])
    if (value[field] !== undefined && typeof value[field] !== "boolean")
      throw new Error(`${source}.anthropic.${field} must be boolean`);
  if (value.thinking_required && value.thinking !== undefined && value.thinking !== "adaptive")
    throw new Error(`${source}.anthropic.thinking_required requires adaptive thinking`);
  if (value.auth !== undefined && value.auth !== "bearer" && value.auth !== "api-key")
    throw new Error(`${source}.anthropic.auth is invalid`);
  if (value.cache_prompt !== undefined && typeof value.cache_prompt !== "boolean")
    throw new Error(`${source}.anthropic.cache_prompt must be boolean`);
  if (
    value.beta !== undefined &&
    (!Array.isArray(value.beta) ||
      value.beta.some((v) => typeof v !== "string" || !/^[a-zA-Z0-9-]+$/.test(v)))
  )
    throw new Error(`${source}.anthropic.beta is invalid`);
  if (
    typeof value.budget_tokens === "number" &&
    value.budget_tokens >= Number(value.max_tokens ?? 32768)
  )
    throw new Error(`${source}.anthropic.budget_tokens must be less than max_tokens`);
  return value as AnthropicOptions;
}

function geminiOptions(value: unknown, source: string): GeminiOptions {
  if (!isRecord(value)) throw new Error(`${source}.gemini must be an object`);
  const allowed = new Set([
    "max_tokens",
    "thinking",
    "thinking_required",
    "include_thoughts",
    "budget_tokens",
    "auth",
  ]);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new Error(`${source}.gemini.${key} is unknown`);
  for (const key of ["max_tokens", "budget_tokens"]) {
    const n = value[key];
    if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1))
      throw new Error(`${source}.gemini.${key} is invalid`);
  }
  if (
    value.thinking !== undefined &&
    (typeof value.thinking !== "string" ||
      !["level", "budget", "disabled"].includes(value.thinking))
  )
    throw new Error(`${source}.gemini.thinking is invalid`);
  for (const field of ["thinking_required", "include_thoughts"])
    if (value[field] !== undefined && typeof value[field] !== "boolean")
      throw new Error(`${source}.gemini.${field} must be boolean`);
  if (value.thinking_required && value.thinking === "disabled")
    throw new Error(`${source}.gemini.thinking_required cannot be used with disabled thinking`);
  if (value.auth !== undefined && value.auth !== "bearer" && value.auth !== "api-key")
    throw new Error(`${source}.gemini.auth is invalid`);
  if (
    typeof value.budget_tokens === "number" &&
    value.budget_tokens >= Number(value.max_tokens ?? 65536)
  )
    throw new Error(`${source}.gemini.budget_tokens must be less than max_tokens`);
  return value as GeminiOptions;
}
