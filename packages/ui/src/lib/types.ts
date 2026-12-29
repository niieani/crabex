export type HarnessKind = "desktop" | "tui" | "unknown" | "conflicted";

export type SnapshotSummary = Omit<ContextSnapshot, "parts"> & {
  revision: string;
  partCount: number;
  characters: number;
};

export interface HarnessIdentity {
  kind: HarnessKind;
  version?: string;
  build?: string;
}

export interface ContextPart {
  id: string;
  phase: "prewarm" | "inference" | "model";
  kind: "message" | "tool";
  role?: string;
  name: string;
  path: string;
  text: string;
  characters: number;
  estimatedTokens: number;
  originalEstimatedTokens?: number;
  digest: string;
  identifier?: string;
  description?: string;
  json?: string;
  sections?: ContextSection[];
  originalText?: string;
  originalDescription?: string;
  originalJson?: string;
  deleted?: boolean;
}

export interface ContextSection {
  identifier: string;
  label: string;
  kind: "heading" | "skill" | "tool" | "mcp" | "tool_group";
  text: string;
  characters: number;
  estimatedTokens: number;
  originalEstimatedTokens?: number;
  children: ContextSection[];
  originalText?: string;
  deleted?: boolean;
}

export interface CaptureRoutingAttempt {
  upstreamModel: string;
  outcome: "served" | "retry" | "failover" | "fatal" | "breaker-open" | "network-error";
  status?: number;
}

export interface CaptureRouting {
  action: "routed" | "bundle-merge" | "bundle-override" | "models-advertised";
  routeSlugs?: string[];
  omittedToolTypes?: string[];
  upstream?: string;
  requestedModel?: string;
  upstreamModel?: string;
  attempts?: CaptureRoutingAttempt[];
}

export interface CacheUsageStats {
  samples: number;
  inputTokens: number;
  cachedTokens: number;
}

export interface RouteTargetStats {
  attempts: number;
  served: number;
  failed: number;
  retries?: number;
  retriedRequests?: number;
  retryRecoveries?: number;
  failovers?: number;
  totalLatencyMs: number;
  avgLatencyMs?: number;
  lastStatus?: number;
  lastSeenAt: string;
  errorRate?: number;
  retrySuccessRate?: number;
  cacheHitRate?: number;
  cache?: CacheUsageStats;
}

export interface RoutingTelemetry {
  action: string;
  routeSlug?: string;
  count: number;
  lastSeenAt: string;
  served?: number;
  failed?: number;
  failovers?: number;
  errorRate?: number;
  avgLatencyMs?: number;
  cacheHitRate?: number;
  fallbackCacheHitRate?: number;
  cache?: CacheUsageStats;
  fallbackCache?: CacheUsageStats;
  targets?: Record<string, RouteTargetStats>;
}

/** What Crabex does with the traffic of one entrance: localhost or Shared Login. */
export interface EntranceSwitches {
  capture: boolean;
  transform: boolean;
  routes: boolean;
}

/** Where a request came from: this machine, or the holder of a Shared Login Client Key. */
export type RequestSource = { kind: "local" } | { kind: "client-key"; id: string; name: string };

export type LiveRequestState =
  | "routing"
  | "connecting"
  | "retrying"
  | "falling-back"
  | "streaming"
  | "completed"
  | "failed";

export interface LiveRequestEvent {
  at: string;
  state: LiveRequestState;
  targetModel?: string;
  attempt?: number;
  status?: number;
  detail?: string;
}

export interface LiveRequest {
  id: string;
  source: RequestSource;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  state: LiveRequestState;
  transport: "http" | "websocket";
  requestedModel?: string;
  routeSlug?: string;
  upstream: string;
  targetModel?: string;
  targetIndex?: number;
  attempt?: number;
  maxAttempts?: number;
  status?: number;
  detail?: string;
  brokerUsage?: {
    served: Record<string, number>;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    errors: number;
  };
  events: LiveRequestEvent[];
}

export interface LiveRequestsSnapshot {
  active: LiveRequest[];
  recent: LiveRequest[];
}

export interface ContextSnapshot {
  id: string;
  sessionId: string;
  source: RequestSource;
  timestamp: string;
  model: string;
  tokenization: { encoding: "o200k_base"; fallback: boolean };
  harness: HarnessIdentity;
  project?: string;
  routing?: CaptureRouting;
  errorSummary?: {
    eventType: string;
    status?: number;
    code?: string;
    message?: string;
    model?: string;
  };
  requestSequences: number[];
  parts: ContextPart[];
  usage?: { inputTokens: number; cachedTokens: number };
}

