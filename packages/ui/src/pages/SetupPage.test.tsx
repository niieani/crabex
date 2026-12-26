// @vitest-environment jsdom
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { renderWithClient } from "../test/render-with-client.tsx";
import { SetupPage } from "./SetupPage.tsx";

const mocks = vi.hoisted(() => ({ patch: vi.fn() }));
const on = { capture: true, transform: true, routes: true };
const config = { path: "config.json", allowAppsAuthRelay: true, localhost: on, shared_login: on };

vi.mock("../lib/api.ts", () => ({
  getCodexConfig: async () => ({ path: "config.toml", exists: true, toggles: [] }),
  getProxyConfig: async () => config,
  putCodexConfig: vi.fn(),
  putProxyConfig: vi.fn(),
  patchProxyConfig: mocks.patch,
  getTlsStatus: async () => ({ enabled: false }),
  getSharedLogin: () => new Promise(() => {}),
  putSharedLogin: vi.fn(),
  createClientKey: vi.fn(),
  revokeClientKey: vi.fn(),
}));
afterEach(cleanup);

it("switches capture, transform and routes for localhost", async () => {
  const user = userEvent.setup();
  mocks.patch.mockImplementation(async (update: { localhost: Partial<typeof on> }) => ({
    ...config,
    localhost: { ...on, ...update.localhost },
  }));
  renderWithClient(<SetupPage />);
  for (const name of ["Capture", "Transform", "Routes"]) {
    const toggle = await screen.findByRole("switch", { name: `${name} for localhost` });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await user.click(toggle);
    expect(mocks.patch.mock.lastCall?.[0]).toEqual({ localhost: { [name.toLowerCase()]: false } });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  }
});
