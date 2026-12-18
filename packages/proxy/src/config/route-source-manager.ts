import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  parseModelRouteSet,
  routeTargetId,
  type ModelAdjustment,
  type ModelRouteConfig,
  type ModelRouteSetData,
  type RouteTargetConfig,
  type SourceRouteOverride,
  type SourceTargetOverride,
} from "../routing/model-routes.ts";
import type { ModelRouteStore } from "./model-route-store.ts";
import type { RouteSourceConfig } from "./proxy-config-store.ts";

export const DEFAULT_ROUTE_SOURCE_REFRESH_INTERVAL_SEC = 3600;
export const DEFAULT_ROUTE_SOURCE_TIMEOUT_MS = 30_000;
export const DEFAULT_ROUTE_SOURCE_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;

export interface RouteSourceStatus {
  id: string;
  enabled: boolean;
  refresh_interval_sec: number;
  route_count: number;
  last_success_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  refreshing: boolean;
}

export interface RouteSourceSnapshot {
  sourceId: string;
  fetchedAt: string;
  data: ModelRouteSetData;
}

export type EffectiveModelRouteConfig = ModelRouteConfig & {
  source?: string;
};

export interface EffectiveModelRouteSetData {
  routes: EffectiveModelRouteConfig[];
  adjustments: ModelAdjustment[];
  fixture_pins: string[];
  source_overrides?: Record<string, SourceRouteOverride>;
}

export interface RouteSourceManager {
  readonly cachePath: string;
  start(): void;
  close(): Promise<void>;
  statuses(): RouteSourceStatus[];
  snapshots(): RouteSourceSnapshot[];
  refreshAll(): Promise<RouteSourceStatus[]>;
  refresh(id: string): Promise<RouteSourceStatus>;
  subscribe(listener: () => void): () => void;
}

export class RouteSourceNotFoundError extends Error {
  constructor(id: string) {
    super(`route source "${id}" not found`);
    this.name = "RouteSourceNotFoundError";
  }
}

export class RouteSourceDisabledError extends Error {
  constructor(id: string) {
    super(`route source "${id}" is disabled`);
    this.name = "RouteSourceDisabledError";
  }
}

interface CachedRouteSourceEntry {
  id: string;
  fetched_at: string;
  data: ModelRouteSetData;
}

interface RouteSourcesCacheFile {
  version: 1;
  sources: Record<string, CachedRouteSourceEntry>;
}

interface SourceRuntimeState {
  config: RouteSourceConfig;
  enabled: boolean;
  refreshIntervalSec: number;
  timeoutMs: number;
  snapshot?: RouteSourceSnapshot;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  refreshing: boolean;
  inFlight?: Promise<RouteSourceStatus>;
  activeProcess?: ReturnType<typeof Bun.spawn>;
  timer?: ReturnType<typeof setInterval>;
}

export interface OpenRouteSourceManagerOptions {
  sources: readonly RouteSourceConfig[];
  cachePath: string;
  env?: Record<string, string | undefined>;
  maxStdoutBytes?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

export async function openRouteSourceManager(
  options: OpenRouteSourceManagerOptions,
): Promise<RouteSourceManager> {
  const cached = await loadCacheFile(options.cachePath, options.log);
  return new DefaultRouteSourceManager(options, cached);
}

class DefaultRouteSourceManager implements RouteSourceManager {
  readonly cachePath: string;
  readonly #states = new Map<string, SourceRuntimeState>();
  readonly #order: string[] = [];
  readonly #env: Record<string, string | undefined>;
  readonly #maxStdoutBytes: number;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;
  readonly #listeners = new Set<() => void>();
  #persistQueue: Promise<void> = Promise.resolve();
  #started = false;
  #closed = false;