export interface Transformation {
  id: string;
  name: string;
  enabled: boolean;
  scope: {
    /** `local`, `shared-login` (every Client Key) or `client-key:<name>`; absent is all traffic. */
    sources?: string[];
    harnesses?: HarnessKind[];
    models?: string[];
    projects?: string[];
    segments?: string[];
    tools?: string[];
  };
  target: {
    field: "message_text" | "tool_description" | "json_value" | "all_text" | "tool";
    path?: string;
    toolName?: string;
    identifier?: string;
    variantDigest?: string;
    jsonPath?: JsonPathSegment[];
  };
  operation:
    | { type: "delete_part" }
    | { type: "replace"; find: string; replacement: string }
    | { type: "replace_all"; find: string; replacement: string }
    | {
        type: "regex";
        pattern: string;
        replacement: string;
        flags: string;
        replaceAll: boolean;
      };
}

export type JsonPathSegment = string | number;

export interface TransformationSet {
  version: 1;
  transformations: Transformation[];
}

export interface TransformationTelemetry {
  transformationId: string;
  hits: number;
  misses: number;
  errors: number;
  matchCount: number;
  lastRunAt: string;
}

export interface AdvertisedModelConfig {
  description: string;
  display_name: string;
  overrides?: Record<string, unknown>;
  priority: number;
  slug: string;
  template_slug: string;
  template_replacements?: { find: string; replace: string }[];
}

