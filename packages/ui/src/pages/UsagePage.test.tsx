// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { renderWithClient } from "../test/render-with-client.tsx";
import { UsagePage } from "./UsagePage.tsx";

const entry = (source: unknown, responses: number) => ({
  source,
  model: "gpt-example",
  responses,
  inputTokens: 10,
  cachedTokens: 0,
  outputTokens: 5,
  reasoningTokens: 0,
});
vi.mock("../lib/api.ts", () => ({
  getUsage: async () => ({
    days: {
      [new Date().toISOString().slice(0, 10)]: {
        "gpt-example": entry({ kind: "local" }, 3),
        'client-key:"sandbox":gpt-example': entry(
          { kind: "client-key", id: "key-1", name: "sandbox" },
          4,
        ),
      },
    },
  }),
  getModelRoutes: async () => ({ version: 1, routes: [] }),
  getSharedLogin: async () => ({ keys: [] }),
}));
afterEach(cleanup);

it("splits each model's usage by source, and filters by it", async () => {
  const user = userEvent.setup();
  renderWithClient(<UsagePage />);
  expect(await screen.findByText("Client Key sandbox 4 · Local 3")).toBeTruthy();
  expect(screen.getByText("7 resp")).toBeTruthy();
  await user.selectOptions(screen.getByRole("combobox", { name: "Filter source" }), "Local");
  expect(screen.getByText("Local 3")).toBeTruthy();
  expect(screen.getByText("3 resp")).toBeTruthy();
});
