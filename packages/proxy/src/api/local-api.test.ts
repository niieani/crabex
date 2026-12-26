import { generateBrowserWorkaround } from "../config/browser-workaround.ts";
import browserManifest from "../config/fixtures/browser-plugin.mcp.json";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vite-plus/test";

import type { ConfigBundleOverride } from "../config/config-bundle-store.ts";
import type { CodexConfigState } from "../config/codex-config.ts";
import type { ContextSnapshot } from "../context/snapshot.ts";
import type { TransformationSet } from "../context/transformation.ts";
import type { ModelRouteConfig, ModelRouteSetData } from "../routing/model-routes.ts";
import { StatsStore } from "../recording/stats-store.ts";
import { createLocalApi } from "./local-api.ts";
import { openProxyConfigStore } from "../config/proxy-config-store.ts";
import { openModelCatalogStore } from "../config/model-catalog-store.ts";
import { openModelRouteStore } from "../config/model-route-store.ts";
import { openRouteSourceManager } from "../config/route-source-manager.ts";
import { allowedToolActions } from "../routing/tool-policy.ts";

const routeConfigs: ModelRouteConfig[] = [
  {
    authorization_env: "ACT_TEST_ROUTE_KEY",
    model: {
      description: "Kimi K3 via CLIProxyAPI",
      display_name: "Kimi K3",
      priority: 1,
      slug: "kimi-k3",
      template_slug: "gpt-5.6-terra",
    },
    upstream: "http://127.0.0.1:8317/v1",
  },
];

function stubSources(overrides: {
  routes?: ModelRouteConfig[];
  onReplaceRoutes?: (routes: ModelRouteConfig[]) => void;
  bundle?: ConfigBundleOverride;
  onReplaceBundle?: (override: ConfigBundleOverride) => void;
}) {
  let routes = overrides.routes ?? [];
  let bundle = overrides.bundle ?? { version: 1 as const, enabled: false, bundle: null };
  return {
    modelRoutes: {
      get: () => ({ routes, adjustments: [], fixture_pins: [] }),
      replace: async (next: ModelRouteSetData) => {
        routes = next.routes;
        overrides.onReplaceRoutes?.(next.routes);
      },
    },
    configBundle: {
      get: () => bundle,
      replace: async (next: ConfigBundleOverride) => {
        bundle = next;
        overrides.onReplaceBundle?.(next);
      },
    },
    currentRoutes: () => routes,
    currentBundle: () => bundle,
    codexConfig: stubCodexConfig(),
    upstreamCache: stubUpstreamCache(),
  };
}

function stubUpstreamCache() {
  return {
    get: () => ({}),
    observe: async () => {},
  };
}

function stubCodexConfig(state?: Partial<CodexConfigState>) {
  return {
    state: async (): Promise<CodexConfigState> => ({
      path: "/tmp/act-test/config.toml",
      exists: true,
      toggles: [],
      ...state,
    }),
    setEnabled: async (_key: string, _enabled: boolean): Promise<CodexConfigState> => ({
      path: "/tmp/act-test/config.toml",
      exists: true,
      toggles: [],
      ...state,
    }),
  };
}

