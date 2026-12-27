import type {
  EntranceSwitches,
  IssuedClientKey,
  ProxyConfigState,
  SearchBrokerConfig,
  SharedLoginState,
  SnapshotSummary,
  CodexConfigState,
  ConfigBundleOverride,
  ContextSnapshot,
  ModelRouteSet,
  ModelsFixture,
  LiveRequestsSnapshot,
  RouteSourceStatus,
  RoutingTelemetry,
  TransformationSet,
  TransformationTelemetry,
  UpstreamCacheState,
  UsageLedgerResponse,
} from "./types.ts";

const API = "/__crabex/api";

export async function getUsage(): Promise<UsageLedgerResponse> {
  return (await (await request(`${API}/usage`)).json()) as UsageLedgerResponse;
}

export async function resetBreakers(key?: string): Promise<void> {
  await request(`${API}/breakers/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(key ? { key } : {}),
  });
}

export async function getProxyConfig(): Promise<ProxyConfigState> {
  return (await (await request(`${API}/proxy-config`)).json()) as ProxyConfigState;
}

export async function putProxyConfig(appsAuthRelay: boolean): Promise<ProxyConfigState> {
  return patchProxyConfig({ appsAuthRelay });
}

export async function patchProxyConfig(
  update: Partial<
    Pick<ProxyConfigState, "appsAuthRelay" | "prefer_flex_targets" | "routed_agents"> & {
      search_broker: Partial<SearchBrokerConfig>;
      localhost: Partial<EntranceSwitches>;
    }
  >,
): Promise<ProxyConfigState> {
  const response = await request(`${API}/proxy-config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ version: 1, ...update }),
  });
  return (await response.json()) as ProxyConfigState;
}

export async function getSharedLogin(): Promise<SharedLoginState> {
  return (await (await request(`${API}/shared-login`)).json()) as SharedLoginState;
}

export async function putSharedLogin(
  update: Partial<
    Pick<SharedLoginState, "enabled" | "listen" | "refresh" | "approved_apps"> & EntranceSwitches
  >,
): Promise<SharedLoginState> {
  const response = await request(`${API}/shared-login`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(update),
  });
  return (await response.json()) as SharedLoginState;
}

export async function issueClientKey(name: string): Promise<IssuedClientKey> {
  const response = await request(`${API}/shared-login/keys`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  return ((await response.json()) as { key: IssuedClientKey }).key;
}

export async function revokeClientKey(id: string): Promise<SharedLoginState> {
  const response = await request(`${API}/shared-login/keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return (await response.json()) as SharedLoginState;
}

export async function getSnapshots(): Promise<ContextSnapshot[]> {
  const response = await request(`${API}/snapshots`);
  return ((await response.json()) as { snapshots: ContextSnapshot[] }).snapshots;
}

export async function getSnapshotIndex(signal?: AbortSignal): Promise<SnapshotSummary[]> {
  const response = await request(`${API}/snapshots?view=index`, { signal });
  return ((await response.json()) as { snapshots: SnapshotSummary[] }).snapshots;
}

export async function getSnapshot(id: string, signal?: AbortSignal): Promise<ContextSnapshot> {
  const response = await request(`${API}/snapshots/${encodeURIComponent(id)}`, { signal });
  return ((await response.json()) as { snapshot: ContextSnapshot }).snapshot;
}

export async function getTransformations(): Promise<TransformationSet> {
  const response = await request(`${API}/transformations`);
  return (await response.json()) as TransformationSet;
}

export async function putTransformations(set: TransformationSet): Promise<TransformationSet> {
  const response = await request(`${API}/transformations`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(set),
  });
  return (await response.json()) as TransformationSet;
}

export async function getTransformationTelemetry(): Promise<TransformationTelemetry[]> {
  const response = await request(`${API}/transformation-telemetry`);
  return ((await response.json()) as { telemetry: TransformationTelemetry[] }).telemetry;
}

export async function getRoutingTelemetry(): Promise<{
  telemetry: RoutingTelemetry[];
  breakers: Record<string, string>;
}> {
  const response = await request(`${API}/routing-telemetry`);
  const body = (await response.json()) as {
    telemetry: RoutingTelemetry[];
    breakers?: Record<string, string>;
  };
  return { telemetry: body.telemetry, breakers: body.breakers ?? {} };
}

export async function getLiveRequests(): Promise<LiveRequestsSnapshot> {
  const response = await request(`${API}/live-requests`);
  return (await response.json()) as LiveRequestsSnapshot;
}

export async function resetStats(): Promise<void> {
  await request(`${API}/stats/reset`, { method: "POST" });
}

export async function getUpstreamCache(): Promise<UpstreamCacheState> {
  const response = await request(`${API}/upstream-cache`);
  return (await response.json()) as UpstreamCacheState;
}

export async function previewSnapshot(
  snapshotId: string,
  transformations: TransformationSet["transformations"],
): Promise<ContextSnapshot> {
  const response = await request(`${API}/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ snapshotId, transformations }),
  });
  return ((await response.json()) as { snapshot: ContextSnapshot }).snapshot;
}