  constructor(
    options: OpenRouteSourceManagerOptions,
    cached: Record<string, CachedRouteSourceEntry>,
  ) {
    this.cachePath = options.cachePath;
    this.#env = options.env ?? process.env;
    this.#maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_ROUTE_SOURCE_MAX_STDOUT_BYTES;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? ((message) => process.stderr.write(`[route-sources] ${message}\n`));

    for (const source of options.sources) {
      const enabled = source.enabled ?? true;
      const refreshIntervalSec =
        source.refresh_interval_sec ?? DEFAULT_ROUTE_SOURCE_REFRESH_INTERVAL_SEC;
      const timeoutMs = source.timeout_ms ?? DEFAULT_ROUTE_SOURCE_TIMEOUT_MS;
      const entry = cached[source.id];
      const snapshot: RouteSourceSnapshot | undefined =
        entry === undefined
          ? undefined
          : {
              sourceId: source.id,
              fetchedAt: entry.fetched_at,
              data: structuredClone(entry.data),
            };
      this.#order.push(source.id);
      this.#states.set(source.id, {
        config: { ...source, command: [...source.command] },
        enabled,
        refreshIntervalSec,
        timeoutMs,
        snapshot,
        lastSuccessAt: entry?.fetched_at ?? null,
        lastAttemptAt: null,
        lastError: null,
        refreshing: false,
      });
    }
  }

  start(): void {
    if (this.#started || this.#closed) return;
    this.#started = true;
    for (const id of this.#order) {
      const state = this.#states.get(id);
      if (!state || !state.enabled) continue;
      if (state.refreshIntervalSec > 0) {
        const intervalMs = state.refreshIntervalSec * 1000;
        const timer = setInterval(() => {
          if (this.#closed) return;
          void this.#refreshState(state).catch((error) => {
            this.#log(`periodic refresh failed for "${state.config.id}": ${errorMessage(error)}`);
          });
        }, intervalMs);
        timer.unref?.();
        state.timer = timer;
      }
    }
    void this.refreshAll().catch((error) => {
      this.#log(`startup refresh failed: ${errorMessage(error)}`);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const pending: Promise<unknown>[] = [];
    for (const state of this.#states.values()) {
      if (state.timer !== undefined) {
        clearInterval(state.timer);
        state.timer = undefined;
      }
      if (state.activeProcess !== undefined) {
        try {
          state.activeProcess.kill();
        } catch {
          // Process may have already exited.
        }
      }
      if (state.inFlight !== undefined) {
        pending.push(state.inFlight.catch(() => undefined));
      }
    }
    await Promise.all(pending);
    await this.#persistQueue.catch(() => undefined);
  }

  statuses(): RouteSourceStatus[] {
    return this.#order
      .map((id) => this.#states.get(id))
      .filter((state): state is SourceRuntimeState => state !== undefined)
      .map((state) => this.#statusFor(state));
  }

  snapshots(): RouteSourceSnapshot[] {
    const result: RouteSourceSnapshot[] = [];
    for (const id of this.#order) {
      const state = this.#states.get(id);
      if (!state || !state.enabled || state.snapshot === undefined) continue;
      result.push({
        sourceId: state.snapshot.sourceId,
        fetchedAt: state.snapshot.fetchedAt,
        data: structuredClone(state.snapshot.data),
      });
    }
    return result;
  }

  async refreshAll(): Promise<RouteSourceStatus[]> {
    const tasks: Promise<RouteSourceStatus>[] = [];
    for (const id of this.#order) {
      const state = this.#states.get(id);
      if (!state || !state.enabled) continue;
      tasks.push(this.#refreshState(state));
    }
    await Promise.all(tasks);
    return this.statuses();
  }

  async refresh(id: string): Promise<RouteSourceStatus> {
    const state = this.#states.get(id);
    if (state === undefined) throw new RouteSourceNotFoundError(id);
    if (!state.enabled) throw new RouteSourceDisabledError(id);
    return this.#refreshState(state);
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #statusFor(state: SourceRuntimeState): RouteSourceStatus {
    return {
      id: state.config.id,
      enabled: state.enabled,
      refresh_interval_sec: state.refreshIntervalSec,
      route_count: state.snapshot?.data.routes.length ?? 0,
      last_success_at: state.lastSuccessAt,
      last_attempt_at: state.lastAttemptAt,
      last_error: state.lastError,
      refreshing: state.refreshing,
    };
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  #refreshState(state: SourceRuntimeState): Promise<RouteSourceStatus> {
    if (state.inFlight !== undefined) return state.inFlight;
    const run = this.#executeRefresh(state).finally(() => {
      state.inFlight = undefined;
    });
    state.inFlight = run;
    return run;
  }

  async #executeRefresh(state: SourceRuntimeState): Promise<RouteSourceStatus> {
    state.refreshing = true;
    state.lastAttemptAt = this.#now().toISOString();
    this.#notify();
    try {
      const data = await runRouteSourceCommand(state, this.#env, this.#maxStdoutBytes);
      const fetchedAt = this.#now().toISOString();
      state.snapshot = {
        sourceId: state.config.id,
        fetchedAt,
        data,
      };
      state.lastSuccessAt = fetchedAt;
      state.lastError = null;
      state.refreshing = false;
      await this.#persistCache();
      this.#notify();
      return this.#statusFor(state);
    } catch (error) {
      state.lastError = errorMessage(error);
      state.refreshing = false;
      this.#notify();
      return this.#statusFor(state);
    }
  }

  #persistCache(): Promise<void> {
    const payload: RouteSourcesCacheFile = {
      version: 1,
      sources: {},
    };
    for (const id of this.#order) {
      const state = this.#states.get(id);
      if (state?.snapshot !== undefined) {
        payload.sources[id] = {
          id,
          fetched_at: state.snapshot.fetchedAt,
          data: structuredClone(state.snapshot.data),
        };
      }
    }
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const next = this.#persistQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.cachePath), { recursive: true });
        const temporaryPath = `${this.cachePath}.${randomUUID()}.tmp`;
        await writeFile(temporaryPath, serialized, { mode: 0o600 });
        await rename(temporaryPath, this.cachePath);
      });
    this.#persistQueue = next;
    return next;
  }
}