export interface RoutePricingConfig {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface RouteTargetConfig {
  kind?: "upstream" | "native";
  upstream_model?: string;
  attempts?: number;
  enabled?: boolean;
  when_advertised?: boolean;
  strip_service_tier?: boolean;
  label?: string;
  pricing?: RoutePricingConfig;
}

export interface RouteRetryConfig {
  on_status?: number[];
  backoff_ms?: number[];
  breaker?: { failures?: number; cooldown_ms?: number };
}

export type ToolPolicyKey =
  | "function"
  | "namespace"
  | "custom"
  | "web_search"
  | "tool_search"
  | "other";
export type ToolAction = "pass" | "translate" | "broker" | "omit" | "reject";
export type ToolPolicy = Record<ToolPolicyKey, ToolAction>;

export interface ModelRouteConfig {
  api?: "responses" | "anthropic-messages" | "gemini";
  handoff_class?: "native-encrypted" | "plaintext";
  agent_guidance?: string;
  effective_handoff_class?: "native-encrypted" | "plaintext";
  handoff_class_options?: ("native-encrypted" | "plaintext")[];
  anthropic?: {
    max_tokens?: number;
    thinking?: "adaptive" | "budget" | "disabled";
    thinking_required?: boolean;
    drop_mismatched_thinking?: boolean;
    budget_tokens?: number;
    auth?: "bearer" | "api-key";
    cache_prompt?: boolean;
    beta?: string[];
  };
  gemini?: {
    max_tokens?: number;
    thinking?: "level" | "budget" | "disabled";
    thinking_required?: boolean;
    include_thoughts?: boolean;
    budget_tokens?: number;
    auth?: "bearer" | "api-key";
  };
  search_broker?: { route: string };
  authorization_env: string;
  enabled?: boolean;
  model: AdvertisedModelConfig;
  upstream: string;
  upstream_model?: string;
  pricing?: RoutePricingConfig;
  targets?: RouteTargetConfig[];
  retry?: RouteRetryConfig;
  transport?: "http" | "ws";
  bridge_response_state?: "replay" | "stored";
  allowed_tool_types?: string[];
  tool_policy?: Partial<ToolPolicy>;
  /** Read-only fields returned by GET/PUT for the route editor. */
  effective_tool_policy?: ToolPolicy;
  tool_policy_actions?: Record<ToolPolicyKey, ToolAction[]>;
  search_broker_eligibility?:
    | { eligible: true }
    | {
        eligible: false;
        code: "disabled" | "api" | "web_search" | "authorization";
        reason: string;
      };
  forward_access_programs?: boolean;
  /** External route_sources id when this route is supplied by a configured route source. */
  source?: string;
}

export interface SourceRouteOverride {
  enabled?: boolean;
  priority?: number;
  targets?: { id: string; enabled?: boolean }[];
}

export interface RouteSourceStatus {
  id: string;
  enabled: boolean;
  refresh_interval_sec: number;
  route_count: number;
  last_success_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  refreshing: boolean;
}

export interface ModelAdjustment {
  slug: string;
  overrides: Record<string, unknown>;
}

export interface ModelRouteSet {
  version: 1;
  routes: ModelRouteConfig[];
  adjustments?: ModelAdjustment[];
  fixture_pins?: string[];
  source_overrides?: Record<string, SourceRouteOverride>;
  native_spawn_slots?: {
    limit: number;
    slugs: string[] | null;
    observed_at?: string;
    unavailable_reason?: string;
  };
}

export type ModelDefinition = Record<string, unknown> & { slug: string };

export interface ModelsFixture {
  models: ModelDefinition[];
  source?: "cached" | "bundled";
  fetched_at?: string | null;
  last_attempt_at?: string | null;
  last_error?: string | null;
  refreshing?: boolean;
}

export interface UpstreamObservation {
  fetchedAt: string;
  body: unknown;
}

export interface UpstreamCacheState {
  models?: UpstreamObservation;
  configBundle?: UpstreamObservation;
}

export interface ConfigBundleOverride {
  workarounds?: { cua_repl_browser_access?: boolean };
  mode?: "replace" | "merge";
  version: 1;
  enabled: boolean;
  bundle: unknown;
}

export interface CodexConfigToggle {
  key: string;
  label: string;
  description: string;
  managedValue: string;
  blockedReason?: string;
  enabled: boolean;
  effectiveValue?: string;
  preservedValue?: string;
}

export interface CodexConfigState {
  path: string;
  exists: boolean;
  parseError?: string;
  toggles: CodexConfigToggle[];
}

export interface ModelUsageEntry {
  source: RequestSource;
  model: string;
  routeSlug?: string;
  responses: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  timedResponses?: number;
  totalTtftMs?: number;
  totalStreamMs?: number;
  timedOutputTokens?: number;
  ttftSamplesMs?: number[];
  tpsSamples?: number[];
}

export interface UsageLedgerResponse {
  days: Record<string, Record<string, ModelUsageEntry>>;
}

export type SearchBrokerSource = "native" | "route";

export interface SearchBrokerConfig {
  route: string;
  sources: SearchBrokerSource[];
  native_model: string;
}

export type NativeSearchEligibility = { eligible: true } | { eligible: false; reason: string };

export interface ProxyConfigState {
  path: string;
  version: 1;
  appsAuthRelay: boolean;
  appsAuthRelayOverride?: boolean;
  allowAppsAuthRelay: boolean;
  local_policy_override?: boolean;
  localhost: EntranceSwitches;
  /** Read-only here; changed through the Shared Login settings. */
  shared_login: EntranceSwitches;
  prefer_flex_targets?: boolean;
  search_broker: SearchBrokerConfig;
  /** Read-only: whether the native Codex login can serve searches. */
  search_broker_native: NativeSearchEligibility;
  routed_agents: {
    enabled: boolean;
    instructions?: string;
    prefer_native_spawn_models: boolean;
  };
}

export interface EffectiveConfigBundle {
  workaround?: {
    status: string;
    version?: string;
    fragment?: { id: string; name: string; contents: string };
  };
  mode: "replace" | "merge";
  enabled: boolean;
  upstreamObservedAt: string | null;
  bundle: unknown;
}

export interface ClientKeySummary {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface IssuedClientKey extends ClientKeySummary {
  secret: string;
}

/** A ChatGPT App that Shared Login clients may use; all its tools unless `tools` lists some. */
export interface ApprovedApp {
  id: string;
  tools?: string[];
}

export interface SharedLoginState extends EntranceSwitches {
  enabled: boolean;
  listen: string;
  refresh: boolean;
  approved_apps: ApprovedApp[];
  renewal: {
    lastRenewedAt?: string;
    lastFailedAt?: string;
    error?: string;
    rejected?: { at: string; code: string; expiresAt: string };
  };
  enabledOverride?: boolean;
  listenOverride?: string;
  running: boolean;
  origin?: string;
  error?: string;
  tls: boolean;
  login: {
    state: "ready" | "missing" | "invalid" | "expired" | "rejected";
    path: string;
    expiresAt?: string;
    detail: string;
  };
  keys: ClientKeySummary[];
}