export async function getModelRoutes(): Promise<ModelRouteSet> {
  const response = await request(`${API}/model-routes`);
  return (await response.json()) as ModelRouteSet;
}

export async function putModelRoutes(set: ModelRouteSet): Promise<ModelRouteSet> {
  const response = await request(`${API}/model-routes`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(set),
  });
  return (await response.json()) as ModelRouteSet;
}

export async function getModelRouteEnvStatus(): Promise<Record<string, boolean>> {
  const response = await request(`${API}/model-routes/env-status`);
  return ((await response.json()) as { env: Record<string, boolean> }).env;
}

export async function getRouteSources(): Promise<RouteSourceStatus[]> {
  const response = await request(`${API}/route-sources`);
  return ((await response.json()) as { sources: RouteSourceStatus[] }).sources;
}

export async function refreshRouteSources(): Promise<RouteSourceStatus[]> {
  const response = await request(`${API}/route-sources/refresh`, { method: "POST" });
  return ((await response.json()) as { sources: RouteSourceStatus[] }).sources;
}

export async function refreshRouteSource(
  id: string,
): Promise<{ source: RouteSourceStatus; sources: RouteSourceStatus[] }> {
  const response = await request(`${API}/route-sources/${encodeURIComponent(id)}/refresh`, {
    method: "POST",
  });
  return (await response.json()) as { source: RouteSourceStatus; sources: RouteSourceStatus[] };
}

export async function getModelsFixture(): Promise<ModelsFixture> {
  const response = await request(`${API}/models-fixture`);
  return (await response.json()) as ModelsFixture;
}

export async function getConfigBundle(): Promise<ConfigBundleOverride> {
  const response = await request(`${API}/config-bundle`);
  return (await response.json()) as ConfigBundleOverride;
}

export async function putConfigBundle(
  override: ConfigBundleOverride,
): Promise<ConfigBundleOverride> {
  const response = await request(`${API}/config-bundle`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(override),
  });
  return (await response.json()) as ConfigBundleOverride;
}

export async function deleteConfigBundle(): Promise<ConfigBundleOverride> {
  const response = await request(`${API}/config-bundle`, { method: "DELETE" });
  return (await response.json()) as ConfigBundleOverride;
}

export async function getCodexConfig(): Promise<CodexConfigState> {
  const response = await request(`${API}/codex-config`);
  return (await response.json()) as CodexConfigState;
}

export async function putCodexConfig(key: string, enabled: boolean): Promise<CodexConfigState> {
  const response = await request(`${API}/codex-config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key, enabled }),
  });
  return (await response.json()) as CodexConfigState;
}

async function request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.ok) return response;
  const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
  throw new Error(body?.error ?? `request failed: ${response.status}`);
}

export interface TlsStatus {
  enabled: boolean;
  expiresAt?: string;
  caExpiresAt?: string;
  renewalDue?: boolean;
  trusted?: boolean;
  error?: string;
}
export async function getTlsStatus(): Promise<TlsStatus> {
  return (await (await request(`${API}/tls-status`)).json()) as TlsStatus;
}

export async function getEffectiveConfigBundle(): Promise<
  import("./types.ts").EffectiveConfigBundle
> {
  const response = await request(`${API}/config-bundle/effective`);
  return (await response.json()) as import("./types.ts").EffectiveConfigBundle;
}
