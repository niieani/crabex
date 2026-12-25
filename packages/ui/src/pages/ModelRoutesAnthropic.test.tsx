// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { putModelRoutes } from "../lib/api.ts";
import { ModelRoutesPage } from "./ModelRoutesPage.tsx";
vi.mock("../lib/api.ts", () => ({
  getModelRoutes: async () => ({ version: 1, routes: [], adjustments: [], fixture_pins: [] }),
  getModelRouteEnvStatus: async () => ({}),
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
  putModelRoutes: vi.fn(async (set) => set),
  getRouteSources: async () => [],
  refreshRouteSources: vi.fn(async () => []),
  refreshRouteSource: vi.fn(),
  resetStats: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("creates an Anthropic route with HTTP and selected thinking/output limits", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ModelRoutesPage />
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "Add route" });
  fireEvent.change(screen.getByLabelText("Upstream API"), {
    target: { value: "anthropic-messages" },
  });
  for (const [label, value] of Object.entries({
    Slug: "claude",
    "Template slug": "gpt-6-astra",
    "Display name": "Claude",
    Description: "Claude route",
    "Authorization env": "TOKEN",
    "Upstream base URL": "https://gateway.example/anthropic",
    "Upstream model": "anthropic.claude-sonnet-5",
    "Maximum output tokens": "64000",
    Thinking: "adaptive",
  })) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(putModelRoutes).toHaveBeenCalled());
  expect(vi.mocked(putModelRoutes).mock.calls[0]![0].routes[0]).toMatchObject({
    api: "anthropic-messages",
    transport: "http",
    anthropic: { thinking: "adaptive", max_tokens: 64000 },
    upstream_model: "anthropic.claude-sonnet-5",
  });
});

it("creates a Gemini route with HTTP and selected thinking/output limits", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ModelRoutesPage />
    </QueryClientProvider>,
  );
  await screen.findByRole("button", { name: "Add route" });
  fireEvent.change(screen.getByLabelText("Upstream API"), {
    target: { value: "gemini" },
  });
  for (const [label, value] of Object.entries({
    Slug: "gemini-4-neon",
    "Template slug": "gpt-6-astra",
    "Display name": "Gemini 4 Neon",
    Description: "Gemini route",
    "Authorization env": "GEMINI_TOKEN",
    "Upstream base URL": "https://gateway.example/gemini",
    "Upstream model": "gemini-4-neon",
    "Maximum output tokens": "65536",
    Thinking: "level",
  })) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole("button", { name: "Add route" }));
  await waitFor(() => expect(putModelRoutes).toHaveBeenCalled());
  expect(vi.mocked(putModelRoutes).mock.calls[0]![0].routes[0]).toMatchObject({
    api: "gemini",
    transport: "http",
    gemini: { thinking: "level", max_tokens: 65536 },
    upstream_model: "gemini-4-neon",
  });
});
