import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vite-plus/test";

import type { ModelRouteConfig, ModelRouteSetData } from "../routing/model-routes.ts";
import {
  openRouteSourceManager,
  resolveEffectiveModelRouteSet,
  RouteSourceDisabledError,
  RouteSourceNotFoundError,
  splitLocalModelRouteUpdate,
  type RouteSourceSnapshot,
} from "./route-source-manager.ts";

function makeRoute(
  slug: string,
  priority: number,
  overrides: Partial<ModelRouteConfig> = {},
): ModelRouteConfig {
  return {
    authorization_env: "GATEWAY_KEY",
    upstream: "https://gateway.example/v1",
    upstream_model: slug,
    ...overrides,
    model: {
      slug,
      template_slug: "gpt-6-astra",
      display_name: slug,
      description: `Route ${slug}`,
      priority,
      ...overrides.model,
    },
  };
}

function bunEvalCommand(code: string): string[] {
  return [process.execPath, "-e", code];
}

describe("route source manager", () => {
  it("executes commands, persists 0600 disk cache, and serves cached routes on restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-route-sources-"));
    const cachePath = join(dir, "route-sources-cache.json");
    const payload = {
      version: 1,
      routes: [makeRoute("synced-a", 1), makeRoute("synced-b", 2)],
      adjustments: [{ slug: "gpt-6-astra", overrides: { context_window: 500_000 } }],
      fixture_pins: ["gpt-6-astra"],
    };

    const manager = await openRouteSourceManager({
      cachePath,
      sources: [
        {
          id: "catalog-primary",
          command: bunEvalCommand(
            `process.stdout.write(${JSON.stringify(JSON.stringify(payload))})`,
          ),
          refresh_interval_sec: 0,
        },
      ],
    });

    const statuses = await manager.refreshAll();
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      id: "catalog-primary",
      enabled: true,
      refresh_interval_sec: 0,
      route_count: 2,
      last_error: null,
      refreshing: false,
    });
    expect(statuses[0]!.last_success_at).not.toBeNull();
    expect(statuses[0]!.last_attempt_at).not.toBeNull();
    expect(manager.snapshots()[0]!.data.routes.map((r) => r.model.slug)).toEqual([
      "synced-a",
      "synced-b",
    ]);

    const cacheStat = await stat(cachePath);
    expect(cacheStat.mode & 0o777).toBe(0o600);
    await manager.close();

    // Restart with a failing command: cached routes must be available immediately and preserved!
    const offlineManager = await openRouteSourceManager({
      cachePath,
      sources: [
        {
          id: "catalog-primary",
          command: bunEvalCommand('process.stderr.write("offline\\n"); process.exit(2);'),
          refresh_interval_sec: 0,
        },
      ],
    });

    expect(offlineManager.snapshots()[0]!.data.routes.map((r) => r.model.slug)).toEqual([
      "synced-a",
      "synced-b",
    ]);
    const previousSuccess = offlineManager.statuses()[0]!.last_success_at;
    expect(previousSuccess).not.toBeNull();

    const failedStatus = await offlineManager.refresh("catalog-primary");
    expect(failedStatus.last_error).toContain("exited with code 2");
    expect(failedStatus.last_error).toContain("offline");
    expect(failedStatus.last_success_at).toBe(previousSuccess);
    expect(failedStatus.route_count).toBe(2);
    expect(offlineManager.snapshots()[0]!.data.routes.map((r) => r.model.slug)).toEqual([
      "synced-a",
      "synced-b",
    ]);
    await offlineManager.close();
  });

  it("handles timeout, invalid JSON, duplicate slugs, and oversized stdout without losing cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-route-sources-err-"));
    const cachePath = join(dir, "route-sources-cache.json");
    const valid = { version: 1, routes: [makeRoute("cached-ok", 1)] };
    await writeFile(
      cachePath,
      JSON.stringify({
        version: 1,
        sources: {
          slow: { id: "slow", fetched_at: "2026-01-01T00:00:00.000Z", data: valid },
          badjson: { id: "badjson", fetched_at: "2026-01-01T00:00:00.000Z", data: valid },
          dup: { id: "dup", fetched_at: "2026-01-01T00:00:00.000Z", data: valid },
          huge: { id: "huge", fetched_at: "2026-01-01T00:00:00.000Z", data: valid },
        },
      }),
    );

    const manager = await openRouteSourceManager({
      cachePath,
      maxStdoutBytes: 512,
      sources: [
        {
          id: "slow",
          command: bunEvalCommand("setTimeout(() => {}, 5000)"),
          timeout_ms: 80,
          refresh_interval_sec: 0,
        },
        {
          id: "badjson",
          command: bunEvalCommand('process.stdout.write("not-json")'),
          refresh_interval_sec: 0,
        },
        {
          id: "dup",
          command: bunEvalCommand(
            `process.stdout.write(${JSON.stringify(
              JSON.stringify({
                version: 1,
                routes: [makeRoute("same", 1), makeRoute("same", 2)],
              }),
            )})`,
          ),
          refresh_interval_sec: 0,
        },
        {
          id: "huge",
          command: bunEvalCommand('process.stdout.write("x".repeat(2048))'),
          refresh_interval_sec: 0,
        },
      ],
    });

    const statuses = await manager.refreshAll();
    const byId = Object.fromEntries(statuses.map((s) => [s.id, s]));
    expect(byId.slow!.last_error).toContain("timed out");
    expect(byId.badjson!.last_error).toContain("invalid JSON");
    expect(byId.dup!.last_error).toContain('duplicate route slug "same"');
    expect(byId.huge!.last_error).toContain("exceeded maximum size");

    for (const id of ["slow", "badjson", "dup", "huge"]) {
      expect(byId[id]!.last_success_at).toBe("2026-01-01T00:00:00.000Z");
      expect(byId[id]!.route_count).toBe(1);
    }
    await manager.close();
  });

  it("handles disabled and unknown sources cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-route-sources-disabled-"));
    const cachePath = join(dir, "route-sources-cache.json");
    const markerPath = join(dir, "ran.txt");

    const manager = await openRouteSourceManager({
      cachePath,
      sources: [
        {
          id: "off",
          command: bunEvalCommand(
            `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "1")`,
          ),
          enabled: false,
          refresh_interval_sec: 0,
        },
      ],
    });

    await manager.refreshAll();
    expect(manager.snapshots()).toEqual([]);
    await expect(readFile(markerPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(manager.refresh("off")).rejects.toBeInstanceOf(RouteSourceDisabledError);
    await expect(manager.refresh("missing")).rejects.toBeInstanceOf(RouteSourceNotFoundError);
    await manager.close();
  });

  it("runs periodic refresh and stops timers cleanly on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-route-sources-periodic-"));
    const cachePath = join(dir, "route-sources-cache.json");
    const counterPath = join(dir, "count.txt");
    const payload = JSON.stringify({ version: 1, routes: [makeRoute("periodic-a", 1)] });

    const manager = await openRouteSourceManager({
      cachePath,
      sources: [
        {
          id: "periodic",
          command: bunEvalCommand(
            `const fs = require("node:fs");
             const p = ${JSON.stringify(counterPath)};
             const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) + 1 : 1;
             fs.writeFileSync(p, String(n));
             process.stdout.write(${JSON.stringify(payload)});`,
          ),
          refresh_interval_sec: 0.08,
        },
      ],
    });

    manager.start();
    await new Promise((resolve) => setTimeout(resolve, 260));
    await manager.close();

    const countAtClose = Number(await readFile(counterPath, "utf8"));
    expect(countAtClose).toBeGreaterThanOrEqual(2);

    await new Promise((resolve) => setTimeout(resolve, 200));
    const countAfterWait = Number(await readFile(counterPath, "utf8"));
    expect(countAfterWait).toBe(countAtClose);
  });
});