async function runRouteSourceCommand(
  state: SourceRuntimeState,
  env: Record<string, string | undefined>,
  maxStdoutBytes: number,
): Promise<ModelRouteSetData> {
  const proc = Bun.spawn(state.config.command, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  state.activeProcess = proc;

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process may have already exited.
    }
  }, state.timeoutMs);
  timeout.unref?.();

  try {
    const stdoutPromise = readStreamWithLimit(proc.stdout, maxStdoutBytes, true, () => {
      try {
        proc.kill();
      } catch {
        // Process may have already exited.
      }
    });
    const stderrPromise = readStreamWithLimit(proc.stderr, MAX_STDERR_BYTES, false);

    const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([
      stdoutPromise,
      stderrPromise,
      proc.exited,
    ]);

    if (timedOut) {
      throw new Error(`command timed out after ${state.timeoutMs}ms`);
    }
    if (exitCode !== 0) {
      const stderrText = new TextDecoder().decode(stderrBytes).trim();
      throw new Error(
        stderrText.length > 0
          ? `command exited with code ${exitCode}: ${stderrText}`
          : `command exited with code ${exitCode}`,
      );
    }

    const stdoutText = new TextDecoder().decode(stdoutBytes);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stdoutText);
    } catch (error) {
      throw new Error(`invalid JSON output: ${errorMessage(error)}`);
    }

    const data = parseModelRouteSet(parsedJson);
    const seenSlugs = new Set<string>();
    for (const route of data.routes) {
      if (seenSlugs.has(route.model.slug)) {
        throw new Error(
          `duplicate route slug "${route.model.slug}" in route source "${state.config.id}"`,
        );
      }
      seenSlugs.add(route.model.slug);
    }
    return {
      routes: data.routes,
      adjustments: data.adjustments,
      fixture_pins: data.fixture_pins,
    };
  } finally {
    clearTimeout(timeout);
    if (state.activeProcess === proc) {
      state.activeProcess = undefined;
    }
  }
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array> | number | undefined,
  limitBytes: number,
  failOnExceed: boolean,
  onExceed?: () => void,
): Promise<Uint8Array> {
  if (stream === undefined || typeof stream === "number") return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      if (total + value.byteLength > limitBytes) {
        if (failOnExceed) {
          onExceed?.();
          await reader.cancel().catch(() => undefined);
          throw new Error(`command stdout exceeded maximum size of ${limitBytes} bytes`);
        }
        const remaining = Math.max(0, limitBytes - total);
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        continue;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function loadCacheFile(
  cachePath: string,
  log?: (message: string) => void,
): Promise<Record<string, CachedRouteSourceEntry>> {
  let raw: string;
  try {
    raw = await readFile(cachePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    log?.(`could not read route source cache ${cachePath}: ${errorMessage(error)}`);
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as Record<string, unknown>).version !== 1 ||
      typeof (parsed as Record<string, unknown>).sources !== "object" ||
      (parsed as Record<string, unknown>).sources === null ||
      Array.isArray((parsed as Record<string, unknown>).sources)
    ) {
      log?.(`ignoring malformed route source cache ${cachePath}`);
      return {};
    }
    const sources = (parsed as { sources: Record<string, unknown> }).sources;
    const valid: Record<string, CachedRouteSourceEntry> = {};
    for (const [id, entry] of Object.entries(sources)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.fetched_at !== "string") continue;
      try {
        const data = parseModelRouteSet({
          version: 1,
          ...(typeof record.data === "object" && record.data !== null
            ? (record.data as Record<string, unknown>)
            : {}),
        });
        valid[id] = {
          id,
          fetched_at: record.fetched_at,
          data: {
            routes: data.routes,
            adjustments: data.adjustments,
            fixture_pins: data.fixture_pins,
          },
        };
      } catch (error) {
        log?.(`ignoring invalid cached snapshot for "${id}": ${errorMessage(error)}`);
      }
    }
    return valid;
  } catch (error) {
    log?.(`ignoring corrupted route source cache ${cachePath}: ${errorMessage(error)}`);
    return {};
  }
}

