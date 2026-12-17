import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { ModelDefinition } from "../routing/model-list.ts";
import { modelsFixture } from "../routing/models-fixture.ts";

export const DEFAULT_MODEL_CATALOG_URL =
  "https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json";
export const DEFAULT_MODEL_CATALOG_REFRESH_INTERVAL_SEC = 86_400;
export const DEFAULT_MODEL_CATALOG_TIMEOUT_MS = 10_000;
export const DEFAULT_MODEL_CATALOG_MAX_BYTES = 16 * 1024 * 1024;

export type ModelCatalogSource = "cached" | "bundled";

export interface ModelCatalogStatus {
  source: ModelCatalogSource;
  enabled: boolean;
  url: string;
  model_count: number;
  fetched_at: string | null;
  etag: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  refreshing: boolean;
}

export interface ModelCatalogStore {
  readonly cachePath: string;
  models(): ModelDefinition[];
  status(): ModelCatalogStatus;
  start(): void;
  close(): Promise<void>;
  refresh(): Promise<ModelCatalogStatus>;
}

export class ModelCatalogDisabledError extends Error {
  constructor() {
    super("model catalog refresh is disabled");
    this.name = "ModelCatalogDisabledError";
  }
}

export type ModelCatalogFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface OpenModelCatalogStoreOptions {
  cachePath: string;
  enabled?: boolean;
  url?: string;
  refreshIntervalSec?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetch?: ModelCatalogFetch;
  fallbackModels?: () => ModelDefinition[];
  now?: () => Date;
  log?: (message: string) => void;
}

interface ModelCatalogCacheFile {
  version: 1;
  url: string;
  fetched_at: string;
  etag: string | null;
  models: ModelDefinition[];
}

export function parseModelCatalogPayload(value: unknown): ModelDefinition[] {
  if (!isRecord(value)) {
    throw new Error("model catalog must be a JSON object");
  }
  if (!Object.hasOwn(value, "models") || !Array.isArray(value.models)) {
    throw new Error("model catalog must contain a models array");
  }
  if (value.models.length === 0) {
    throw new Error("model catalog models array must not be empty");
  }
  return value.models.map((entry, index) => {
    if (!isRecord(entry) || typeof entry.slug !== "string" || entry.slug.trim().length === 0) {
      throw new Error(
        `model catalog models[${index}] must be an object with a non-empty string slug`,
      );
    }
    return entry as ModelDefinition;
  });
}

export async function openModelCatalogStore(
  options: OpenModelCatalogStoreOptions,
): Promise<ModelCatalogStore> {
  const cached = await loadCacheFile(options.cachePath, options.log);
  return new DefaultModelCatalogStore(options, cached);
}

class DefaultModelCatalogStore implements ModelCatalogStore {
  readonly cachePath: string;
  readonly #enabled: boolean;
  readonly #url: string;
  readonly #refreshIntervalSec: number;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #fetch: ModelCatalogFetch;
  readonly #now: () => Date;
  readonly #log: (message: string) => void;

  #source: ModelCatalogSource;
  #models: ModelDefinition[];
  #fetchedAt: string | null;
  #etag: string | null;
  #lastAttemptAt: string | null = null;
  #lastError: string | null = null;
  #refreshing = false;
  #inFlight?: Promise<ModelCatalogStatus>;
  #activeAbort?: AbortController;
  #timer?: ReturnType<typeof setInterval>;
  #persistQueue: Promise<void> = Promise.resolve();
  #started = false;
  #closed = false;

  constructor(options: OpenModelCatalogStoreOptions, cached: ModelCatalogCacheFile | undefined) {
    this.cachePath = options.cachePath;
    this.#enabled = options.enabled ?? true;
    this.#url = options.url ?? DEFAULT_MODEL_CATALOG_URL;
    this.#refreshIntervalSec =
      options.refreshIntervalSec ?? DEFAULT_MODEL_CATALOG_REFRESH_INTERVAL_SEC;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_CATALOG_TIMEOUT_MS;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MODEL_CATALOG_MAX_BYTES;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? ((message) => process.stderr.write(`[model-catalog] ${message}\n`));

    if (cached !== undefined) {
      this.#source = "cached";
      this.#models = cached.models;
      this.#fetchedAt = cached.fetched_at;
      this.#etag = cached.url === this.#url ? cached.etag : null;
    } else {
      this.#source = "bundled";
      this.#models = (options.fallbackModels ?? modelsFixture)();
      this.#fetchedAt = null;
      this.#etag = null;
    }
  }

  models(): ModelDefinition[] {
    return this.#models;
  }

  status(): ModelCatalogStatus {
    return {
      source: this.#source,
      enabled: this.#enabled,
      url: this.#url,
      model_count: this.#models.length,
      fetched_at: this.#fetchedAt,
      etag: this.#etag,
      last_attempt_at: this.#lastAttemptAt,
      last_error: this.#lastError,
      refreshing: this.#refreshing,
    };
  }

