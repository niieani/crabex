// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  getModelRoutes,
  getRouteSources,
  putModelRoutes,
  refreshRouteSources,
} from "../lib/api.ts";
import type { ModelRouteSet } from "../lib/types.ts";
import { ModelRoutesPage } from "./ModelRoutesPage.tsx";

const defaultRoutes = (): ModelRouteSet => ({
  version: 1,
  routes: ["Astra", "Sol", "Luna"].map((name, index) => ({
    authorization_env: "GATEWAY_KEY",
    upstream: "https://gateway.example/v1",
    effective_handoff_class: name === "Luna" ? "plaintext" : "native-encrypted",
    model: {
      slug: name,
      template_slug: name,
      display_name: name,
      description: name,
      priority: index + 10,
    },
    targets: [{ upstream_model: name + "-flex", attempts: 3 }, { upstream_model: name }],
  })),
  adjustments: [{ slug: "other", overrides: { context_window: 123 } }],
  fixture_pins: ["other"],
  native_spawn_slots: { limit: 5, slugs: ["Astra", "Luna"] },
});

vi.mock("../lib/api.ts", () => ({
  getModelRoutes: vi.fn(),
  getModelRouteEnvStatus: async () => ({ GATEWAY_KEY: true }),
  getProxyConfig: async () => ({
    version: 1,
    appsAuthRelay: true,
    search_broker: {
      route: "gpt-6-luna",
      sources: ["native", "route"],
      native_model: "gpt-6-luna",
    },
    search_broker_native: { eligible: true },
    routed_agents: { enabled: false },
  }),
  patchProxyConfig: vi.fn(),
  getRoutingTelemetry: async () => ({ telemetry: [], breakers: {} }),
  getUpstreamCache: async () => ({}),
  getModelsFixture: async () => ({ models: [] }),
  putModelRoutes: vi.fn(),
  getRouteSources: vi.fn(),
  refreshRouteSources: vi.fn(),
  refreshRouteSource: vi.fn(),
  resetStats: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function setup(options?: {
  routes?: ModelRouteSet;
  sources?: Awaited<ReturnType<typeof getRouteSources>>;
}) {
  vi.mocked(getModelRoutes).mockResolvedValue(options?.routes ?? defaultRoutes());
  vi.mocked(getRouteSources).mockResolvedValue(options?.sources ?? []);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ModelRoutesPage />
    </QueryClientProvider>,
  );
  return client;
}

describe("ModelRoutesPage ordering", () => {
  it("badges native spawn slots and warns when a plaintext route occupies one", async () => {
    setup();
    await screen.findByRole("button", { name: "Move Astra up" });
    expect(screen.getByText("Native spawn slot 1/5")).toBeTruthy();
    expect(screen.getByText("Native spawn slot 2/5")).toBeTruthy();
    expect(
      screen
        .getAllByRole("alert")
        .some((alert) =>
          alert.textContent?.includes("Offered via encrypted tool; will be refused"),
        ),
    ).toBe(true);
  });

  it("saves moves in both directions with matching priorities and preserves route settings", async () => {
    vi.mocked(putModelRoutes).mockImplementation(async (set) => set);
    const client = setup();
    await screen.findByRole("button", { name: "Move Astra up" });
    const before = client.getQueryData<ModelRouteSet>(["model-routes"])!;
    expect(
      (screen.getByRole("button", { name: "Move Astra up" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Move Luna down" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Move Sol up" }));
    await waitFor(() =>
      expect(screen.getAllByRole("heading", { level: 2 })[0]?.textContent).toBe("Sol"),
    );
    const saved = vi.mocked(putModelRoutes).mock.calls[0]![0];
    expect(saved.routes.map((r) => [r.model.slug, r.model.priority])).toEqual([
      ["Sol", 1],
      ["Astra", 2],
      ["Luna", 3],
    ]);
    expect(saved.adjustments).toEqual(before.adjustments);
    expect(saved.fixture_pins).toEqual(before.fixture_pins);
    for (const route of saved.routes) {
      const original = before.routes.find((r) => r.model.slug === route.model.slug)!;
      expect(route).toEqual({
        ...original,
        model: { ...original.model, priority: route.model.priority },
      });
    }
    fireEvent.click(screen.getByRole("button", { name: "Move Sol down" }));
    await waitFor(() =>
      expect(screen.getAllByRole("heading", { level: 2 })[0]?.textContent).toBe("Astra"),
    );
    expect(vi.mocked(putModelRoutes).mock.calls[1]![0].routes.map((r) => r.model.slug)).toEqual([
      "Astra",
      "Sol",
      "Luna",
    ]);
  });

  it("blocks moves while saving and keeps the original order when saving fails", async () => {
    let rejectSave: (error: Error) => void = () => {};
    vi.mocked(putModelRoutes).mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject;
        }),
    );
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "Move Sol up" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Move Luna up" }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    fireEvent.click(screen.getByRole("button", { name: "Move Luna up" }));
    expect(putModelRoutes).toHaveBeenCalledTimes(1);
    rejectSave(new Error("Save failed"));
    await screen.findByText("Save failed");
    expect(screen.getAllByRole("heading", { level: 2 })[0]?.textContent).toBe("Astra");
    expect(
      (screen.getByRole("button", { name: "Move Sol up" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows an unmatched template replacement as a visible warning", async () => {
    vi.mocked(putModelRoutes).mockRejectedValueOnce(
      new Error('route[0].model.template_replacements find "old sentence" must match exactly once'),
    );
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "Move Sol up" }));
    expect((await screen.findByText("Template replacement warning:")).textContent).toContain(
      "Template replacement warning",
    );
  });

  it("displays route sources status, source badges, refresh button, and persists synced route toggles", async () => {
    vi.mocked(putModelRoutes).mockImplementation(async (set) => set);
    const updatedSources = [
      {
        id: "catalog-gateway",
        enabled: true,
        refresh_interval_sec: 3600,
        route_count: 1,
        last_success_at: "2026-12-17T12:00:00.000Z",
        last_attempt_at: "2026-12-17T12:00:00.000Z",
        last_error: null,
        refreshing: false,
      },
    ];
    vi.mocked(refreshRouteSources).mockResolvedValue(updatedSources);

    setup({
      sources: [
        {
          id: "catalog-gateway",
          enabled: true,
          refresh_interval_sec: 3600,
          route_count: 1,
          last_success_at: "2026-12-17T11:00:00.000Z",
          last_attempt_at: "2026-12-17T11:30:00.000Z",
          last_error: "network timeout",
          refreshing: false,
        },
      ],
      routes: {
        version: 1,
        routes: [
          {
            source: "catalog-gateway",
            authorization_env: "GATEWAY_KEY",
            upstream: "https://gateway.example/v1",
            enabled: true,
            model: {
              slug: "synced-model",
              template_slug: "gpt-6-astra",
              display_name: "Synced Model",
              description: "From catalog",
              priority: 1,
            },
          },
        ],
        adjustments: [],
        fixture_pins: [],
      },
    });

    expect(await screen.findByText("source:catalog-gateway")).toBeTruthy();
    expect(screen.getByText("network timeout")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();

    // Toggle synced route disabled
    fireEvent.click(screen.getByRole("button", { name: "Enabled" }));
    await waitFor(() => expect(putModelRoutes).toHaveBeenCalledTimes(1));
    expect(vi.mocked(putModelRoutes).mock.calls[0]![0].routes[0]).toMatchObject({
      source: "catalog-gateway",
      enabled: false,
      model: { slug: "synced-model" },
    });

    // Click Refresh sources button
    fireEvent.click(screen.getByRole("button", { name: "Refresh sources" }));
    await waitFor(() => expect(refreshRouteSources).toHaveBeenCalledTimes(1));
  });
});