describe("effective route resolution and non-destructive split", () => {
  it("applies precedence: local route > source override > earlier source > later source, ordered by priority", () => {
    const local: ModelRouteSetData = {
      routes: [makeRoute("shared-local", 2, { upstream: "https://local.example/v1" })],
      adjustments: [{ slug: "gpt-6-astra", overrides: { context_window: 111 } }],
      fixture_pins: ["local-pin"],
      source_overrides: {
        "from-source-a": { enabled: false, priority: 5 },
        "from-source-b": { priority: 1 },
      },
    };
    const snapshots = [
      {
        sourceId: "source-a",
        fetchedAt: "2026-01-01T00:00:00.000Z",
        data: {
          routes: [
            makeRoute("shared-local", 1, { upstream: "https://source-a.example/v1" }),
            makeRoute("from-source-a", 1, { upstream: "https://source-a.example/v1" }),
            makeRoute("collision", 3, { upstream: "https://source-a.example/v1" }),
          ],
          adjustments: [
            { slug: "gpt-6-astra", overrides: { context_window: 222 } },
            { slug: "gpt-6-sol", overrides: { context_window: 333 } },
          ],
          fixture_pins: ["source-a-pin"],
        },
      },
      {
        sourceId: "source-b",
        fetchedAt: "2026-01-01T00:00:00.000Z",
        data: {
          routes: [
            makeRoute("collision", 1, { upstream: "https://source-b.example/v1" }),
            makeRoute("from-source-b", 10, { upstream: "https://source-b.example/v1" }),
          ],
          adjustments: [],
          fixture_pins: ["source-b-pin"],
        },
      },
    ];

    const effective = resolveEffectiveModelRouteSet(local, snapshots);
    expect(
      effective.routes.map((r) => ({
        slug: r.model.slug,
        priority: r.model.priority,
        enabled: r.enabled ?? true,
        source: r.source,
        upstream: r.upstream,
      })),
    ).toEqual([
      {
        slug: "from-source-b",
        priority: 1,
        enabled: true,
        source: "source-b",
        upstream: "https://source-b.example/v1",
      },
      {
        slug: "shared-local",
        priority: 2,
        enabled: true,
        source: undefined,
        upstream: "https://local.example/v1",
      },
      {
        slug: "collision",
        priority: 3,
        enabled: true,
        source: "source-a",
        upstream: "https://source-a.example/v1",
      },
      {
        slug: "from-source-a",
        priority: 5,
        enabled: false,
        source: "source-a",
        upstream: "https://source-a.example/v1",
      },
    ]);
    expect(effective.adjustments).toEqual([
      { slug: "gpt-6-astra", overrides: { context_window: 111 } },
      { slug: "gpt-6-sol", overrides: { context_window: 333 } },
    ]);
    expect(effective.fixture_pins).toEqual(["local-pin", "source-a-pin", "source-b-pin"]);
  });

  it("splits UI PUT updates into clean local routes and source_overrides without leaking synced routes", () => {
    const snapshots = [
      {
        sourceId: "catalog",
        fetchedAt: "2026-01-01T00:00:00.000Z",
        data: {
          routes: [makeRoute("synced-1", 1), makeRoute("synced-2", 2)],
          adjustments: [{ slug: "gpt-6-sol", overrides: { context_window: 333 } }],
          fixture_pins: ["source-pin"],
        },
      },
    ];
    const currentLocal: ModelRouteSetData = {
      routes: [makeRoute("local-1", 3)],
      adjustments: [],
      fixture_pins: [],
    };

    const nextLocal = splitLocalModelRouteUpdate(
      {
        version: 1,
        routes: [
          { ...makeRoute("synced-2", 1), source: "catalog", enabled: false },
          makeRoute("local-1", 2),
          { ...makeRoute("synced-1", 3), source: "catalog", enabled: true },
        ],
        adjustments: [{ slug: "gpt-6-sol", overrides: { context_window: 333 } }],
        fixture_pins: ["source-pin"],
      },
      currentLocal,
      snapshots,
    );

    expect(nextLocal).toEqual({
      routes: [makeRoute("local-1", 2)],
      adjustments: [],
      fixture_pins: [],
      source_overrides: {
        "synced-2": { enabled: false, priority: 1 },
        "synced-1": { priority: 3 },
      },
    });
  });

  it("persists and reapplies target order and per-target toggles in source_overrides", () => {
    const tieredRoute: ModelRouteConfig = {
      authorization_env: "TEST_KEY",
      upstream: "https://gateway.example/openai/v1",
      transport: "http",
      targets: [
        { kind: "native", when_advertised: true, label: "Enterprise" },
        { upstream_model: "openai.gpt-6.2-sol-flex", attempts: 3, label: "Flex" },
        { upstream_model: "openai.gpt-6.2-sol", attempts: 1, label: "Standard" },
      ],
      model: {
        slug: "gpt-6.2-sol",
        display_name: "GPT-6.2 Sol",
        description: "Tiered Sol",
        priority: 1,
        template_slug: "gpt-6.2-sol",
      },
    };
    const snapshots: RouteSourceSnapshot[] = [
      {
        sourceId: "catalog",
        fetchedAt: "2026-12-17T00:00:00.000Z",
        data: { routes: [tieredRoute], adjustments: [], fixture_pins: [] },
      },
    ];
    const currentLocal: ModelRouteSetData = { routes: [], adjustments: [], fixture_pins: [] };

    // User reorders Flex first and disables Native
    const nextLocal = splitLocalModelRouteUpdate(
      {
        version: 1,
        routes: [
          {
            ...tieredRoute,
            source: "catalog",
            targets: [
              {
                upstream_model: "openai.gpt-6.2-sol-flex",
                attempts: 3,
                enabled: true,
                label: "Flex",
              },
              {
                upstream_model: "openai.gpt-6.2-sol",
                attempts: 1,
                enabled: true,
                label: "Standard",
              },
              { kind: "native", when_advertised: true, enabled: false, label: "Enterprise" },
            ],
          },
        ],
      },
      currentLocal,
      snapshots,
    );

    expect(nextLocal.source_overrides).toEqual({
      "gpt-6.2-sol": {
        targets: [
          { id: "openai.gpt-6.2-sol-flex", enabled: true },
          { id: "openai.gpt-6.2-sol", enabled: true },
          { id: "native", enabled: false },
        ],
      },
    });

    const effective = resolveEffectiveModelRouteSet(nextLocal, snapshots);
    expect(
      effective.routes[0]?.targets?.map((t) => [
        t.kind ?? "upstream",
        t.upstream_model,
        t.enabled ?? true,
      ]),
    ).toEqual([
      ["upstream", "openai.gpt-6.2-sol-flex", true],
      ["upstream", "openai.gpt-6.2-sol", true],
      ["native", undefined, false],
    ]);
  });
});
