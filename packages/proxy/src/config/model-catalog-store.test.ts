import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { startReverseProxy } from "../proxy/server.ts";
import type { ModelDefinition } from "../routing/model-list.ts";
import { modelRouteFromConfig } from "../routing/model-routes.ts";
import { modelsFixture } from "../routing/models-fixture.ts";
import {
  ModelCatalogDisabledError,
  openModelCatalogStore,
  parseModelCatalogPayload,
} from "./model-catalog-store.ts";

const sampleCatalog = (slugs: string[]): { models: ModelDefinition[] } => ({
  models: slugs.map((slug, index) => ({
    slug,
    display_name: slug,
    priority: index + 1,
    visibility: "list",
  })),
});

describe("parseModelCatalogPayload", () => {
  it("accepts a valid models catalog object", () => {
    const models = parseModelCatalogPayload(sampleCatalog(["gpt-6.3-astra", "gpt-6-luna"]));
    expect(models.map((model) => model.slug)).toEqual(["gpt-6.3-astra", "gpt-6-luna"]);
  });

  it("rejects non-objects, missing/empty models, and entries without non-empty string slugs", () => {
    expect(() => parseModelCatalogPayload(null)).toThrow(/JSON object/);
    expect(() => parseModelCatalogPayload([])).toThrow(/JSON object/);
    expect(() => parseModelCatalogPayload({})).toThrow(/models array/);
    expect(() => parseModelCatalogPayload({ models: "nope" })).toThrow(/models array/);
    expect(() => parseModelCatalogPayload({ models: [] })).toThrow(/not be empty/);
    expect(() => parseModelCatalogPayload({ models: [null] })).toThrow(/models\[0\]/);
    expect(() => parseModelCatalogPayload({ models: [{}] })).toThrow(/models\[0\]/);
    expect(() => parseModelCatalogPayload({ models: [{ slug: "   " }] })).toThrow(/models\[0\]/);
  });
});

