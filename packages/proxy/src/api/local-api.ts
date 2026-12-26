import {
  bundleServeMode,
  localBundleWithWorkaround,
  resolveBrowserWorkaround,
  type BrowserWorkaroundSource,
} from "../config/browser-workaround.ts";
import { allowRoutingOnlyFastMode, mergeConfigBundles } from "../config/config-bundle-merge.ts";
import {
  gateConfigBundleOverride,
  validateConfigBundleFragments,
} from "../config/config-bundle-store.ts";
import { createHash } from "node:crypto";
import type { TlsStatus } from "../service/tls.ts";
import type { TransformationStore } from "../config/transformation-store.ts";
import { parseTransformationSet } from "../config/transformation-store.ts";
import type { CodexConfigManager } from "../config/codex-config.ts";
import { parseProxyConfig, type ProxyConfigStore } from "../config/proxy-config-store.ts";
import type { ConfigBundleStore } from "../config/config-bundle-store.ts";
import {
  EMPTY_CONFIG_BUNDLE_OVERRIDE,
  parseConfigBundleOverride,
} from "../config/config-bundle-store.ts";
import type { ModelCatalogStore } from "../config/model-catalog-store.ts";
import type { ModelRouteStore } from "../config/model-route-store.ts";
import {
  resolveEffectiveModelRouteSet,
  RouteSourceNotFoundError,
  splitLocalModelRouteUpdate,
  type EffectiveModelRouteSetData,
  type RouteSourceManager,
} from "../config/route-source-manager.ts";
import type { UpstreamCacheStore } from "../config/upstream-cache.ts";
import { modelRouteFromConfig } from "../routing/model-routes.ts";
import { allowedToolActions } from "../routing/tool-policy.ts";
import { brokerRouteEligibility, nativeSearchEligibility } from "../proxy/search-broker.ts";
import { modelsFixture } from "../routing/models-fixture.ts";
import {
  NATIVE_SPAWN_MODEL_SLOT_COUNT,
  nativeSpawnModelSlots,
  prioritizeNativeSpawnModels,
  transformModels,
  validateTemplateReplacements,
} from "../routing/model-list.ts";
import type { SnapshotSource } from "../recording/capture-repository.ts";
import type { StatsStore } from "../recording/stats-store.ts";
import type { LiveRequestStore } from "../requests/live-request-store.ts";

const API_PREFIX = "/__crabex/api";

export interface LocalApi {
  /** `peer` is the connection's remote address, for endpoints restricted to this machine. */
  handle(request: Request, peer?: string): Promise<Response | undefined>;
}

