import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { parseApprovedApps, type ApprovedApp } from "./approved-apps.ts";
import { parseSwitches, SWITCHES_ON, type EntranceSwitches } from "./entrance-switches.ts";
import { parseListen } from "./listen-address.ts";

export interface RouteSourceConfig {
  /** Unique identifier (e.g. "company-gateway"), [a-zA-Z0-9._-]+ */
  id: string;
  /** Command and arguments to execute; must print `{ version: 1, routes: [...] }` JSON to stdout. */
  command: string[];
  enabled?: boolean; // default true
  /** Periodic refresh interval in seconds (default 3600; 0 disables periodic polling, only startup + manual refresh). */
  refresh_interval_sec?: number;
  /** Command execution timeout in ms (default 30000). */
  timeout_ms?: number;
}

export interface ModelCatalogConfig {
  /** Whether to fetch the upstream model catalog automatically (default true). */
  enabled?: boolean;
  /** Override the upstream models.json URL (default official Codex catalog URL). */
  url?: string;
  /** Periodic refresh interval in seconds (default 86400; 0 disables periodic polling). */
  refresh_interval_sec?: number;
  /** Fetch timeout in ms (default 10000). */
  timeout_ms?: number;
}

/** `native` is the ChatGPT login on the incoming Codex request; `route` is `search_broker.route`. */
export type SearchBrokerSource = "native" | "route";

export interface SearchBrokerConfig {
  /** Model route used by the `route` source. */
  route: string;
  /** Sources in the order they are tried; one that is left out is never used. */
  sources: SearchBrokerSource[];
  /** Model the `native` source asks to search. */
  native_model: string;
}

export const DEFAULT_SEARCH_BROKER: Readonly<SearchBrokerConfig> = {
  route: "gpt-6-luna",
  sources: ["native", "route"],
  native_model: "gpt-6-luna",
};

export interface ProxyConfig {
  version: 1;
  appsAuthRelay: boolean;
  /** Lets Advanced serve a local managed-policy bundle; only editable in the config file. */
  local_policy_override: boolean;
  /** When false, skips -flex failover targets globally when a standard target exists. */
  prefer_flex_targets?: boolean;
  /** Uses Fast for routing while keeping native requests on the default tier. */
  routing_only_fast_mode?: { requirement_fragment_id: string };
  search_broker: SearchBrokerConfig;
  routed_agents: {
    enabled: boolean;
    instructions?: string;
    prefer_native_spawn_models: boolean;
  };
  /** What happens to requests from this machine; `shared_login` has the same switches. */
  localhost: EntranceSwitches;
  /**
   * Lends this instance's ChatGPT login to other Codex instances. Off unless opted into.
   * `refresh` has Codex renew the login when it nears expiry while Shared Login is on.
   */
  shared_login: {
    enabled: boolean;
    listen: string;
    refresh: boolean;
    /** ChatGPT Apps that clients may use; none unless listed. */
    approved_apps: ApprovedApp[];
  } & EntranceSwitches;
  /** External commands that supply model routes; only editable in the config file. */
  route_sources?: RouteSourceConfig[];
  /** Upstream model catalog refresh settings; only editable in the config file. */
  model_catalog?: ModelCatalogConfig;
}

const DEFAULT_SHARED_LOGIN: ProxyConfig["shared_login"] = {
  enabled: false,
  listen: "127.0.0.1:8766",
  refresh: true,
  approved_apps: [],
  ...SWITCHES_ON,
};

export const MAX_ROUTED_AGENT_INSTRUCTIONS = 1200;