export function resolveEffectiveModelRouteSet(
  local: ModelRouteSetData,
  snapshots: readonly RouteSourceSnapshot[],
): EffectiveModelRouteSetData {
  if (snapshots.length === 0) {
    return {
      routes: structuredClone(local.routes),
      adjustments: structuredClone(local.adjustments),
      fixture_pins: [...local.fixture_pins],
      ...(local.source_overrides === undefined
        ? {}
        : { source_overrides: structuredClone(local.source_overrides) }),
    };
  }

  const localSlugs = new Set(local.routes.map((route) => route.model.slug));
  const seenSourceSlugs = new Set<string>();
  const combinedRoutes: EffectiveModelRouteConfig[] = structuredClone(local.routes);
  const overrides = local.source_overrides ?? {};

  const adjustmentsBySlug = new Map<string, ModelAdjustment>();
  for (const adjustment of local.adjustments) {
    adjustmentsBySlug.set(adjustment.slug, structuredClone(adjustment));
  }

  const fixturePins = new Set<string>(local.fixture_pins);

  for (const snapshot of snapshots) {
    for (const route of snapshot.data.routes) {
      const slug = route.model.slug;
      if (localSlugs.has(slug) || seenSourceSlugs.has(slug)) continue;
      seenSourceSlugs.add(slug);
      const override = overrides[slug];
      const overriddenTargets =
        override?.targets !== undefined && route.targets !== undefined
          ? applyTargetOverrides(route.targets, override.targets, slug)
          : undefined;
      const effectiveRoute: EffectiveModelRouteConfig = {
        ...structuredClone(route),
        ...(override?.enabled === undefined ? {} : { enabled: override.enabled }),
        ...(overriddenTargets === undefined ? {} : { targets: overriddenTargets }),
        model: {
          ...structuredClone(route.model),
          ...(override?.priority === undefined ? {} : { priority: override.priority }),
        },
        source: snapshot.sourceId,
      };
      combinedRoutes.push(effectiveRoute);
    }

    for (const adjustment of snapshot.data.adjustments) {
      if (!adjustmentsBySlug.has(adjustment.slug)) {
        adjustmentsBySlug.set(adjustment.slug, structuredClone(adjustment));
      }
    }

    for (const pin of snapshot.data.fixture_pins) {
      fixturePins.add(pin);
    }
  }

  combinedRoutes.sort((left, right) => left.model.priority - right.model.priority);

  return {
    routes: combinedRoutes,
    adjustments: [...adjustmentsBySlug.values()],
    fixture_pins: [...fixturePins],
    ...(local.source_overrides === undefined
      ? {}
      : { source_overrides: structuredClone(local.source_overrides) }),
  };
}