describe("local context API", () => {
  it("reports TLS status without exposing certificate mutation endpoints", async () => {
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1 as const, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({}),
      tlsStatus: async () => ({
        enabled: true,
        trusted: true,
        renewalDue: false,
        expiresAt: "2027-09-18T00:00:00.000Z",
      }),
    });
    const url = "http://localhost/__crabex/api/tls-status";
    expect(await (await api.handle(new Request(url)))?.json()).toEqual({
      enabled: true,
      trusted: true,
      renewalDue: false,
      expiresAt: "2027-09-18T00:00:00.000Z",
    });
    expect((await api.handle(new Request(url, { method: "POST" })))?.status).toBe(405);
  });

  it("exposes and persists the default-on relay setting while rejecting invalid updates", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "act-api-config-")), "config.json");
    const proxyConfig = await openProxyConfigStore(path);
    const options = {
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1 as const, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({}),
      proxyConfig,
    };
    const api = createLocalApi(options);
    const url = "http://localhost/__crabex/api/proxy-config";
    expect(await (await api.handle(new Request(url)))?.json()).toMatchObject({
      path,
      appsAuthRelay: true,
      search_broker: { route: "gpt-6-luna" },
      routed_agents: { enabled: false },
    });
    const update = (value: unknown) =>
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });
    expect((await api.handle(update({ version: 1, appsAuthRelay: false })))?.status).toBe(200);
    expect((await openProxyConfigStore(path)).get().appsAuthRelay).toBe(false);
    expect(
      (await api.handle(update({ version: 1, search_broker: { route: "search-route" } })))?.status,
    ).toBe(200);
    expect(proxyConfig.get().search_broker.route).toBe("search-route");
    const reordered = await api.handle(
      update({ version: 1, search_broker: { sources: ["route", "native"] } }),
    );
    expect(await reordered?.json()).toMatchObject({
      search_broker: { route: "search-route", sources: ["route", "native"] },
      search_broker_native: { eligible: false, reason: "no ChatGPT login" },
    });
    expect((await api.handle(update({ version: 1, search_broker: { sources: [] } })))?.status).toBe(
      400,
    );
    const switched = await api.handle(update({ version: 1, localhost: { capture: false } }));
    expect(await switched?.json()).toMatchObject({
      localhost: { capture: false, transform: true, routes: true },
      shared_login: { capture: true, transform: true, routes: true },
    });
    for (const refused of [{ localhost: { routes: "off" } }, { shared_login: { capture: false } }])
      expect((await api.handle(update({ version: 1, ...refused })))?.status).toBe(400);
    const nativeStatus = async (slug: string) =>
      (
        await createLocalApi({
          ...options,
          hasNativeLogin: async () => true,
          upstreamCache: {
            ...options.upstreamCache,
            get: () => ({ models: { fetchedAt: "now", body: { models: [{ slug }] } } }),
          },
        }).handle(new Request(url))
      )?.json();
    expect(await nativeStatus("gpt-6-luna")).toMatchObject({
      search_broker_native: { eligible: true },
    });
    expect(await nativeStatus("another-model")).toMatchObject({
      search_broker_native: { eligible: false },
    });
    expect(
      (await api.handle(update({ version: 1, routed_agents: { enabled: true } })))?.status,
    ).toBe(200);
    expect(proxyConfig.get().routed_agents.enabled).toBe(true);
    expect(
      (
        await api.handle(
          update({ version: 1, routed_agents: { instructions: "Prefer narrow tasks" } }),
        )
      )?.status,
    ).toBe(200);
    expect(proxyConfig.get().routed_agents).toEqual({
      enabled: true,
      instructions: "Prefer narrow tasks",
      prefer_native_spawn_models: false,
    });
    expect(
      (
        await api.handle(
          update({ version: 1, routed_agents: { prefer_native_spawn_models: true } }),
        )
      )?.status,
    ).toBe(200);
    expect(proxyConfig.get().routed_agents.prefer_native_spawn_models).toBe(true);
    expect((await api.handle(update({ version: 1, appsAuthRelay: false })))?.status).toBe(200);
    expect(proxyConfig.get().search_broker.route).toBe("search-route");
    expect((await api.handle(update({ version: 1, search_broker: { route: "" } })))?.status).toBe(
      400,
    );
    expect((await api.handle(update({ version: 1, appsAuthRelay: "false" })))?.status).toBe(400);
    expect(
      (
        await createLocalApi({ ...options, allowAppsAuthRelay: false }).handle(
          update({ version: 1, appsAuthRelay: true }),
        )
      )?.status,
    ).toBe(400);
    expect(
      (
        await createLocalApi({ ...options, appsAuthRelayOverride: true }).handle(
          update({ version: 1, appsAuthRelay: false }),
        )
      )?.status,
    ).toBe(400);
    expect(
      (
        await createLocalApi({ ...options, appsAuthRelayOverride: true }).handle(
          update({ version: 1, routed_agents: { enabled: false } }),
        )
      )?.status,
    ).toBe(200);
    expect(proxyConfig.get().appsAuthRelay).toBe(false);
    await proxyConfig.replace({ version: 1, appsAuthRelay: true });
    expect(
      (
        await createLocalApi({
          ...options,
          appsAuthRelayOverride: false,
          allowAppsAuthRelay: false,
        }).handle(update({ version: 1, search_broker: { route: "still-editable" } }))
      )?.status,
    ).toBe(200);
  });
  it("serves snapshots and updates transformations", async () => {
    let set: TransformationSet = { version: 1, transformations: [] };
    const snapshots: ContextSnapshot[] = [
      {
        id: "session:2",
        sessionId: "session",
        source: { kind: "local" },
        timestamp: "2026-08-15T00:00:00.000Z",
        model: "gpt-5.6-luna",
        tokenization: { encoding: "o200k_base", fallback: false },
        harness: { kind: "tui", version: "0.146.0" },
        requestSequences: [1, 2],
        parts: [],
      },
    ];
    const stats = await StatsStore.open(
      join(await mkdtemp(join(tmpdir(), "act-stats-")), "stats.json"),
    );
    stats.recordTransformations(
      [
        { transformationId: "rule-1", status: "hit", matchCount: 3 },
        { transformationId: "rule-1", status: "miss", matchCount: 0 },
      ],
      "2026-08-15T00:00:00.000Z",
    );
    stats.recordTransformations(
      [{ transformationId: "rule-1", status: "hit", matchCount: 1 }],
      "2026-08-15T00:00:00.000Z",
    );
    for (let index = 0; index < 3; index += 1) {
      stats.recordRouting(
        {
          action: "routed",
          routeSlugs: ["kimi-k3"],
          upstream: "http://127.0.0.1:8317",
          requestedModel: "kimi-k3",
          upstreamModel: "moonshot-kimi-k3",
        },
        "2026-08-15T00:00:00.000Z",
      );
    }
    const api = createLocalApi({
      snapshots: {
        list: async () => snapshots,
        preview: async (id, transformations) => ({
          ...snapshots[0]!,
          id,
          parts: transformations.length === 0 ? [] : snapshots[0]!.parts,
        }),
      },
      transformations: {
        get: () => set,
        replace: async (next) => {
          set = next;
        },
      },
      breakers: {
        openBreakers: () => ({
          "gpt-6-astra::openai.gpt-6-astra-flex": "2026-09-10T01:00:00.000Z",
        }),
      },
      stats,
      ...stubSources({}),
    });

    const response = await api.handle(new Request("http://localhost/__crabex/api/snapshots"));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ snapshots });
    const index = await api.handle(
      new Request("http://localhost/__crabex/api/snapshots?view=index"),
    );
    expect(await index?.json()).toEqual({
      snapshots: snapshots.map(({ parts, ...item }) => ({
        ...item,
        revision: expect.any(String),
        partCount: parts.length,
        characters: 0,
      })),
    });
    const detail = await api.handle(
      new Request(
        `http://localhost/__crabex/api/snapshots/${encodeURIComponent(snapshots[0]!.id)}`,
      ),
    );
    expect(await detail?.json()).toEqual({ snapshot: snapshots[0] });
    expect(
      (await api.handle(new Request("http://localhost/__crabex/api/snapshots/missing")))?.status,
    ).toBe(404);

    const telemetry = await api.handle(
      new Request("http://localhost/__crabex/api/transformation-telemetry"),
    );
    expect(await telemetry?.json()).toEqual({
      telemetry: [
        {
          transformationId: "rule-1",
          hits: 2,
          misses: 1,
          errors: 0,
          matchCount: 4,
          sources: { local: 3 },
          lastRunAt: "2026-08-15T00:00:00.000Z",
        },
      ],
    });

    const routing = await api.handle(
      new Request("http://localhost/__crabex/api/routing-telemetry"),
    );
    expect(await routing?.json()).toEqual({
      telemetry: [
        {
          action: "routed",
          routeSlug: "kimi-k3",
          count: 3,
          sources: { local: 3 },
          lastSeenAt: "2026-08-15T00:00:00.000Z",
        },
      ],
      breakers: { "gpt-6-astra::openai.gpt-6-astra-flex": "2026-09-10T01:00:00.000Z" },
    });

    const next: TransformationSet = {
      version: 1,
      transformations: [
        {
          id: "rule-1",
          name: "Rule one",
          enabled: true,
          scope: {},
          target: { field: "message_text" },
          operation: { type: "replace_all", find: "before", replacement: "after" },
        },
      ],
    };
    const preview = await api.handle(
      new Request("http://localhost/__crabex/api/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ snapshotId: "session:2", transformations: next.transformations }),
      }),
    );
    expect(preview?.status).toBe(200);
    expect(await preview?.json()).toMatchObject({ snapshot: { id: "session:2" } });

    const update = await api.handle(
      new Request("http://localhost/__crabex/api/transformations", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(next),
      }),
    );
    expect(update?.status).toBe(200);
    expect(set).toEqual(next);

    const reset = await api.handle(
      new Request("http://localhost/__crabex/api/stats/reset", {
        method: "POST",
      }),
    );
    expect(reset?.status).toBe(200);
    const cleared = await api.handle(
      new Request("http://localhost/__crabex/api/transformation-telemetry"),
    );
    expect(await cleared?.json()).toEqual({ telemetry: [] });
  });

  it("returns undefined outside the reserved API surface", async () => {
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({}),
    });

    expect(await api.handle(new Request("http://localhost/backend-api/codex/responses"))).toBe(
      undefined,
    );
  });

  it("manages model routes and reports authorization env status", async () => {
    delete process.env.ACT_TEST_ROUTE_KEY;
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });

    const update = await api.handle(
      new Request("http://localhost/__crabex/api/model-routes", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, routes: routeConfigs }),
      }),
    );
    expect(update?.status).toBe(200);
    expect(sources.currentRoutes()).toEqual(routeConfigs);

    const listed = await api.handle(new Request("http://localhost/__crabex/api/model-routes"));
    expect(await listed?.json()).toEqual({
      version: 1,
      routes: [
        {
          ...routeConfigs[0],
          effective_handoff_class: "native-encrypted",
          handoff_class_options: ["native-encrypted"],
          effective_tool_policy: {
            function: "pass",
            namespace: "pass",
            custom: "pass",
            web_search: "pass",
            tool_search: "pass",
            other: "pass",
          },
          tool_policy_actions: allowedToolActions("responses", "ws"),
          search_broker_eligibility: {
            eligible: false,
            code: "authorization",
            reason: 'Search broker route "kimi-k3" has no usable authorization.',
          },
        },
      ],
      adjustments: [],
      fixture_pins: [],
      native_spawn_slots: {
        limit: 5,
        slugs: null,
        unavailable_reason: "No upstream /models response has been observed yet.",
      },
    });

    delete process.env.ACT_TEST_ROUTE_KEY;
    const missing = await api.handle(
      new Request("http://localhost/__crabex/api/model-routes/env-status"),
    );
    expect(await missing?.json()).toEqual({ env: { ACT_TEST_ROUTE_KEY: false } });

    process.env.ACT_TEST_ROUTE_KEY = "local-api-key";
    try {
      const present = await api.handle(
        new Request("http://localhost/__crabex/api/model-routes/env-status"),
      );
      expect(await present?.json()).toEqual({ env: { ACT_TEST_ROUTE_KEY: true } });
    } finally {
      delete process.env.ACT_TEST_ROUTE_KEY;
    }
  });

  it("reports spawn slots from the observed effective catalog and updates them with the opt-in", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "act-spawn-slots-")), "config.json");
    const proxyConfig = await openProxyConfigStore(path);
    const plaintext: ModelRouteConfig = {
      ...routeConfigs[0]!,
      transport: "http",
      bridge_response_state: "stored",
    };
    const native: ModelRouteConfig = {
      ...routeConfigs[0]!,
      transport: "http",
      handoff_class: "native-encrypted",
      model: { ...routeConfigs[0]!.model, slug: "native-route", priority: 2 },
    };
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({ routes: [plaintext, native] }),
      proxyConfig,
      upstreamCache: {
        get: () => ({
          models: {
            fetchedAt: "2026-09-25T00:00:00Z",
            body: {
              models: [
                {
                  slug: "gpt-5.6-terra",
                  priority: 3,
                  visibility: "list",
                  multi_agent_version: "v2",
                },
              ],
            },
          },
        }),
        observe: async () => {},
      },
    });
    const url = "http://localhost/__crabex/api/model-routes";
    const slots = async () => {
      const response = await api.handle(new Request(url));
      expect(response?.status).toBe(200);
      return (
        (await response!.json()) as {
          native_spawn_slots: { limit: number; slugs: string[] };
        }
      ).native_spawn_slots;
    };
    expect(await slots()).toMatchObject({
      limit: 5,
      slugs: ["kimi-k3", "native-route", "gpt-5.6-terra"],
    });
    await proxyConfig.replace({
      version: 1,
      routed_agents: { enabled: true, prefer_native_spawn_models: true },
    });
    expect(await slots()).toMatchObject({
      limit: 5,
      slugs: ["native-route", "gpt-5.6-terra", "kimi-k3"],
    });
  });

  it("exposes the effective policy for legacy and explicit route settings", async () => {
    const sources = stubSources({
      routes: [{ ...routeConfigs[0]!, allowed_tool_types: ["function"] }],
    });
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });
    const url = "http://localhost/__crabex/api/model-routes";

    const listed = await api.handle(new Request(url));
    const listedBody = (await listed?.json()) as { routes: Record<string, unknown>[] };
    expect(listedBody.routes[0]).toMatchObject({
      allowed_tool_types: ["function"],
      effective_tool_policy: {
        function: "pass",
        namespace: "omit",
        custom: "omit",
        web_search: "omit",
        tool_search: "omit",
        other: "omit",
      },
    });

    const update = await api.handle(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          routes: [{ ...routeConfigs[0], tool_policy: { web_search: "reject" } }],
        }),
      }),
    );
    expect(update?.status).toBe(200);
    const updatedBody = (await update?.json()) as { routes: Record<string, unknown>[] };
    expect(updatedBody.routes[0]).toMatchObject({
      tool_policy: { web_search: "reject" },
      effective_tool_policy: {
        function: "pass",
        namespace: "pass",
        custom: "pass",
        web_search: "reject",
        tool_search: "pass",
        other: "pass",
      },
    });
    expect(sources.currentRoutes()[0]).not.toHaveProperty("effective_tool_policy");
  });

  it("reports broker eligibility from the effective route policy and proxy authorization", async () => {
    const base = routeConfigs[0]!;
    const route = (slug: string, changes: Partial<ModelRouteConfig> = {}): ModelRouteConfig => ({
      ...base,
      model: { ...base.model, slug },
      ...changes,
    });
    const routes = [
      route("eligible"),
      route("legacy-omit", { allowed_tool_types: ["function"] }),
      route("disabled", { enabled: false }),
      route("unauthorized", { authorization_env: "ACT_MISSING_BROKER_TOKEN" }),
      route("anthropic", { api: "anthropic-messages" }),
    ];
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({ routes }),
    });
    const original = process.env.ACT_TEST_ROUTE_KEY;
    const originalMissing = process.env.ACT_MISSING_BROKER_TOKEN;
    process.env.ACT_TEST_ROUTE_KEY = "broker-token";
    delete process.env.ACT_MISSING_BROKER_TOKEN;
    try {
      const response = await api.handle(new Request("http://localhost/__crabex/api/model-routes"));
      expect(response?.status).toBe(200);
      const body = (await response?.json()) as {
        routes: { search_broker_eligibility: { eligible: boolean; code?: string } }[];
      };
      expect(body.routes.map((item) => item.search_broker_eligibility)).toEqual([
        { eligible: true },
        expect.objectContaining({ eligible: false, code: "web_search" }),
        expect.objectContaining({ eligible: false, code: "disabled" }),
        expect.objectContaining({ eligible: false, code: "authorization" }),
        expect.objectContaining({ eligible: false, code: "api" }),
      ]);
    } finally {
      if (original === undefined) delete process.env.ACT_TEST_ROUTE_KEY;
      else process.env.ACT_TEST_ROUTE_KEY = original;
      if (originalMissing === undefined) delete process.env.ACT_MISSING_BROKER_TOKEN;
      else process.env.ACT_MISSING_BROKER_TOKEN = originalMissing;
    }
  });

  it("serves the observed upstream responses cache", async () => {
    const cacheState = {
      models: { fetchedAt: "2026-09-10T00:00:00.000Z", body: { models: [{ slug: "gpt-5.6" }] } },
      configBundle: { fetchedAt: "2026-09-10T00:00:01.000Z", body: { requirements_toml: null } },
    };
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({}),
      upstreamCache: { get: () => cacheState, observe: async () => {} },
    });

    const response = await api.handle(new Request("http://localhost/__crabex/api/upstream-cache"));

    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual(cacheState);
  });

  it("rejects invalid model routes with a validation error", async () => {
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });

    const update = await api.handle(
      new Request("http://localhost/__crabex/api/model-routes", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, routes: [{ model: {} }] }),
      }),
    );
    expect(update?.status).toBe(400);
    expect(await update?.json()).toEqual({
      error: "route[0].authorization_env must be a non-empty string",
    });
    expect(sources.currentRoutes()).toEqual([]);
  });

  it("returns a clear validation error for an unmatched template replacement", async () => {
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });
    const route = {
      ...routeConfigs[0]!,
      model: {
        ...routeConfigs[0]!.model,
        template_slug: "gpt-6-astra",
        template_replacements: [{ find: "old sentence", replace: "new sentence" }],
      },
    };
    const response = await api.handle(
      new Request("http://localhost/__crabex/api/model-routes", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, routes: [route] }),
      }),
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({
      error: 'route[0].model.template_replacements find "old sentence" must match exactly once',
    });
    expect(sources.currentRoutes()).toEqual([]);
  });

  it("rejects a tool policy action before saving a route", async () => {
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });

    const update = await api.handle(
      new Request("http://localhost/__crabex/api/model-routes", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          routes: [{ ...routeConfigs[0], tool_policy: { web_search: "broker" } }],
        }),
      }),
    );

    expect(update?.status).toBe(400);
    expect(await update?.json()).toEqual({
      error:
        'route[0].tool_policy.web_search action "broker" is not implemented for responses routes',
    });
    expect(sources.currentRoutes()).toEqual([]);
  });

  it("manages the config bundle override", async () => {
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });

    const initial = await api.handle(new Request("http://localhost/__crabex/api/config-bundle"));
    expect(await initial?.json()).toEqual({ version: 1, enabled: false, bundle: null });

    const override: ConfigBundleOverride = {
      version: 1,
      enabled: true,
      bundle: { requirements_toml: null },
    };
    const update = await api.handle(
      new Request("http://localhost/__crabex/api/config-bundle", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(override),
      }),
    );
    expect(update?.status).toBe(200);
    expect(sources.currentBundle()).toEqual(override);

    const removed = await api.handle(
      new Request("http://localhost/__crabex/api/config-bundle", {
        method: "DELETE",
      }),
    );
    expect(removed?.status).toBe(200);
    expect(sources.currentBundle()).toEqual({ version: 1, enabled: false, bundle: null });
  });

  it("gates local policy on local_policy_override, which only the config file can change", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crabex-local-policy-"));
    const path = join(directory, "config.json");
    const proxyConfig = await openProxyConfigStore(path);
    const sources = stubSources({
      bundle: { version: 1, enabled: false, bundle: null, workarounds: {} },
    });
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
      proxyConfig,
    });
    const put = (url: string, value: unknown) =>
      api.handle(
        new Request(`http://localhost/__crabex/api/${url}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(value),
        }),
      );
    const local = {
      version: 1,
      enabled: true,
      mode: "replace",
      bundle: { config_toml: { enterprise_managed: [{ id: "a", name: "A", contents: "x = 1" }] } },
    };

    const denied = await put("config-bundle", local);
    expect(denied?.status).toBe(403);
    expect(((await denied!.json()) as { error: string }).error).toContain(path);
    expect(sources.currentBundle().enabled).toBe(false);
    // Workarounds stay editable while local policy is off.
    expect(
      (
        await put("config-bundle", {
          version: 1,
          enabled: false,
          bundle: null,
          workarounds: { cua_repl_browser_access: true },
        })
      )?.status,
    ).toBe(200);

    const toggled = await put("proxy-config", { version: 1, local_policy_override: true });
    expect(toggled?.status).toBe(400);
    expect(proxyConfig.get().local_policy_override).toBe(false);

    await writeFile(path, JSON.stringify({ version: 1, local_policy_override: true }));
    const allowed = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
      proxyConfig: await openProxyConfigStore(path),
    });
    const saved = await allowed.handle(
      new Request("http://localhost/__crabex/api/config-bundle", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(local),
      }),
    );
    expect(saved?.status).toBe(200);
    const effective = (await (
      await allowed.handle(new Request("http://localhost/__crabex/api/config-bundle/effective"))
    )?.json()) as { mode: string; bundle: unknown };
    expect(effective).toMatchObject({ mode: "replace", bundle: local.bundle });
  });

  it("rejects an enabled config bundle override without an object bundle", async () => {
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
    });

    const update = await api.handle(
      new Request("http://localhost/__crabex/api/config-bundle", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: 1, enabled: true, bundle: "not-an-object" }),
      }),
    );
    expect(update?.status).toBe(400);
    expect(await update?.json()).toEqual({
      error: "enabled config bundle override requires a JSON object bundle",
    });
  });

  it("exposes codex config toggle state and applies toggles", async () => {
    const calls: Array<{ key: string; enabled: boolean }> = [];
    const toggle = {
      key: "openai_base_url",
      label: "Responses & models",
      description: "Route Responses traffic through the proxy.",
      managedValue: "http://127.0.0.1:8765/backend-api/codex",
      enabled: true,
    };
    const api = createLocalApi({
      snapshots: {
        list: async () => [],
        preview: async () => undefined,
      },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({}),
      codexConfig: {
        state: async () => ({ path: "/tmp/act-test/config.toml", exists: true, toggles: [] }),
        setEnabled: async (key: string, enabled: boolean) => {
          calls.push({ key, enabled });
          return { path: "/tmp/act-test/config.toml", exists: true, toggles: [toggle] };
        },
      },
    });

    const state = await api.handle(new Request("http://localhost/__crabex/api/codex-config"));
    expect(state?.status).toBe(200);
    expect(await state?.json()).toEqual({
      path: "/tmp/act-test/config.toml",
      exists: true,
      toggles: [],
    });

    const update = await api.handle(
      new Request("http://localhost/__crabex/api/codex-config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "openai_base_url", enabled: true }),
      }),
    );
    expect(update?.status).toBe(200);
    expect(calls).toEqual([{ key: "openai_base_url", enabled: true }]);
    expect(await update?.json()).toMatchObject({ toggles: [toggle] });

    const invalid = await api.handle(
      new Request("http://localhost/__crabex/api/codex-config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "openai_base_url" }),
      }),
    );
    expect(invalid?.status).toBe(400);
  });
});

describe("config bundle editing", () => {
  function apiFor(bundle: ConfigBundleOverride, upstream?: unknown) {
    const sources = stubSources({ bundle });
    return createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
      upstreamCache: {
        get: () =>
          upstream === undefined
            ? {}
            : { configBundle: { fetchedAt: "2026-01-01T00:00:00Z", body: upstream } },
        observe: async () => {
          throw new Error("preview must never fetch");
        },
      },
    });
  }
  it.each(["config_toml", "requirements_toml"])(
    "rejects invalid fragments in %s with actionable 400s",
    async (section) => {
      const api = apiFor({ version: 1, enabled: false, bundle: null });
      const good = { id: "policy", name: "Policy", contents: "enabled = true" };
      for (const [fragments, message] of [
        [[{ ...good, contents: "invalid = [" }], "policy"],
        [[good, good], "duplicate id"],
        [[{ ...good, id: "" }], "non-empty"],
        [[{ ...good, name: 1 }], "strings"],
      ] as const) {
        const response = await api.handle(
          new Request("http://localhost/__crabex/api/config-bundle", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              version: 1,
              enabled: true,
              mode: "merge",
              bundle: { [section]: { enterprise_managed: fragments } },
            }),
          }),
        );
        expect(response?.status).toBe(400);
        const body = (await response?.json()) as { error: string };
        expect(body.error).toContain(section);
        expect(body.error).toContain(message);
      }
    },
  );
  it("previews disabled, legacy replace and merge without upstream calls", async () => {
    const upstream = {
      config_toml: { enterprise_managed: [{ id: "remote", name: "Remote", contents: "" }] },
      extra: true,
    };
    const bundle = {
      config_toml: { enterprise_managed: [{ id: "local", name: "Local", contents: "" }] },
    };
    for (const override of [
      { version: 1 as const, enabled: false, bundle },
      { version: 1 as const, enabled: true, bundle },
      { version: 1 as const, enabled: true, mode: "merge" as const, bundle },
    ]) {
      const response = await apiFor(override, upstream).handle(
        new Request("http://localhost/__crabex/api/config-bundle/effective"),
      );
      expect(await response?.json()).toEqual({
        enabled: override.enabled,
        workaround: { status: "disabled" },
        mode: override.mode ?? "replace",
        upstreamObservedAt: "2026-01-01T00:00:00Z",
        bundle: !override.enabled
          ? upstream
          : override.mode === "merge"
            ? {
                ...upstream,
                config_toml: {
                  enterprise_managed: [
                    ...bundle.config_toml.enterprise_managed,
                    ...upstream.config_toml.enterprise_managed,
                  ],
                },
              }
            : bundle,
      });
    }
    const response = await apiFor({ version: 1, enabled: false, bundle: null }).handle(
      new Request("http://localhost/__crabex/api/config-bundle/effective"),
    );
    expect(await response?.json()).toMatchObject({ bundle: null, upstreamObservedAt: null });
  });
});

it("previews the standalone workaround with cached organisation policy", async () => {
  const sources = stubSources({
    bundle: {
      version: 1,
      enabled: false,
      mode: "replace",
      bundle: { config_toml: { enterprise_managed: [{ id: "ignored", name: "", contents: "" }] } },
      workarounds: { cua_repl_browser_access: true },
    },
  });
  const workaround = generateBrowserWorkaround(browserManifest, "26.1023.50603");
  const remote = { id: "remote", name: "", contents: "" };
  const api = createLocalApi({
    snapshots: { list: async () => [], preview: async () => undefined },
    transformations: { get: () => ({ version: 1, transformations: [] }), replace: async () => {} },
    ...sources,
    browserWorkaround: async () => workaround,
    upstreamCache: {
      get: () => ({
        configBundle: { fetchedAt: "now", body: { config_toml: { enterprise_managed: [remote] } } },
      }),
      observe: async () => {
        throw new Error("preview must not observe");
      },
    },
  });
  const response = await api.handle(
    new Request("http://localhost/__crabex/api/config-bundle/effective"),
  );
  expect(await response?.json()).toEqual({
    mode: "merge",
    enabled: false,
    upstreamObservedAt: "now",
    workaround,
    bundle: { config_toml: { enterprise_managed: [workaround.fragment, remote] } },
  });
});

describe("route sources local API", () => {
  it("rejects route_sources edits through PUT /__crabex/api/proxy-config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-api-route-sources-guard-"));
    const configPath = join(dir, "config.json");
    const proxyConfig = await openProxyConfigStore(configPath);
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
      proxyConfig,
    });

    const response = await api.handle(
      new Request("http://localhost/__crabex/api/proxy-config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          route_sources: [{ id: "injected", command: ["echo", "{}"] }],
        }),
      }),
    );

    expect(response?.status).toBe(400);
    expect(((await response!.json()) as { error: string }).error).toContain(configPath);
    expect(proxyConfig.get().route_sources).toBeUndefined();
  });

  it("exposes route-sources status/refresh and persists enable/priority overrides across refreshes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-api-route-sources-"));
    const modelRoutesPath = join(dir, "model-routes.json");
    const cachePath = join(dir, "route-sources-cache.json");
    const sourcePayloadPath = join(dir, "source-payload.json");

    const sourcePayload = {
      version: 1,
      routes: [
        {
          authorization_env: "SYNCED_API_KEY",
          upstream: "https://gateway.example/v1",
          upstream_model: "synced-alpha",
          model: {
            slug: "synced-alpha",
            template_slug: "gpt-6-astra",
            display_name: "Synced Alpha",
            description: "Synced alpha route",
            priority: 1,
          },
        },
        {
          authorization_env: "SYNCED_API_KEY",
          upstream: "https://gateway.example/v1",
          upstream_model: "synced-beta",
          model: {
            slug: "synced-beta",
            template_slug: "gpt-6-astra",
            display_name: "Synced Beta",
            description: "Synced beta route",
            priority: 2,
          },
        },
      ],
    };
    await writeFile(sourcePayloadPath, JSON.stringify(sourcePayload));

    const modelRoutes = await openModelRouteStore(modelRoutesPath);
    const routeSources = await openRouteSourceManager({
      cachePath,
      sources: [
        {
          id: "catalog-gateway",
          command: [
            process.execPath,
            "-e",
            `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(sourcePayloadPath)}, "utf8"))`,
          ],
          refresh_interval_sec: 0,
        },
        {
          id: "disabled-source",
          command: [process.execPath, "-e", 'process.stdout.write("{}")'],
          enabled: false,
          refresh_interval_sec: 0,
        },
      ],
    });
    const sources = stubSources({});
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...sources,
      modelRoutes,
      routeSources,
    });

    try {
      // Trigger refresh all
      const refreshed = await api.handle(
        new Request("http://localhost/__crabex/api/route-sources/refresh", { method: "POST" }),
      );
      expect(refreshed?.status).toBe(200);
      const refreshedBody = (await refreshed!.json()) as {
        sources: Array<{ id: string; route_count: number; last_error: string | null }>;
      };
      expect(refreshedBody.sources).toMatchObject([
        { id: "catalog-gateway", route_count: 2, last_error: null },
        { id: "disabled-source", route_count: 0, last_error: null },
      ]);

      // GET /__crabex/api/route-sources
      const listedSources = await api.handle(
        new Request("http://localhost/__crabex/api/route-sources"),
      );
      expect(listedSources?.status).toBe(200);
      expect(((await listedSources!.json()) as { sources: unknown[] }).sources).toHaveLength(2);

      // Unknown source returns 404; disabled source returns 400
      expect(
        (
          await api.handle(
            new Request("http://localhost/__crabex/api/route-sources/missing/refresh", {
              method: "POST",
            }),
          )
        )?.status,
      ).toBe(404);
      expect(
        (
          await api.handle(
            new Request("http://localhost/__crabex/api/route-sources/disabled-source/refresh", {
              method: "POST",
            }),
          )
        )?.status,
      ).toBe(400);

      // GET /__crabex/api/model-routes includes source badge info
      const initialRoutes = (await (await api.handle(
        new Request("http://localhost/__crabex/api/model-routes"),
      ))!.json()) as {
        routes: Array<ModelRouteConfig & { source?: string }>;
      };
      expect(initialRoutes.routes.map((r) => [r.model.slug, r.source, r.model.priority])).toEqual([
        ["synced-alpha", "catalog-gateway", 1],
        ["synced-beta", "catalog-gateway", 2],
      ]);

      // env-status includes env vars from synced routes
      const envStatus = (await (await api.handle(
        new Request("http://localhost/__crabex/api/model-routes/env-status"),
      ))!.json()) as { env: Record<string, boolean> };
      expect(Object.hasOwn(envStatus.env, "SYNCED_API_KEY")).toBe(true);

      // Disable synced-alpha and move synced-beta above it via PUT /__crabex/api/model-routes
      const updated = await api.handle(
        new Request("http://localhost/__crabex/api/model-routes", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: 1,
            routes: [
              {
                ...initialRoutes.routes[1]!,
                model: { ...initialRoutes.routes[1]!.model, priority: 1 },
              },
              {
                ...initialRoutes.routes[0]!,
                enabled: false,
                model: { ...initialRoutes.routes[0]!.model, priority: 2 },
              },
            ],
          }),
        }),
      );
      expect(updated?.status).toBe(200);

      // Local model-routes.json stays clean (no synced routes copied into routes[])
      expect(modelRoutes.get()).toEqual({
        routes: [],
        adjustments: [],
        fixture_pins: [],
        source_overrides: {
          "synced-beta": { priority: 1 },
          "synced-alpha": { enabled: false, priority: 2 },
        },
      });

      // Refresh single source again — overrides must persist!
      const singleRefresh = await api.handle(
        new Request("http://localhost/__crabex/api/route-sources/catalog-gateway/refresh", {
          method: "POST",
        }),
      );
      expect(singleRefresh?.status).toBe(200);

      const afterRefresh = (await (await api.handle(
        new Request("http://localhost/__crabex/api/model-routes"),
      ))!.json()) as {
        routes: Array<ModelRouteConfig & { source?: string }>;
      };
      expect(
        afterRefresh.routes.map((r) => [r.model.slug, r.enabled ?? true, r.model.priority]),
      ).toEqual([
        ["synced-beta", true, 1],
        ["synced-alpha", false, 2],
      ]);
    } finally {
      await routeSources.close();
    }
  });

  it("serves and refreshes the dynamic model catalog via /models-fixture endpoints and uses it for template validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "act-local-api-catalog-"));
    const proxyConfig = await openProxyConfigStore(join(dir, "config.json"));
    const modelCatalog = await openModelCatalogStore({
      cachePath: join(dir, "models-catalog-cache.json"),
      url: "https://example.test/models.json",
      now: () => new Date("2026-12-17T15:00:00.000Z"),
      fetch: async () =>
        Response.json({
          models: [
            {
              slug: "gpt-99-new",
              display_name: "GPT 99 New",
              priority: 1,
              visibility: "list",
              model_messages: {
                instructions_template: "Hello NEW_MODEL_MARKER world",
              },
            },
          ],
        }),
    });
    const modelRoutes = await openModelRouteStore(join(dir, "model-routes.json"), undefined, () =>
      modelCatalog.models(),
    );
    const api = createLocalApi({
      snapshots: { list: async () => [], preview: async () => undefined },
      transformations: {
        get: () => ({ version: 1, transformations: [] }),
        replace: async () => {},
      },
      ...stubSources({}),
      proxyConfig,
      modelRoutes,
      modelCatalog,
    });

    try {
      const initial = await api.handle(new Request("http://localhost/__crabex/api/models-fixture"));
      expect(initial?.status).toBe(200);
      const initialBody = (await initial!.json()) as {
        models: Array<{ slug: string }>;
        source: string;
        fetched_at: string | null;
      };
      expect(initialBody.source).toBe("bundled");
      expect(initialBody.fetched_at).toBeNull();
      expect(initialBody.models.some((model) => model.slug === "gpt-99-new")).toBe(false);

      const refreshed = await api.handle(
        new Request("http://localhost/__crabex/api/models-fixture/refresh", { method: "POST" }),
      );
      expect(refreshed?.status).toBe(200);
      const refreshedBody = (await refreshed!.json()) as {
        models: Array<{ slug: string }>;
        source: string;
        fetched_at: string | null;
        last_error: string | null;
      };
      expect(refreshedBody.source).toBe("cached");
      expect(refreshedBody.fetched_at).toBe("2026-12-17T15:00:00.000Z");
      expect(refreshedBody.last_error).toBeNull();
      expect(refreshedBody.models.map((model) => model.slug)).toEqual(["gpt-99-new"]);

      // Route using the newly fetched template slug validates template_replacements against the live catalog
      const saved = await api.handle(
        new Request("http://localhost/__crabex/api/model-routes", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: 1,
            routes: [
              {
                ...routeConfigs[0]!,
                model: {
                  ...routeConfigs[0]!.model,
                  template_slug: "gpt-99-new",
                  template_replacements: [{ find: "NEW_MODEL_MARKER", replace: "CUSTOM" }],
                },
              },
            ],
          }),
        }),
      );
      expect(saved?.status).toBe(200);

      // Editing model_catalog through PUT /__crabex/api/proxy-config is rejected
      const rejected = await api.handle(
        new Request("http://localhost/__crabex/api/proxy-config", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version: 1,
            model_catalog: { url: "https://evil.example/models.json" },
          }),
        }),
      );
      expect(rejected?.status).toBe(400);
      expect(await rejected!.json()).toEqual({
        error: `model_catalog can only be changed by editing ${proxyConfig.path}`,
      });
    } finally {
      await modelCatalog.close();
    }
  });
});