export interface ProxyConfigStore {
  readonly path: string;
  get(): ProxyConfig;
  replace(config: Partial<ProxyConfig> & Pick<ProxyConfig, "version">): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function parseProxyConfig(value: unknown): ProxyConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("invalid proxy config");
  }
  const config = value as Record<string, unknown>;
  if (
    config.version !== 1 ||
    (config.appsAuthRelay !== undefined && typeof config.appsAuthRelay !== "boolean") ||
    (config.local_policy_override !== undefined &&
      typeof config.local_policy_override !== "boolean") ||
    (config.prefer_flex_targets !== undefined && typeof config.prefer_flex_targets !== "boolean") ||
    (config.routed_agents !== undefined &&
      (typeof config.routed_agents !== "object" ||
        config.routed_agents === null ||
        Array.isArray(config.routed_agents) ||
        typeof (config.routed_agents as Record<string, unknown>).enabled !== "boolean"))
  ) {
    throw new Error(
      "invalid proxy config: expected version 1, boolean appsAuthRelay, boolean local_policy_override, and boolean routed_agents.enabled",
    );
  }
  const instructions = (config.routed_agents as { instructions?: unknown } | undefined)
    ?.instructions;
  const preferNativeSpawnModels = (
    config.routed_agents as { prefer_native_spawn_models?: unknown } | undefined
  )?.prefer_native_spawn_models;
  if (
    instructions !== undefined &&
    (typeof instructions !== "string" || instructions.length > MAX_ROUTED_AGENT_INSTRUCTIONS)
  )
    throw new Error(
      `invalid proxy config: routed_agents.instructions must be a string of at most ${MAX_ROUTED_AGENT_INSTRUCTIONS} characters`,
    );
  if (preferNativeSpawnModels !== undefined && typeof preferNativeSpawnModels !== "boolean")
    throw new Error(
      "invalid proxy config: routed_agents.prefer_native_spawn_models must be boolean",
    );
  const routeSources = parseRouteSources(config.route_sources);
  const modelCatalog = parseModelCatalogConfig(config.model_catalog);
  const fastMode = config.routing_only_fast_mode;
  const fragmentId =
    fastMode && typeof fastMode === "object" && !Array.isArray(fastMode)
      ? (fastMode as Record<string, unknown>).requirement_fragment_id
      : undefined;
  if (fastMode !== undefined && (typeof fragmentId !== "string" || !fragmentId.trim()))
    throw new Error("routing_only_fast_mode requires a non-empty requirement_fragment_id");
  return {
    version: 1,
    localhost: parseLocalhost(config.localhost),
    shared_login: parseSharedLogin(config.shared_login),
    appsAuthRelay: config.appsAuthRelay ?? true,
    local_policy_override: (config.local_policy_override as boolean | undefined) ?? false,
    prefer_flex_targets: (config.prefer_flex_targets as boolean | undefined) ?? true,
    ...(typeof fragmentId === "string"
      ? { routing_only_fast_mode: { requirement_fragment_id: fragmentId } }
      : {}),
    search_broker: parseSearchBroker(config.search_broker),
    routed_agents: {
      enabled: (config.routed_agents as { enabled: boolean } | undefined)?.enabled ?? false,
      instructions: (instructions as string | undefined) ?? "",
      prefer_native_spawn_models: (preferNativeSpawnModels as boolean | undefined) ?? false,
    },
    ...(routeSources === undefined ? {} : { route_sources: routeSources }),
    ...(modelCatalog === undefined ? {} : { model_catalog: modelCatalog }),
  };
}

function parseSearchBroker(value: unknown): SearchBrokerConfig {
  if (value === undefined) return copySearchBroker(DEFAULT_SEARCH_BROKER);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid proxy config: search_broker must be an object");
  const {
    route = DEFAULT_SEARCH_BROKER.route,
    sources = DEFAULT_SEARCH_BROKER.sources,
    native_model: nativeModel = DEFAULT_SEARCH_BROKER.native_model,
  } = value as Record<string, unknown>;
  if (typeof route !== "string" || !route.trim())
    throw new Error("invalid proxy config: search_broker.route must be a non-empty string");
  if (typeof nativeModel !== "string" || !nativeModel.trim())
    throw new Error("invalid proxy config: search_broker.native_model must be a non-empty string");
  if (
    !Array.isArray(sources) ||
    sources.length === 0 ||
    new Set(sources).size !== sources.length ||
    !sources.every((source) => source === "native" || source === "route")
  )
    throw new Error(
      'invalid proxy config: search_broker.sources must list "native" and/or "route", each at most once',
    );
  return { route, sources: [...sources], native_model: nativeModel };
}

