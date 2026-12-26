// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { TransformationsPage } from "./TransformationsPage.tsx";

const mocks = vi.hoisted(() => ({ put: vi.fn(async (set: unknown) => set) }));
vi.mock("../lib/api.ts", () => ({
  getTransformations: async () => ({
    version: 1,
    transformations: [
      {
        id: "multiline",
        name: "Multiline rule",
        enabled: true,
        scope: {},
        target: { field: "message_text" },
        operation: { type: "replace_all", find: "first line\nsecond line", replacement: "short" },
      },
      {
        id: "targeted",
        name: "Targeted rule",
        enabled: true,
        scope: { sources: ["client-key:retired"], models: ["gpt-example"] },
        target: { field: "message_text" },
        operation: { type: "delete_part" },
      },
    ],
  }),
  getTransformationTelemetry: async () => [],
  putTransformations: mocks.put,
  getSharedLogin: async () => ({ keys: [{ name: "sandbox" }] }),
  getProxyConfig: async () => ({
    localhost: { capture: true, transform: true, routes: true },
    shared_login: { capture: true, transform: false, routes: true },
  }),
}));

afterEach(cleanup);

describe("TransformationsPage", () => {
  it("preserves newlines in the displayed find text", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <TransformationsPage />
      </QueryClientProvider>,
    );

    await screen.findByText("Multiline rule");
    const preview = container.querySelector("pre");

    expect(preview?.textContent).toBe("first line\nsecond line");
    expect(preview?.className).toContain("whitespace-pre-wrap");
    expect(preview?.className).not.toContain("truncate");
  });

  it("shows and edits which sources a rule applies to, including a revoked key", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <TransformationsPage />
      </QueryClientProvider>,
    );
    expect((await screen.findByRole("status")).textContent).toContain(
      "Transform is off for Shared Login",
    );
    expect(await screen.findByText("Client Key retired")).toBeTruthy();
    expect(await screen.findByText("(no active key)")).toBeTruthy();
    expect(container.textContent).toContain("Applies to: All traffic");

    await user.click(screen.getByRole("button", { name: "Change source of Targeted rule" }));
    expect(screen.getByRole("checkbox", { name: /retired/ })).toHaveProperty("checked", true);
    await user.click(screen.getByRole("checkbox", { name: /retired/ }));
    expect(screen.getByRole("button", { name: "Save source" })).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("checkbox", { name: "Client Key sandbox" }));
    await user.click(screen.getByRole("checkbox", { name: "Local" }));
    await user.click(screen.getByRole("button", { name: "Save source" }));
    const saved = () =>
      (mocks.put.mock.lastCall![0] as { transformations: Array<{ scope: unknown }> })
        .transformations[1]?.scope;
    expect(saved()).toEqual({ sources: ["client-key:sandbox", "local"], models: ["gpt-example"] });

    await user.click(await screen.findByRole("button", { name: "Change source of Targeted rule" }));
    await user.selectOptions(
      screen.getAllByRole("combobox", { name: "Source" })[0]!,
      "All traffic",
    );
    await user.click(screen.getByRole("button", { name: "Save source" }));
    expect(saved()).toEqual({ models: ["gpt-example"] });
  });
});
