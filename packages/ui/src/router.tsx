import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";

import { AppShell } from "./app/AppShell.tsx";
import { CatalogPage } from "./pages/CatalogPage.tsx";
import { ConfigBundlePage } from "./pages/ConfigBundlePage.tsx";
import { ModelRoutesPage } from "./pages/ModelRoutesPage.tsx";
import { LiveRequestsPage } from "./pages/LiveRequestsPage.tsx";
import { SetupPage } from "./pages/SetupPage.tsx";
import { TransformationsPage } from "./pages/TransformationsPage.tsx";
import { UsagePage } from "./pages/UsagePage.tsx";

const rootRoute = createRootRoute({ component: AppShell });
const catalogRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): { capture?: string } => ({
    capture: typeof search.capture === "string" ? search.capture : undefined,
  }),
  component: CatalogPage,
});
const transformationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/transformations",
  component: TransformationsPage,
});
const modelRoutesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routes",
  component: ModelRoutesPage,
});
const liveRequestsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/requests",
  component: LiveRequestsPage,
});
const usageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/usage",
  component: UsagePage,
});
const configBundleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/config-bundle",
  component: ConfigBundlePage,
});
const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  component: SetupPage,
});

const routeTree = rootRoute.addChildren([
  catalogRoute,
  transformationsRoute,
  modelRoutesRoute,
  liveRequestsRoute,
  usageRoute,
  configBundleRoute,
  setupRoute,
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
