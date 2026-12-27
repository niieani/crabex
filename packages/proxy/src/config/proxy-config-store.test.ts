import { SWITCHES_ON } from "./entrance-switches.ts";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { openProxyConfigStore, parseProxyConfig } from "./proxy-config-store.ts";

describe("proxy config", () => {
  it("defaults the relay on and persists an opt-out with change notifications", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "act-proxy-config-")), "config.json");
    const store = await openProxyConfigStore(path);
    expect(store.get()).toEqual({
      version: 1,
      appsAuthRelay: true,
      local_policy_override: false,
      prefer_flex_targets: true,
      search_broker: {
        route: "gpt-6-luna",
        sources: ["native", "route"],
        native_model: "gpt-6-luna",
      },
      routed_agents: { enabled: false, instructions: "", prefer_native_spawn_models: false },
      localhost: SWITCHES_ON,
      shared_login: {
        enabled: false,
        listen: "127.0.0.1:8766",
        refresh: true,
        approved_apps: [],
        ...SWITCHES_ON,
      },
    });
    const observed: boolean[] = [];
    const unsubscribe = store.subscribe(() => observed.push(store.get().appsAuthRelay));
    await store.replace({ version: 1, appsAuthRelay: false });
    expect(observed).toEqual([false]);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      version: 1,
      appsAuthRelay: false,
      local_policy_override: false,
      prefer_flex_targets: true,
      search_broker: {
        route: "gpt-6-luna",
        sources: ["native", "route"],
        native_model: "gpt-6-luna",
      },
      routed_agents: { enabled: false, instructions: "", prefer_native_spawn_models: false },
      localhost: SWITCHES_ON,
      shared_login: {
        enabled: false,
        listen: "127.0.0.1:8766",
        refresh: true,
        approved_apps: [],
        ...SWITCHES_ON,
      },
    });
    expect((await openProxyConfigStore(path)).get().appsAuthRelay).toBe(false);
    unsubscribe();
    await store.replace({ version: 1, appsAuthRelay: true });
    expect(observed).toEqual([false]);
  });

  it("rejects malformed settings and defaults an omitted relay setting on", () => {
    expect(parseProxyConfig({ version: 1 })).toEqual({
      version: 1,
      appsAuthRelay: true,
      local_policy_override: false,
      prefer_flex_targets: true,
      search_broker: {
        route: "gpt-6-luna",
        sources: ["native", "route"],
        native_model: "gpt-6-luna",
      },
      routed_agents: { enabled: false, instructions: "", prefer_native_spawn_models: false },
      localhost: SWITCHES_ON,
      shared_login: {
        enabled: false,
        listen: "127.0.0.1:8766",
        refresh: true,
        approved_apps: [],
        ...SWITCHES_ON,
      },
    });
    expect(() => parseProxyConfig({ version: 1, search_broker: { route: "" } })).toThrow(
      "search_broker.route",
    );
    const broker = (value: unknown) => parseProxyConfig({ version: 1, search_broker: value });
    expect(broker({ route: "search-route" }).search_broker).toEqual({
      route: "search-route",
      sources: ["native", "route"],
      native_model: "gpt-6-luna",
    });
    expect(broker({ sources: ["route", "native"] }).search_broker.sources).toEqual([
      "route",
      "native",
    ]);
    expect(broker({ sources: ["native"] }).search_broker.sources).toEqual(["native"]);
    for (const sources of [[], ["native", "native"], ["other"], "native"])
      expect(() => broker({ sources })).toThrow("search_broker.sources");
    expect(() => broker({ native_model: " " })).toThrow("search_broker.native_model");
    expect(() => broker(null)).toThrow("search_broker");
    expect(() => parseProxyConfig({ version: 1, appsAuthRelay: "false" })).toThrow("boolean");
    expect(() => parseProxyConfig({ version: 1, routed_agents: { enabled: "yes" } })).toThrow(
      "routed_agents.enabled",
    );
    expect(() =>
      parseProxyConfig({
        version: 1,
        routed_agents: { enabled: true, prefer_native_spawn_models: "yes" },
      }),
    ).toThrow("routed_agents.prefer_native_spawn_models");
    expect(
      parseProxyConfig({
        version: 1,
        routed_agents: { enabled: true, prefer_native_spawn_models: true },
      }).routed_agents.prefer_native_spawn_models,
    ).toBe(true);
    expect(() => parseProxyConfig({ version: 2 })).toThrow("version 1");
    expect(
      parseProxyConfig({ version: 1, routed_agents: { enabled: true, instructions: "Use GLM" } })
        .routed_agents.instructions,
    ).toBe("Use GLM");
    expect(() =>
      parseProxyConfig({
        version: 1,
        routed_agents: { enabled: true, instructions: "a".repeat(1201) },
      }),
    ).toThrow("routed_agents");
  });

  it("approves ChatGPT Apps only as listed, and rejects unclear entries", async () => {
    const parse = (approved_apps: unknown) =>
      parseProxyConfig({ version: 1, shared_login: { approved_apps } }).shared_login.approved_apps;
    const listed = [{ id: "connector_a" }, { id: "connector_b", tools: ["b.read"] }];
    expect(parse(listed)).toEqual(listed);
    for (const [invalid, message] of [
      ["connector_a", /must be an array/],
      [["connector_a"], /must be an object/],
      [[{ id: "*" }], /connector id/],
      [[{ id: "connector_a" }, { id: "connector_a" }], /twice/],
      [[{ id: "connector_a", tools: [] }], /at least one tool/],
      [[{ id: "connector_a", tool: ["a.read"] }], /unknown field "tool"/],
    ] as const)
      expect(() => parse(invalid)).toThrow(message);

    const path = join(await mkdtemp(join(tmpdir(), "act-proxy-config-")), "config.json");
    const store = await openProxyConfigStore(path);
    const { shared_login } = store.get();
    await store.replace({ version: 1, shared_login: { ...shared_login, approved_apps: listed } });
    store.get().shared_login.approved_apps.push({ id: "connector_c" });
    expect(store.get().shared_login.approved_apps).toEqual(listed);
    expect((await openProxyConfigStore(path)).get().shared_login.approved_apps).toEqual(listed);
  });

  it("keeps Shared Login off and on loopback unless opted into, and validates it", () => {
    expect(parseProxyConfig({ version: 1 }).shared_login).toEqual({
      approved_apps: [],
      enabled: false,
      listen: "127.0.0.1:8766",
      refresh: true,
      ...SWITCHES_ON,
    });
    expect(
      parseProxyConfig({ version: 1, shared_login: { enabled: true, listen: "0.0.0.0:9000" } })
        .shared_login,
    ).toEqual({
      approved_apps: [],
      enabled: true,
      listen: "0.0.0.0:9000",
      refresh: true,
      ...SWITCHES_ON,
    });
    expect(parseProxyConfig({ version: 1, shared_login: { refresh: false } }).shared_login).toEqual(
      {
        approved_apps: [],
        enabled: false,
        listen: "127.0.0.1:8766",
        refresh: false,
        ...SWITCHES_ON,
      },
    );
    expect(() => parseProxyConfig({ version: 1, shared_login: { refresh: 1 } })).toThrow(
      /shared_login.refresh/,
    );
    expect(() => parseProxyConfig({ version: 1, shared_login: { enabled: "yes" } })).toThrow(
      /shared_login.enabled/,
    );
    expect(() => parseProxyConfig({ version: 1, shared_login: { listen: "nope" } })).toThrow(
      /listen/,
    );
  });

  it("has every switch on for a config from before they existed, and keeps the ones turned off", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "act-config-")), "config.json");
    await writeFile(
      path,
      JSON.stringify({ version: 1, shared_login: { enabled: true, listen: "127.0.0.1:9000" } }),
    );
    const store = await openProxyConfigStore(path);
    expect(store.get().localhost).toEqual(SWITCHES_ON);
    expect(store.get().shared_login).toMatchObject(SWITCHES_ON);

    await store.replace({ ...store.get(), localhost: { ...SWITCHES_ON, routes: false } });
    // An update that does not mention the switches keeps them.
    await store.replace({ version: 1, appsAuthRelay: false });
    const reopened = (await openProxyConfigStore(path)).get();
    expect(reopened.localhost).toEqual({ capture: true, transform: true, routes: false });
    expect(reopened.shared_login).toMatchObject(SWITCHES_ON);

    expect(() => parseProxyConfig({ version: 1, localhost: { capture: "no" } })).toThrow(
      /localhost.capture/,
    );
    expect(() => parseProxyConfig({ version: 1, localhost: [] })).toThrow(/localhost/);
    expect(() => parseProxyConfig({ version: 1, shared_login: { routes: 0 } })).toThrow(
      /shared_login.routes/,
    );
  });

  it("validates route_sources and preserves them across store updates", async () => {
    const parsed = parseProxyConfig({
      version: 1,
      route_sources: [
        {
          id: "catalog.primary-1",
          command: ["my-sync", "--format", "crabex"],
          enabled: true,
          refresh_interval_sec: 1800,
          timeout_ms: 15000,
        },
        {
          id: "manual_only",
          command: ["/usr/local/bin/sync-routes"],
          enabled: false,
          refresh_interval_sec: 0,
        },
      ],
    });
    expect(parsed.route_sources).toEqual([
      {
        id: "catalog.primary-1",
        command: ["my-sync", "--format", "crabex"],
        enabled: true,
        refresh_interval_sec: 1800,
        timeout_ms: 15000,
      },
      {
        id: "manual_only",
        command: ["/usr/local/bin/sync-routes"],
        enabled: false,
        refresh_interval_sec: 0,
      },
    ]);

    expect(() => parseProxyConfig({ version: 1, route_sources: "bad" })).toThrow(
      /route_sources must be an array/,
    );
    expect(() =>
      parseProxyConfig({ version: 1, route_sources: [{ id: "bad id!", command: ["cmd"] }] }),
    ).toThrow(/route_sources\[0\]\.id/);
    expect(() =>
      parseProxyConfig({
        version: 1,
        route_sources: [
          { id: "dup", command: ["cmd"] },
          { id: "dup", command: ["cmd2"] },
        ],
      }),
    ).toThrow(/duplicate route_sources id "dup"/);
    expect(() =>
      parseProxyConfig({ version: 1, route_sources: [{ id: "a", command: [] }] }),
    ).toThrow(/route_sources\[0\]\.command/);
    expect(() =>
      parseProxyConfig({ version: 1, route_sources: [{ id: "a", command: ["  "] }] }),
    ).toThrow(/route_sources\[0\]\.command/);
    expect(() =>
      parseProxyConfig({
        version: 1,
        route_sources: [{ id: "a", command: ["cmd"], enabled: "yes" }],
      }),
    ).toThrow(/route_sources\[0\]\.enabled/);
    expect(() =>
      parseProxyConfig({
        version: 1,
        route_sources: [{ id: "a", command: ["cmd"], refresh_interval_sec: -1 }],
      }),
    ).toThrow(/route_sources\[0\]\.refresh_interval_sec/);
    expect(() =>
      parseProxyConfig({
        version: 1,
        route_sources: [{ id: "a", command: ["cmd"], timeout_ms: 0 }],
      }),
    ).toThrow(/route_sources\[0\]\.timeout_ms/);

    const path = join(await mkdtemp(join(tmpdir(), "act-proxy-config-sources-")), "config.json");
    await Bun.write(
      path,
      JSON.stringify({
        version: 1,
        route_sources: [{ id: "gateway", command: ["sync-cli"] }],
      }),
    );
    const store = await openProxyConfigStore(path);
    const snapshot = store.get();
    snapshot.route_sources![0]!.command.push("--mutated");
    expect(store.get().route_sources![0]!.command).toEqual(["sync-cli"]);

    await store.replace({ version: 1, appsAuthRelay: false });
    expect(store.get().route_sources).toEqual([{ id: "gateway", command: ["sync-cli"] }]);
    expect(JSON.parse(await readFile(path, "utf8")).route_sources).toEqual([
      { id: "gateway", command: ["sync-cli"] },
    ]);
  });

  it("validates model_catalog and preserves it across store updates", async () => {
    const parsed = parseProxyConfig({
      version: 1,
      model_catalog: {
        enabled: true,
        url: "https://example.test/models.json",
        refresh_interval_sec: 3600,
        timeout_ms: 5000,
      },
    });
    expect(parsed.model_catalog).toEqual({
      enabled: true,
      url: "https://example.test/models.json",
      refresh_interval_sec: 3600,
      timeout_ms: 5000,
    });

    expect(() => parseProxyConfig({ version: 1, model_catalog: "bad" })).toThrow(
      /model_catalog must be an object/,
    );
    expect(() => parseProxyConfig({ version: 1, model_catalog: { enabled: "yes" } })).toThrow(
      /model_catalog\.enabled/,
    );
    expect(() =>
      parseProxyConfig({ version: 1, model_catalog: { url: "file:///etc/passwd" } }),
    ).toThrow(/model_catalog\.url/);
    expect(() =>
      parseProxyConfig({ version: 1, model_catalog: { refresh_interval_sec: -1 } }),
    ).toThrow(/model_catalog\.refresh_interval_sec/);
    expect(() => parseProxyConfig({ version: 1, model_catalog: { timeout_ms: 0 } })).toThrow(
      /model_catalog\.timeout_ms/,
    );

    const path = join(await mkdtemp(join(tmpdir(), "act-proxy-config-catalog-")), "config.json");
    await Bun.write(
      path,
      JSON.stringify({
        version: 1,
        model_catalog: { enabled: false, url: "https://example.test/catalog.json" },
      }),
    );
    const store = await openProxyConfigStore(path);
    await store.replace({ version: 1, appsAuthRelay: false });
    expect(store.get().model_catalog).toEqual({
      enabled: false,
      url: "https://example.test/catalog.json",
    });
    expect(JSON.parse(await readFile(path, "utf8")).model_catalog).toEqual({
      enabled: false,
      url: "https://example.test/catalog.json",
    });
  });
});