  start(): void {
    if (this.#started || this.#closed || !this.#enabled) return;
    this.#started = true;
    if (this.#refreshIntervalSec > 0) {
      const intervalMs = this.#refreshIntervalSec * 1000;
      const timer = setInterval(() => {
        if (this.#closed) return;
        void this.refresh().catch((error) => {
          this.#log(`periodic refresh failed: ${errorMessage(error)}`);
        });
      }, intervalMs);
      timer.unref?.();
      this.#timer = timer;
    }
    void this.refresh().catch((error) => {
      this.#log(`startup refresh failed: ${errorMessage(error)}`);
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    this.#activeAbort?.abort();
    if (this.#inFlight !== undefined) {
      await this.#inFlight.catch(() => undefined);
    }
    await this.#persistQueue.catch(() => undefined);
  }

  refresh(): Promise<ModelCatalogStatus> {
    if (!this.#enabled) {
      return Promise.reject(new ModelCatalogDisabledError());
    }
    if (this.#inFlight !== undefined) return this.#inFlight;
    const run = this.#executeRefresh().finally(() => {
      this.#inFlight = undefined;
    });
    this.#inFlight = run;
    return run;
  }

  async #executeRefresh(): Promise<ModelCatalogStatus> {
    this.#refreshing = true;
    this.#lastAttemptAt = this.#now().toISOString();

    const controller = new AbortController();
    this.#activeAbort = controller;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    timeout.unref?.();

    try {
      const headers = new Headers({ accept: "application/json" });
      if (this.#etag !== null) {
        headers.set("if-none-match", this.#etag);
      }

      const response = await this.#fetch(this.#url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (response.status === 304) {
        if (this.#source !== "cached") {
          throw new Error("received 304 Not Modified without a cached catalog");
        }
        const fetchedAt = this.#now().toISOString();
        const nextEtag = response.headers.get("etag") ?? this.#etag;
        if (!this.#closed) {
          await this.#persistCache({
            version: 1,
            url: this.#url,
            fetched_at: fetchedAt,
            etag: nextEtag,
            models: this.#models,
          });
          this.#fetchedAt = fetchedAt;
          this.#etag = nextEtag;
          this.#lastError = null;
        }
        this.#refreshing = false;
        return this.status();
      }

      if (response.status !== 200) {
        const suffix = response.statusText ? ` ${response.statusText}` : "";
        throw new Error(`HTTP ${response.status}${suffix}`);
      }

      const bytes = await readResponseWithLimit(response, this.#maxBytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes));
      } catch (error) {
        throw new Error(`invalid JSON: ${errorMessage(error)}`);
      }

      const models = parseModelCatalogPayload(parsed);
      const fetchedAt = this.#now().toISOString();
      const etag = response.headers.get("etag") ?? null;

      if (!this.#closed) {
        await this.#persistCache({
          version: 1,
          url: this.#url,
          fetched_at: fetchedAt,
          etag,
          models,
        });
        this.#models = models;
        this.#source = "cached";
        this.#fetchedAt = fetchedAt;
        this.#etag = etag;
        this.#lastError = null;
      }

      this.#refreshing = false;
      return this.status();
    } catch (error) {
      if (!this.#closed) {
        this.#lastError = timedOut
          ? `request timed out after ${this.#timeoutMs}ms`
          : errorMessage(error);
      }
      this.#refreshing = false;
      return this.status();
    } finally {
      clearTimeout(timeout);
      if (this.#activeAbort === controller) {
        this.#activeAbort = undefined;
      }
    }
  }

  #persistCache(payload: ModelCatalogCacheFile): Promise<void> {
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const next = this.#persistQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(this.cachePath), { recursive: true });
        const temporaryPath = `${this.cachePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporaryPath, serialized, { mode: 0o600 });
          await rename(temporaryPath, this.cachePath);
        } catch (error) {
          await rm(temporaryPath, { force: true }).catch(() => undefined);
          throw error;
        }
      });
    this.#persistQueue = next;
    return next;
  }
}

async function readResponseWithLimit(response: Response, limitBytes: number): Promise<Uint8Array> {
  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > limitBytes) {
      throw new Error(`response exceeded maximum size of ${limitBytes} bytes`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      if (total + value.byteLength > limitBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`response exceeded maximum size of ${limitBytes} bytes`);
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
): Promise<ModelCatalogCacheFile | undefined> {
  let raw: string;
  try {
    raw = await readFile(cachePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    log?.(`could not read model catalog cache ${cachePath}: ${errorMessage(error)}`);
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1) {
      log?.(`ignoring malformed model catalog cache ${cachePath}`);
      return undefined;
    }
    if (typeof parsed.url !== "string" || typeof parsed.fetched_at !== "string") {
      log?.(`ignoring malformed model catalog cache ${cachePath}`);
      return undefined;
    }
    if (parsed.etag !== null && parsed.etag !== undefined && typeof parsed.etag !== "string") {
      log?.(`ignoring malformed model catalog cache ${cachePath}`);
      return undefined;
    }
    const models = parseModelCatalogPayload({ models: parsed.models });
    return {
      version: 1,
      url: parsed.url,
      fetched_at: parsed.fetched_at,
      etag: typeof parsed.etag === "string" ? parsed.etag : null,
      models,
    };
  } catch (error) {
    log?.(`ignoring corrupted model catalog cache ${cachePath}: ${errorMessage(error)}`);
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