export function splitLocalModelRouteUpdate(
  body: unknown,
  currentLocal: ModelRouteSetData,
  snapshots: readonly RouteSourceSnapshot[],
): ModelRouteSetData {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return parseModelRouteSet(body);
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.routes)) {
    return parseModelRouteSet(body);
  }

  // Index first-winning raw source routes, adjustments, and fixture pins.
  const rawSourceRoutes = new Map<string, ModelRouteConfig>();
  const rawSourceAdjustments = new Map<string, ModelAdjustment>();
  const rawSourcePins = new Set<string>();
  for (const snapshot of snapshots) {
    for (const route of snapshot.data.routes) {
      if (!rawSourceRoutes.has(route.model.slug)) {
        rawSourceRoutes.set(route.model.slug, route);
      }
    }
    for (const adjustment of snapshot.data.adjustments) {
      if (!rawSourceAdjustments.has(adjustment.slug)) {
        rawSourceAdjustments.set(adjustment.slug, adjustment);
      }
    }
    for (const pin of snapshot.data.fixture_pins) {
      rawSourcePins.add(pin);
    }
  }

  const localRoutes: unknown[] = [];
  const sourcedRoutes: Record<string, unknown>[] = [];
  for (const item of record.routes) {
    if (
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      typeof (item as Record<string, unknown>).source === "string"
    ) {
      sourcedRoutes.push(item as Record<string, unknown>);
    } else {
      localRoutes.push(item);
    }
  }

  const nextOverrides: Record<string, SourceRouteOverride> = {};
  if (record.source_overrides !== undefined) {
    const validated = parseModelRouteSet({
      version: 1,
      routes: [],
      source_overrides: record.source_overrides,
    }).source_overrides;
    if (validated !== undefined) {
      for (const [slug, override] of Object.entries(validated)) {
        nextOverrides[slug] = { ...override };
      }
    }
  }

  const localSlugs = new Set<string>();
  for (const route of localRoutes) {
    if (
      typeof route === "object" &&
      route !== null &&
      !Array.isArray(route) &&
      typeof (route as { model?: { slug?: unknown } }).model?.slug === "string"
    ) {
      localSlugs.add((route as { model: { slug: string } }).model.slug);
    }
  }

  for (const item of sourcedRoutes) {
    const model = item.model;
    if (typeof model !== "object" || model === null || Array.isArray(model)) continue;
    const slug = (model as Record<string, unknown>).slug;
    if (typeof slug !== "string" || localSlugs.has(slug)) continue;
    const raw = rawSourceRoutes.get(slug);
    if (raw === undefined) continue;

    const entry: SourceRouteOverride = { ...nextOverrides[slug] };
    if (typeof item.enabled === "boolean") {
      if (item.enabled !== (raw.enabled ?? true)) {
        entry.enabled = item.enabled;
      } else {
        delete entry.enabled;
      }
    }
    const priority = (model as Record<string, unknown>).priority;
    if (typeof priority === "number" && Number.isFinite(priority)) {
      if (priority !== raw.model.priority) {
        entry.priority = priority;
      } else {
        delete entry.priority;
      }
    }
    if (Array.isArray(item.targets) && raw.targets !== undefined) {
      const targetDiff = diffTargetOverrides(item.targets, raw.targets, slug);
      if (targetDiff !== undefined) {
        entry.targets = targetDiff;
      } else {
        delete entry.targets;
      }
    }
    if (
      entry.enabled === undefined &&
      entry.priority === undefined &&
      entry.targets === undefined
    ) {
      delete nextOverrides[slug];
    } else {
      nextOverrides[slug] = entry;
    }
  }

  // Avoid copying unmodified source-provided adjustments or fixture pins into model-routes.json.
  const currentLocalAdjustmentSlugs = new Set(currentLocal.adjustments.map((item) => item.slug));
  const nextAdjustments = Array.isArray(record.adjustments)
    ? record.adjustments.filter((item) => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return true;
        const slug = (item as Record<string, unknown>).slug;
        if (typeof slug !== "string" || currentLocalAdjustmentSlugs.has(slug)) return true;
        const sourceAdjustment = rawSourceAdjustments.get(slug);
        if (sourceAdjustment === undefined) return true;
        return JSON.stringify(item) !== JSON.stringify(sourceAdjustment);
      })
    : record.adjustments;

  const currentLocalPins = new Set(currentLocal.fixture_pins);
  const nextFixturePins = Array.isArray(record.fixture_pins)
    ? record.fixture_pins.filter((pin) => {
        if (typeof pin !== "string") return true;
        return currentLocalPins.has(pin) || !rawSourcePins.has(pin);
      })
    : record.fixture_pins;

  return parseModelRouteSet({
    version: record.version,
    routes: localRoutes,
    ...(nextAdjustments === undefined ? {} : { adjustments: nextAdjustments }),
    ...(nextFixturePins === undefined ? {} : { fixture_pins: nextFixturePins }),
    ...(Object.keys(nextOverrides).length === 0 ? {} : { source_overrides: nextOverrides }),
  });
}