function copySearchBroker(config: Readonly<SearchBrokerConfig>): SearchBrokerConfig {
  return { ...config, sources: [...config.sources] };
}

function parseModelCatalogConfig(value: unknown): ModelCatalogConfig | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid proxy config: model_catalog must be an object");
  const record = value as Record<string, unknown>;
  if (record.enabled !== undefined && typeof record.enabled !== "boolean")
    throw new Error("invalid proxy config: model_catalog.enabled must be boolean");
  if (record.url !== undefined) {
    if (typeof record.url !== "string" || record.url.trim().length === 0)
      throw new Error("invalid proxy config: model_catalog.url must be a valid http(s) URL");
    let parsed: URL;
    try {
      parsed = new URL(record.url);
    } catch {
      throw new Error("invalid proxy config: model_catalog.url must be a valid http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      throw new Error("invalid proxy config: model_catalog.url must be a valid http(s) URL");
  }
  if (
    record.refresh_interval_sec !== undefined &&
    (typeof record.refresh_interval_sec !== "number" ||
      !Number.isFinite(record.refresh_interval_sec) ||
      record.refresh_interval_sec < 0)
  )
    throw new Error(
      "invalid proxy config: model_catalog.refresh_interval_sec must be a non-negative number",
    );
  if (
    record.timeout_ms !== undefined &&
    (typeof record.timeout_ms !== "number" ||
      !Number.isFinite(record.timeout_ms) ||
      record.timeout_ms <= 0)
  )
    throw new Error("invalid proxy config: model_catalog.timeout_ms must be a positive number");
  return {
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.url === undefined ? {} : { url: record.url as string }),
    ...(record.refresh_interval_sec === undefined
      ? {}
      : { refresh_interval_sec: record.refresh_interval_sec }),
    ...(record.timeout_ms === undefined ? {} : { timeout_ms: record.timeout_ms }),
  };
}

const ROUTE_SOURCE_ID = /^[a-zA-Z0-9._-]+$/;

function parseRouteSources(value: unknown): RouteSourceConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value))
    throw new Error("invalid proxy config: route_sources must be an array");
  const seen = new Set<string>();
  return value.map((item, index) => {
    const label = `route_sources[${index}]`;
    if (typeof item !== "object" || item === null || Array.isArray(item))
      throw new Error(`invalid proxy config: ${label} must be an object`);
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !ROUTE_SOURCE_ID.test(record.id))
      throw new Error(`invalid proxy config: ${label}.id must match [a-zA-Z0-9._-]+`);
    if (seen.has(record.id))
      throw new Error(`invalid proxy config: duplicate route_sources id "${record.id}"`);
    seen.add(record.id);
    if (
      !Array.isArray(record.command) ||
      record.command.length === 0 ||
      record.command.some((part) => typeof part !== "string") ||
      (record.command[0] as string).trim().length === 0
    )
      throw new Error(
        `invalid proxy config: ${label}.command must be a non-empty array of strings`,
      );
    if (record.enabled !== undefined && typeof record.enabled !== "boolean")
      throw new Error(`invalid proxy config: ${label}.enabled must be boolean`);
    if (
      record.refresh_interval_sec !== undefined &&
      (typeof record.refresh_interval_sec !== "number" ||
        !Number.isFinite(record.refresh_interval_sec) ||
        record.refresh_interval_sec < 0)
    )
      throw new Error(
        `invalid proxy config: ${label}.refresh_interval_sec must be a non-negative number`,
      );
    if (
      record.timeout_ms !== undefined &&
      (typeof record.timeout_ms !== "number" ||
        !Number.isFinite(record.timeout_ms) ||
        record.timeout_ms <= 0)
    )
      throw new Error(`invalid proxy config: ${label}.timeout_ms must be a positive number`);
    return {
      id: record.id,
      command: [...(record.command as string[])],
      ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
      ...(record.refresh_interval_sec === undefined
        ? {}
        : { refresh_interval_sec: record.refresh_interval_sec }),
      ...(record.timeout_ms === undefined ? {} : { timeout_ms: record.timeout_ms }),
    };
  });
}