export function createLocalApi(options: {
  snapshots: SnapshotSource;
  transformations: TransformationStore;
  modelRoutes: ModelRouteStore;
  routeSources?: RouteSourceManager;
  configBundle: ConfigBundleStore;
  browserWorkaround?: BrowserWorkaroundSource;
  codexConfig: CodexConfigManager;
  proxyConfig?: ProxyConfigStore;
  tlsStatus?: () => Promise<TlsStatus>;
  appsAuthRelayOverride?: boolean;
  allowAppsAuthRelay?: boolean;
  sharedLogin?: (request: Request, peer: string | undefined) => Promise<Response | undefined>;
  upstreamCache: UpstreamCacheStore;
  modelCatalog?: ModelCatalogStore;
  breakers?: {
    openBreakers(): Record<string, string>;
    openBreakerDetails?: () => Record<string, { until: string; reason?: string }>;
    clear?: (key?: string) => boolean;
  };
  stats?: StatsStore;
  requests?: LiveRequestStore;
  /** Whether Codex requests are known, or likely, to carry a ChatGPT login. */
  hasNativeLogin?: () => Promise<boolean>;
}): LocalApi {
  // Without a proxy config file there is nothing to gate on (embedded and test use).
  const localPolicyAllowed = () => options.proxyConfig?.get().local_policy_override ?? true;
  const getFixtureModels = () => options.modelCatalog?.models() ?? modelsFixture();
  return {
    async handle(request, peer) {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(API_PREFIX)) return undefined;
      const sharedLoginResponse = await options.sharedLogin?.(request, peer);
      if (sharedLoginResponse !== undefined) return sharedLoginResponse;
      try {
        if (url.pathname === `${API_PREFIX}/tls-status`) {
          if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
          return json((await options.tlsStatus?.()) ?? { enabled: false });
        }
        if (url.pathname === `${API_PREFIX}/proxy-config` && options.proxyConfig !== undefined) {
          if (request.method === "PUT") {
            const update: unknown = await request.json();
            if (typeof update !== "object" || update === null || Array.isArray(update))
              throw new Error("invalid proxy config");
            if (
              options.appsAuthRelayOverride !== undefined &&
              Object.hasOwn(update, "appsAuthRelay")
            )
              throw new Error(
                "Apps authentication relay is overridden by the command line; restart without the override to edit it",
              );
            if (Object.hasOwn(update, "shared_login"))
              throw new Error("Shared Login settings are changed through /shared-login");
            if (Object.hasOwn(update, "local_policy_override"))
              throw new Error(
                `local_policy_override can only be changed by editing ${options.proxyConfig.path}`,
              );
            if (Object.hasOwn(update, "routing_only_fast_mode"))
              throw new Error(
                `routing_only_fast_mode can only be changed by editing ${options.proxyConfig.path}`,
              );
            if (Object.hasOwn(update, "route_sources"))
              throw new Error(
                `route_sources can only be changed by editing ${options.proxyConfig.path}`,
              );
            if (Object.hasOwn(update, "model_catalog"))
              throw new Error(
                `model_catalog can only be changed by editing ${options.proxyConfig.path}`,
              );
            const current = options.proxyConfig.get();
            const {
              routed_agents: routedAgents,
              search_broker: searchBroker,
              localhost,
            } = update as Record<string, unknown>;
            const config = parseProxyConfig({
              ...current,
              ...update,
              localhost: mergeSettings(current.localhost, localhost),
              routed_agents: mergeSettings(current.routed_agents, routedAgents),
              search_broker: mergeSettings(current.search_broker, searchBroker),
            });
            if (
              Object.hasOwn(update, "appsAuthRelay") &&
              config.appsAuthRelay &&
              options.allowAppsAuthRelay === false
            )
              throw new Error("Apps authentication relay requires a loopback listener");
            await options.proxyConfig.replace(config);
          } else if (request.method !== "GET") return json({ error: "method not allowed" }, 405);
          return json({
            path: options.proxyConfig.path,
            ...options.proxyConfig.get(),
            search_broker_native: nativeSearchEligibility(
              (await options.hasNativeLogin?.().catch(() => false)) ?? false,
              options.proxyConfig.get().search_broker.native_model,
              options.upstreamCache.get().models?.body,
            ),
            appsAuthRelayOverride: options.appsAuthRelayOverride,
            allowAppsAuthRelay: options.allowAppsAuthRelay ?? true,
          });
        }
        if (url.pathname === `${API_PREFIX}/snapshots` && request.method === "GET") {
          const snapshots = await options.snapshots.list();
          if (url.searchParams.get("view") === "index") {
            return json({
              snapshots: snapshots.map(({ parts, ...snapshot }) => ({
                ...snapshot,
                revision: createHash("sha256")
                  .update(
                    JSON.stringify([
                      parts.map((part) => [part.digest, part.originalText, part.deleted]),
                      snapshot.usage,
                    ]),
                  )
                  .digest("hex")
                  .slice(0, 16),
                partCount: parts.length,
                characters: parts.reduce((sum, part) => sum + part.characters, 0),
              })),
            });
          }
          return json({ snapshots });
        }
        if (url.pathname.startsWith(`${API_PREFIX}/snapshots/`) && request.method === "GET") {
          const id = decodeURIComponent(url.pathname.slice(`${API_PREFIX}/snapshots/`.length));
          const snapshot = (await options.snapshots.list()).find((item) => item.id === id);
          return snapshot ? json({ snapshot }) : json({ error: "snapshot not found" }, 404);
        }
        if (url.pathname === `${API_PREFIX}/transformations` && request.method === "GET") {
          return json(options.transformations.get());
        }
        if (url.pathname === `${API_PREFIX}/transformation-telemetry` && request.method === "GET") {
          return json({ telemetry: options.stats?.transformationTelemetry() ?? [] });
        }
        if (url.pathname === `${API_PREFIX}/routing-telemetry` && request.method === "GET") {
          return json({
            telemetry: options.stats?.routingTelemetry() ?? [],
            breakers: options.breakers?.openBreakers() ?? {},
          });
        }
        if (url.pathname === `${API_PREFIX}/breakers` && request.method === "GET") {
          const details =
            options.breakers?.openBreakerDetails?.() ??
            Object.fromEntries(
              Object.entries(options.breakers?.openBreakers() ?? {}).map(([k, until]) => [
                k,
                { until },
              ]),
            );
          return json({ breakers: details });
        }
        if (url.pathname === `${API_PREFIX}/breakers/reset` && request.method === "POST") {
          let key: string | undefined;
          const text = await request.text();
          if (text.trim().length > 0) {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (typeof parsed.key === "string" && parsed.key.length > 0) key = parsed.key;
          }
          options.breakers?.clear?.(key);
          const details =
            options.breakers?.openBreakerDetails?.() ??
            Object.fromEntries(
              Object.entries(options.breakers?.openBreakers() ?? {}).map(([k, until]) => [
                k,
                { until },
              ]),
            );
          return json({ breakers: details });
        }
        if (url.pathname === `${API_PREFIX}/live-requests` && request.method === "GET") {
          return json(options.requests?.snapshot() ?? { active: [], recent: [] });
        }
        if (url.pathname === `${API_PREFIX}/usage` && request.method === "GET") {
          return json({ days: options.stats?.usageLedger() ?? {} });
        }
        if (url.pathname === `${API_PREFIX}/stats/reset` && request.method === "POST") {
          await options.stats?.reset();
          return json({ ok: true });
        }
        if (url.pathname === `${API_PREFIX}/upstream-cache` && request.method === "GET") {
          return json(options.upstreamCache.get());
        }
        if (url.pathname === `${API_PREFIX}/models-fixture` && request.method === "GET") {
          return json(modelsFixtureResponse(options.modelCatalog));
        }
        if (url.pathname === `${API_PREFIX}/models-fixture/refresh` && request.method === "POST") {
          if (options.modelCatalog !== undefined) {
            await options.modelCatalog.refresh();
          }
          return json(modelsFixtureResponse(options.modelCatalog));
        }
        if (url.pathname === `${API_PREFIX}/preview` && request.method === "POST") {
          const body = (await request.json()) as Record<string, unknown>;
          if (typeof body.snapshotId !== "string" || !Array.isArray(body.transformations)) {
            throw new Error("invalid preview request");
          }
          const set = parseTransformationSet({ version: 1, transformations: body.transformations });
          const snapshot = await options.snapshots.preview(body.snapshotId, set.transformations);
          return snapshot === undefined
            ? json({ error: "snapshot not found" }, 404)
            : json({ snapshot });
        }
        if (url.pathname === `${API_PREFIX}/transformations` && request.method === "PUT") {
          const set = parseTransformationSet(await request.json());
          await options.transformations.replace(set);
          return json(set);
        }
        if (url.pathname === `${API_PREFIX}/route-sources` && request.method === "GET") {
          return json({ sources: options.routeSources?.statuses() ?? [] });
        }
        if (url.pathname === `${API_PREFIX}/route-sources/refresh` && request.method === "POST") {
          const sources = options.routeSources ? await options.routeSources.refreshAll() : [];
          return json({ sources });
        }
        if (
          url.pathname.startsWith(`${API_PREFIX}/route-sources/`) &&
          url.pathname.endsWith("/refresh") &&
          request.method === "POST"
        ) {
          const id = decodeURIComponent(
            url.pathname.slice(`${API_PREFIX}/route-sources/`.length, -"/refresh".length),
          );
          if (id.length > 0 && !id.includes("/")) {
            if (options.routeSources === undefined) {
              return json({ error: `route source "${id}" not found` }, 404);
            }
            try {
              const source = await options.routeSources.refresh(id);
              return json({ source, sources: options.routeSources.statuses() });
            } catch (error) {
              if (error instanceof RouteSourceNotFoundError) {
                return json({ error: error.message }, 404);
              }
              throw error;
            }
          }
        }
        if (url.pathname === `${API_PREFIX}/model-routes` && request.method === "GET") {
          const effective = resolveEffectiveModelRouteSet(
            options.modelRoutes.get(),
            options.routeSources?.snapshots() ?? [],
          );
          return json(modelRoutesResponse(effective, options));
        }
        if (url.pathname === `${API_PREFIX}/model-routes` && request.method === "PUT") {
          const snapshots = options.routeSources?.snapshots() ?? [];
          const set = splitLocalModelRouteUpdate(
            await request.json(),
            options.modelRoutes.get(),
            snapshots,
          );
          validateTemplateReplacements(
            set,
            options.upstreamCache.get().models?.body,
            getFixtureModels(),
          );
          await options.modelRoutes.replace(set);
          const effective = resolveEffectiveModelRouteSet(options.modelRoutes.get(), snapshots);
          return json(modelRoutesResponse(effective, options));
        }
        if (url.pathname === `${API_PREFIX}/model-routes/env-status` && request.method === "GET") {
          const effective = resolveEffectiveModelRouteSet(
            options.modelRoutes.get(),
            options.routeSources?.snapshots() ?? [],
          );
          const names = [...new Set(effective.routes.map((route) => route.authorization_env))];
          return json({
            env: Object.fromEntries(
              names.map((name) => [name, (process.env[name]?.length ?? 0) > 0]),
            ),
          });
        }
        if (url.pathname === `${API_PREFIX}/config-bundle/effective` && request.method === "GET") {
          const override = gateConfigBundleOverride(
            options.configBundle.get(),
            localPolicyAllowed(),
          );
          const observed = options.upstreamCache.get().configBundle;
          const fastMode = options.proxyConfig?.get().routing_only_fast_mode;
          const localMerge = override.enabled || override.workarounds?.cua_repl_browser_access;
          const mode =
            localMerge || fastMode ? bundleServeMode(override) : (override.mode ?? "replace");
          const workaround = await resolveBrowserWorkaround(override, options.browserWorkaround);
          const local = localBundleWithWorkaround(override, workaround);
          return json({
            mode,
            workaround,
            enabled: override.enabled,
            upstreamObservedAt: observed?.fetchedAt ?? null,
            bundle: !localMerge
              ? allowRoutingOnlyFastMode(observed?.body ?? null, fastMode?.requirement_fragment_id)
              : mode === "merge"
                ? allowRoutingOnlyFastMode(
                    mergeConfigBundles(observed?.body, local),
                    fastMode?.requirement_fragment_id,
                  )
                : local,
          });
        }
        if (url.pathname === `${API_PREFIX}/config-bundle` && request.method === "GET") {
          return json(options.configBundle.get());
        }
        if (url.pathname === `${API_PREFIX}/config-bundle` && request.method === "PUT") {
          const override = parseConfigBundleOverride(await request.json());
          // Saving other settings must not fail just because an existing local policy is gated.
          if (override.enabled && !localPolicyAllowed() && !options.configBundle.get().enabled)
            return json(
              {
                error: `Local policy override is off; set "local_policy_override": true in ${options.proxyConfig?.path ?? "the crabex config file"} and restart crabex`,
              },
              403,
            );
          validateConfigBundleFragments(override.bundle);
          await options.configBundle.replace(override);
          return json(override);
        }
        if (url.pathname === `${API_PREFIX}/config-bundle` && request.method === "DELETE") {
          await options.configBundle.replace(EMPTY_CONFIG_BUNDLE_OVERRIDE);
          return json(options.configBundle.get());
        }
        if (url.pathname === `${API_PREFIX}/codex-config` && request.method === "GET") {
          return json(await options.codexConfig.state());
        }
        if (url.pathname === `${API_PREFIX}/codex-config` && request.method === "PUT") {
          const body = (await request.json()) as Record<string, unknown>;
          if (typeof body.key !== "string" || typeof body.enabled !== "boolean") {
            throw new Error("invalid codex config request");
          }
          return json(await options.codexConfig.setEnabled(body.key, body.enabled));
        }
        return json({ error: "not found" }, 404);
      } catch (error) {
        return json({ error: errorMessage(error) }, 400);
      }
    },
  };
}

