// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { LiveRequestsPage } from "./LiveRequestsPage.tsx";

vi.mock("../lib/api.ts", () => ({
  getLiveRequests: async () => ({
    active: [],
    recent: [
      {
        id: "request-2",
        source: { kind: "client-key", id: "key-1", name: "<b>sandbox</b>" },
        startedAt: "2026-09-23T00:00:00.000Z",
        updatedAt: "2026-09-23T00:00:01.000Z",
        completedAt: "2026-09-23T00:00:01.000Z",
        state: "failed",
        transport: "websocket",
        requestedModel: "<img src=x onerror=alert(1)>",
        upstream: "https://upstream.example/v1",
        detail: "<script>alert(1)</script>",
        events: [],
      },
      {
        id: "request-1",
        source: { kind: "local" },
        startedAt: "2026-09-23T00:00:00.000Z",
        updatedAt: "2026-09-23T00:00:01.000Z",
        completedAt: "2026-09-23T00:00:01.000Z",
        state: "failed",
        transport: "http",
        requestedModel: "anthropic.claude-haiku-4-5",
        routeSlug: "anthropic.claude-haiku-4-5",
        upstream: "https://gateway.example/v1",
        status: 422,
        detail: "Unreadable encrypted_content in agent_message; enable routed_agents",
        brokerUsage: {
          served: { "Native login (gpt-6-luna)": 1 },
          calls: 1,
          inputTokens: 120,
          outputTokens: 45,
          errors: 1,
        },
        events: [
          { at: "2026-09-23T00:00:00.000Z", state: "routing" },
          {
            at: "2026-09-23T00:00:00.500Z",
            state: "streaming",
            detail: "Omitted tool types: namespace, other",
          },
          { at: "2026-09-23T00:00:01.000Z", state: "failed", status: 422 },
        ],
      },
    ],
  }),
}));

afterEach(cleanup);

it("shows omitted tools, a refusal error, and broker usage in the live inspector", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <LiveRequestsPage />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Omitted tool types: namespace, other")).toBeTruthy();
  expect(screen.getByText(/Unreadable encrypted_content/).getAttribute("role")).toBe("alert");
  expect(screen.getByText(/Native login \(gpt-6-luna\) ×1/).textContent).toContain(
    "120 in / 45 out",
  );
});

it("names each request's source and shows client-chosen text only as text", async () => {
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <LiveRequestsPage />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Client Key <b>sandbox</b>", { selector: "span" })).toBeTruthy();
  expect(screen.getByText("Local", { selector: "span" })).toBeTruthy();
  expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
  expect(screen.getByText("<script>alert(1)</script>")).toBeTruthy();
  expect(container.querySelector("img, script, b")).toBeNull();
});

it("filters requests by source", async () => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <LiveRequestsPage />
    </QueryClientProvider>,
  );
  const filter = await screen.findByRole("combobox", { name: "Filter source" });
  const models = () =>
    screen.queryAllByRole("heading", { level: 2 }).map((item) => item.textContent);
  await user.selectOptions(filter, "Local");
  expect(models()).toEqual(["Recently finished", "anthropic.claude-haiku-4-5"]);
  await user.selectOptions(filter, "All Shared Login");
  expect(models()).toEqual(["Recently finished", "<img src=x onerror=alert(1)>"]);
  await user.selectOptions(filter, "client-key:<b>sandbox</b>");
  expect(models()).toHaveLength(2);
});