function parseLocalhost(value: unknown): EntranceSwitches {
  if (value === undefined) return { ...SWITCHES_ON };
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid proxy config: localhost must be an object");
  return {
    ...SWITCHES_ON,
    ...parseSwitches(value as Record<string, unknown>, "invalid proxy config: localhost."),
  };
}

function parseSharedLogin(value: unknown): ProxyConfig["shared_login"] {
  if (value === undefined) return { ...DEFAULT_SHARED_LOGIN, approved_apps: [] };
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("invalid proxy config: shared_login must be an object");
  const { enabled, listen, refresh, approved_apps } = value as Record<string, unknown>;
  if (enabled !== undefined && typeof enabled !== "boolean")
    throw new Error("invalid proxy config: shared_login.enabled must be boolean");
  if (refresh !== undefined && typeof refresh !== "boolean")
    throw new Error("invalid proxy config: shared_login.refresh must be boolean");
  if (listen !== undefined && typeof listen !== "string")
    throw new Error("invalid proxy config: shared_login.listen must be host:port");
  if (typeof listen === "string") parseListen(listen, "shared_login.listen");
  return {
    enabled: enabled ?? DEFAULT_SHARED_LOGIN.enabled,
    listen: listen ?? DEFAULT_SHARED_LOGIN.listen,
    refresh: refresh ?? DEFAULT_SHARED_LOGIN.refresh,
    approved_apps: parseApprovedApps(
      approved_apps,
      "invalid proxy config: shared_login.approved_apps",
    ),
    ...SWITCHES_ON,
    ...parseSwitches(value as Record<string, unknown>, "invalid proxy config: shared_login."),
  };
}

export async function openProxyConfigStore(path: string): Promise<ProxyConfigStore> {
  let config: ProxyConfig = {
    version: 1,
    appsAuthRelay: true,
    local_policy_override: false,
    prefer_flex_targets: true,
    search_broker: copySearchBroker(DEFAULT_SEARCH_BROKER),
    routed_agents: { enabled: false, instructions: "", prefer_native_spawn_models: false },
    localhost: { ...SWITCHES_ON },
    shared_login: { ...DEFAULT_SHARED_LOGIN, approved_apps: [] },
  };
  try {
    config = parseProxyConfig(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const listeners = new Set<() => void>();
  return {
    path,
    get: () => ({
      ...config,
      ...(config.routing_only_fast_mode === undefined
        ? {}
        : { routing_only_fast_mode: { ...config.routing_only_fast_mode } }),
      search_broker: copySearchBroker(config.search_broker),
      routed_agents: { ...config.routed_agents },
      localhost: { ...config.localhost },
      shared_login: {
        ...config.shared_login,
        approved_apps: structuredClone(config.shared_login.approved_apps),
      },
      ...(config.route_sources === undefined
        ? {}
        : {
            route_sources: config.route_sources.map((source) => ({
              ...source,
              command: [...source.command],
            })),
          }),
      ...(config.model_catalog === undefined ? {} : { model_catalog: { ...config.model_catalog } }),
    }),
    async replace(value) {
      const next = parseProxyConfig({
        ...value,
        prefer_flex_targets: value.prefer_flex_targets ?? config.prefer_flex_targets,
        routing_only_fast_mode: value.routing_only_fast_mode ?? config.routing_only_fast_mode,
        search_broker: value.search_broker ?? config.search_broker,
        routed_agents: value.routed_agents ?? config.routed_agents,
        localhost: value.localhost ?? config.localhost,
        shared_login: value.shared_login ?? config.shared_login,
        ...(value.route_sources === undefined && config.route_sources !== undefined
          ? { route_sources: config.route_sources }
          : {}),
        ...(value.model_catalog === undefined && config.model_catalog !== undefined
          ? { model_catalog: config.model_catalog }
          : {}),
      });
      await mkdir(dirname(path), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, path);
      config = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