export function createEffectiveModelRouteStore(
  local: ModelRouteStore,
  sources?: Pick<RouteSourceManager, "snapshots">,
): ModelRouteStore {
  return {
    get: () => resolveEffectiveModelRouteSet(local.get(), sources?.snapshots() ?? []),
    replace: (set) => local.replace(set),
  };
}

function applyTargetOverrides(
  rawTargets: readonly RouteTargetConfig[],
  overrides: readonly SourceTargetOverride[],
  slug: string,
): RouteTargetConfig[] {
  const byId = new Map<string, RouteTargetConfig>();
  for (const target of rawTargets) {
    byId.set(routeTargetId(target, slug), structuredClone(target));
  }
  const result: RouteTargetConfig[] = [];
  const used = new Set<string>();
  for (const item of overrides) {
    const base = byId.get(item.id);
    if (!base || used.has(item.id)) continue;
    used.add(item.id);
    result.push({
      ...base,
      ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
    });
  }
  for (const target of rawTargets) {
    const id = routeTargetId(target, slug);
    if (!used.has(id)) {
      result.push(structuredClone(target));
    }
  }
  return result;
}

function diffTargetOverrides(
  incoming: readonly unknown[],
  rawTargets: readonly RouteTargetConfig[],
  slug: string,
): SourceTargetOverride[] | undefined {
  const rawById = new Map<string, RouteTargetConfig>();
  const rawOrder: string[] = [];
  for (const target of rawTargets) {
    const id = routeTargetId(target, slug);
    rawById.set(id, target);
    rawOrder.push(id);
  }
  const next: SourceTargetOverride[] = [];
  const seen = new Set<string>();
  for (const item of incoming) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind === "native" ? "native" : "upstream";
    const upstreamModel = typeof rec.upstream_model === "string" ? rec.upstream_model : undefined;
    const id = routeTargetId({ kind, upstream_model: upstreamModel }, slug);
    const raw = rawById.get(id);
    if (!raw || seen.has(id)) continue;
    seen.add(id);
    const enabled = typeof rec.enabled === "boolean" ? rec.enabled : (raw.enabled ?? true);
    next.push({ id, enabled });
  }
  if (next.length === 0) return undefined;
  const orderChanged =
    next.length !== rawOrder.length || next.some((item, idx) => item.id !== rawOrder[idx]);
  const enabledChanged = next.some(
    (item) => item.enabled !== (rawById.get(item.id)?.enabled ?? true),
  );
  return orderChanged || enabledChanged ? next : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