function modelsFixtureResponse(modelCatalog?: ModelCatalogStore): Record<string, unknown> {
  if (modelCatalog === undefined) {
    return {
      models: modelsFixture(),
      source: "bundled",
      fetched_at: null,
      last_attempt_at: null,
      last_error: null,
      refreshing: false,
    };
  }
  const status = modelCatalog.status();
  return {
    models: modelCatalog.models(),
    source: status.source,
    fetched_at: status.fetched_at,
    last_attempt_at: status.last_attempt_at,
    last_error: status.last_error,
    refreshing: status.refreshing,
  };
}

function modelRoutesResponse(
  set: EffectiveModelRouteSetData,
  options: {
    upstreamCache: UpstreamCacheStore;
    proxyConfig?: ProxyConfigStore;
    modelCatalog?: ModelCatalogStore;
  },
): Record<string, unknown> {
  const routes = set.routes.map(modelRouteFromConfig);
  const cached = options.upstreamCache.get().models;
  let nativeSpawnSlots: string[] | null = null;
  let unavailableReason = "No upstream /models response has been observed yet.";
  if (cached !== undefined) {
    try {
      const advertised = transformModels(cached.body, routes, set.adjustments, {
        models: options.modelCatalog?.models() ?? modelsFixture(),
        pins: set.fixture_pins,
      }).models;
      const settings = options.proxyConfig?.get().routed_agents;
      const ordered =
        settings?.enabled && settings.prefer_native_spawn_models
          ? prioritizeNativeSpawnModels(advertised, routes)
          : advertised;
      nativeSpawnSlots = nativeSpawnModelSlots(ordered);
    } catch {
      unavailableReason = "The cached /models response cannot be transformed; refresh the catalog.";
    }
  }
  return {
    version: 1,
    ...set,
    native_spawn_slots: {
      limit: NATIVE_SPAWN_MODEL_SLOT_COUNT,
      slugs: nativeSpawnSlots,
      observed_at: cached?.fetchedAt,
      ...(nativeSpawnSlots === null ? { unavailable_reason: unavailableReason } : {}),
    },
    routes: set.routes.map((route) => {
      const compiled = modelRouteFromConfig(route);
      return {
        ...route,
        effective_handoff_class: compiled.handoffClass,
        handoff_class_options:
          compiled.api === "anthropic-messages" || compiled.api === "gemini"
            ? ["plaintext"]
            : compiled.transport === "ws"
              ? ["native-encrypted"]
              : ["plaintext", "native-encrypted"],
        effective_tool_policy: compiled.toolPolicy,
        tool_policy_actions: allowedToolActions(route.api ?? "responses", compiled.transport),
        search_broker_eligibility: brokerRouteEligibility(compiled, process.env),
      };
    }),
  };
}

/** Updates one settings object field by field; a non-object is left for validation to reject. */
function mergeSettings(current: object, update: unknown): unknown {
  return update === undefined ||
    (typeof update === "object" && update !== null && !Array.isArray(update))
    ? { ...current, ...update }
    : update;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