describe("openModelCatalogStore", () => {
  it("falls back to the bundled fixture when no disk cache exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    let fetchCalls = 0;

    const store = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      fetch: async () => {
        fetchCalls += 1;
        throw new Error("should not fetch during open");
      },
    });

    expect(fetchCalls).toBe(0);
    expect(store.models()).toEqual(modelsFixture());
    expect(store.status()).toEqual({
      source: "bundled",
      enabled: true,
      url: "https://example.test/models.json",
      model_count: modelsFixture().length,
      fetched_at: null,
      etag: null,
      last_attempt_at: null,
      last_error: null,
      refreshing: false,
    });
  });

  it("fetches, validates, atomically writes with mode 0600, and reloads cached catalog on restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    const fixedNow = new Date("2026-12-17T12:00:00.000Z");

    const store = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      now: () => fixedNow,
      fetch: async (input, init) => {
        expect(input).toBe("https://example.test/models.json");
        expect(new Headers(init?.headers).get("if-none-match")).toBeNull();
        return Response.json(sampleCatalog(["gpt-9-future", "gpt-9-mini"]), {
          status: 200,
          headers: { etag: '"v1"' },
        });
      },
    });

    const status = await store.refresh();
    expect(status).toEqual({
      source: "cached",
      enabled: true,
      url: "https://example.test/models.json",
      model_count: 2,
      fetched_at: "2026-12-17T12:00:00.000Z",
      etag: '"v1"',
      last_attempt_at: "2026-12-17T12:00:00.000Z",
      last_error: null,
      refreshing: false,
    });
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-9-future", "gpt-9-mini"]);

    const fileStat = await stat(cachePath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(cachePath, "utf8")) as Record<string, unknown>;
    expect(saved.version).toBe(1);
    expect(saved.etag).toBe('"v1"');

    // Restarting loads from disk immediately without fetching
    const reloaded = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      fetch: async () => {
        throw new Error("should not fetch on open");
      },
    });
    expect(reloaded.status().source).toBe("cached");
    expect(reloaded.status().etag).toBe('"v1"');
    expect(reloaded.models().map((model) => model.slug)).toEqual(["gpt-9-future", "gpt-9-mini"]);
  });

  it("sends If-None-Match and handles 304 Not Modified without clearing the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    let tick = 0;
    const timestamps = ["2026-12-17T12:00:00.000Z", "2026-12-17T13:00:00.000Z"];
    const seenIfNoneMatch: (string | null)[] = [];

    const store = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      now: () => new Date(timestamps[Math.min(tick, timestamps.length - 1)]!),
      fetch: async (_input, init) => {
        const inm = new Headers(init?.headers).get("if-none-match");
        seenIfNoneMatch.push(inm);
        if (inm === '"v1"') {
          return new Response(null, { status: 304, headers: { etag: '"v1"' } });
        }
        return Response.json(sampleCatalog(["gpt-9-future"]), {
          status: 200,
          headers: { etag: '"v1"' },
        });
      },
    });

    await store.refresh();
    tick = 1;
    const second = await store.refresh();

    expect(seenIfNoneMatch).toEqual([null, '"v1"']);
    expect(second.source).toBe("cached");
    expect(second.fetched_at).toBe("2026-12-17T13:00:00.000Z");
    expect(second.last_error).toBeNull();
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-9-future"]);
  });

  it("drops stale ETag when configured URL changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");

    const first = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/old.json",
      fetch: async () =>
        Response.json(sampleCatalog(["gpt-old"]), { status: 200, headers: { etag: '"old-etag"' } }),
    });
    await first.refresh();

    let observedIfNoneMatch: string | null = "unset";
    const second = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/new.json",
      fetch: async (_input, init) => {
        observedIfNoneMatch = new Headers(init?.headers).get("if-none-match");
        return Response.json(sampleCatalog(["gpt-new"]), {
          status: 200,
          headers: { etag: '"new-etag"' },
        });
      },
    });

    expect(second.status().source).toBe("cached");
    expect(second.status().etag).toBeNull();
    await second.refresh();
    expect(observedIfNoneMatch).toBeNull();
    expect(second.models().map((model) => model.slug)).toEqual(["gpt-new"]);
  });

  it("preserves a valid cache on network errors, non-200 status, invalid JSON, invalid schema, and timeouts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    const responses: (() => Promise<Response>)[] = [
      async () => Response.json(sampleCatalog(["gpt-good"]), { status: 200 }),
      async () => {
        throw new Error("socket hang up");
      },
      async () => new Response("upstream down", { status: 503, statusText: "Service Unavailable" }),
      async () => new Response("{not-json", { status: 200 }),
      async () => Response.json({ models: [{ no_slug: true }] }, { status: 200 }),
    ];

    let index = 0;
    const store = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      timeoutMs: 50,
      fetch: async (_input, init) => {
        const next = responses[index++];
        if (next !== undefined) return next();
        // Final call simulates a hanging request that hits timeout
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
    });

    await store.refresh();
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-good"]);

    const netErr = await store.refresh();
    expect(netErr.source).toBe("cached");
    expect(netErr.last_error).toContain("socket hang up");
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-good"]);

    const httpErr = await store.refresh();
    expect(httpErr.last_error).toContain("HTTP 503");
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-good"]);

    const jsonErr = await store.refresh();
    expect(jsonErr.last_error).toContain("invalid JSON");
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-good"]);

    const schemaErr = await store.refresh();
    expect(schemaErr.last_error).toContain("models[0]");
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-good"]);

    const timeoutErr = await store.refresh();
    expect(timeoutErr.last_error).toContain("timed out");
    expect(store.models().map((model) => model.slug)).toEqual(["gpt-good"]);
  });

  it("ignores corrupted disk cache on startup and falls back to bundled fixture", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    await writeFile(cachePath, "{broken json", "utf8");
    const warnings: string[] = [];

    const store = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      log: (message) => warnings.push(message),
    });

    expect(store.status().source).toBe("bundled");
    expect(store.models()).toEqual(modelsFixture());
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("deduplicates concurrent refreshes and aborts in-flight fetch on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    let fetchCount = 0;
    let aborted = false;

    const store = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      refreshIntervalSec: 3600,
      fetch: async (_input, init) => {
        fetchCount += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      },
    });

    store.start();
    const pending = store.refresh();
    expect(fetchCount).toBe(1);
    await store.close();
    await pending;
    expect(aborted).toBe(true);
  });

  it("does not fetch when disabled and rejects manual refresh with ModelCatalogDisabledError", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    let fetchCalls = 0;

    const store = await openModelCatalogStore({
      cachePath,
      enabled: false,
      url: "https://example.test/models.json",
      fetch: async () => {
        fetchCalls += 1;
        return Response.json(sampleCatalog(["gpt-never"]));
      },
    });

    store.start();
    await expect(store.refresh()).rejects.toBeInstanceOf(ModelCatalogDisabledError);
    expect(fetchCalls).toBe(0);
    await store.close();
  });

  it("serves refreshed catalog models dynamically through startReverseProxy /models", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-model-catalog-proxy-"));
    const cachePath = join(dir, "models-catalog-cache.json");
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          models: [{ slug: "upstream-only", priority: 10, visibility: "list" }],
        });
      },
    });
    const catalog = await openModelCatalogStore({
      cachePath,
      url: "https://example.test/models.json",
      fetch: async () =>
        Response.json({
          models: [
            {
              slug: "gpt-live-template",
              display_name: "GPT Live Template",
              description: "Freshly fetched template",
              priority: 1,
              visibility: "list",
              default_reasoning_level: "medium",
              supported_reasoning_levels: [],
            },
          ],
        }),
    });
    const route = modelRouteFromConfig({
      authorization_env: "TEST_KEY",
      model: {
        slug: "custom-live",
        display_name: "Custom Live",
        description: "Uses live catalog template",
        priority: 1,
        template_slug: "gpt-live-template",
      },
      upstream: "https://api.example.test/v1",
      upstream_model: "custom-live",
    });
    const proxy = await startReverseProxy({
      port: 0,
      upstreamOrigin: upstream.url.origin,
      captureSink: { record: async () => {} },
      modelCatalog: catalog,
      modelRouteSource: {
        get: () => ({ routes: [route], adjustments: [], fixturePins: [] }),
      },
    });

    try {
      // Before refresh, template_slug is not in the bundled fixture -> 502
      const before = await fetch(`${proxy.origin}/backend-api/codex/models`);
      expect(before.status).toBe(502);

      // Refresh catalog at runtime
      await catalog.refresh();

      // Without restarting the proxy, /models now resolves the newly fetched template
      const after = await fetch(`${proxy.origin}/backend-api/codex/models`);
      expect(after.status).toBe(200);
      const body = (await after.json()) as { models: Array<{ slug: string }> };
      expect(body.models.map((model) => model.slug)).toEqual(["custom-live", "upstream-only"]);
    } finally {
      await proxy.close();
      await catalog.close();
      await upstream.stop(true);
    }
  });
});
