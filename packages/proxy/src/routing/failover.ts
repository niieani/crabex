import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveEventStreamResponse } from "../proxy/responses-bridge.ts";
import type { ModelRoute, RouteRetryPolicy, RouteTarget } from "./model-routes.ts";

export const NATIVE_QUOTA_BREAKER_KEY = "native::quota";
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
/** Default headers/TTFT budget for `-flex` targets when a non-native fallback target exists. */
export const DEFAULT_FLEX_TIMEOUT_MS = 45_000;

/**
 * How to react to a failed attempt:
 * - retry: try the same target again while it has attempts left
 * - failover: move straight to the next target
 * - fatal: return the response to the client untouched
 */
export type FailureClass = "retry" | "failover" | "fatal";

/** Statuses that mean "this model, not this request" — no point retrying the same target. */
const FAILOVER_STATUSES = new Set([403, 404, 410, 422]);

export function classifyHttpFailure(status: number, retryOn: readonly number[]): FailureClass {
  if (retryOn.includes(status)) return "retry";
  if (FAILOVER_STATUSES.has(status)) return "failover";
  return "fatal";
}

/** Native ChatGPT statuses that hand the request to the next target or search source. */
export function isNativeFailoverStatus(status: number): boolean {
  return status === 429 || status === 403 || status === 404 || status === 410 || status >= 500;
}

export function backoffDelayMs(backoffMs: readonly number[], attemptIndex: number): number {
  const base = backoffMs[Math.min(attemptIndex, backoffMs.length - 1)] ?? 0;
  // Full jitter: uniform in [0, base] keeps concurrent clients from lock-stepping.
  return Math.floor(Math.random() * (base + 1));
}

export function breakerKey(route: ModelRoute, target: RouteTarget): string {
  return `${route.model.slug}::${target.upstreamModel ?? route.model.slug}`;
}

export interface RouteAttempt {
  upstreamModel: string;
  outcome: "served" | "retry" | "failover" | "fatal" | "breaker-open" | "network-error";
  status?: number;
  /** Wall-clock time the attempt took, including draining the error body. */
  durationMs?: number;
}

export interface BreakerDetail {
  until: string;
  reason?: string;
}

interface PersistedBreakersFile {
  version: 1;
  breakers: Record<string, { untilMs: number; reason?: string }>;
}

/**
 * In-memory (and optionally disk-backed) circuit breakers, one per route target.
 * A target's breaker opens after `failures` consecutive exhausted episodes and
 * then skips the target for `cooldownMs`; the first request after the cooldown
 * probes half-open. Explicit quota resets (`openUntil`) persist across restarts.
 */
export class TargetBreakers {
  readonly #episodes = new Map<string, number>();
  readonly #openUntil = new Map<string, number>();
  readonly #reasons = new Map<string, string>();
  readonly #now: () => number;
  readonly #cachePath?: string;
  #persistQueue: Promise<void> = Promise.resolve();

  constructor(now: () => number = () => Date.now(), cachePath?: string) {
    this.#now = now;
    this.#cachePath = cachePath;
  }

  static async open(
    cachePath: string,
    now: () => number = () => Date.now(),
  ): Promise<TargetBreakers> {
    const breakers = new TargetBreakers(now, cachePath);
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedBreakersFile>;
      if (parsed?.version === 1 && parsed.breakers && typeof parsed.breakers === "object") {
        const current = now();
        for (const [key, entry] of Object.entries(parsed.breakers)) {
          if (typeof entry?.untilMs === "number" && entry.untilMs > current) {
            breakers.#openUntil.set(key, entry.untilMs);
            if (typeof entry.reason === "string" && entry.reason.length > 0) {
              breakers.#reasons.set(key, entry.reason);
            }
          }
        }
      }
    } catch {
      // Missing or corrupted cache starts clean.
    }
    return breakers;
  }

  isOpen(key: string): boolean {
    const until = this.#openUntil.get(key);
    if (until === undefined) return false;
    if (this.#now() < until) return true;
    this.#openUntil.delete(key);
    this.#reasons.delete(key);
    this.#schedulePersist();
    return false;
  }

  recordSuccess(key: string): void {
    const changed = this.#openUntil.has(key) || this.#reasons.has(key);
    this.#episodes.delete(key);
    this.#openUntil.delete(key);
    this.#reasons.delete(key);
    if (changed) this.#schedulePersist();
  }

  openUntil(key: string, untilMs: number, reason?: string): void {
    if (!Number.isFinite(untilMs) || untilMs <= this.#now()) return;
    this.#episodes.delete(key);
    this.#openUntil.set(key, untilMs);
    if (reason) this.#reasons.set(key, reason);
    else this.#reasons.delete(key);
    this.#schedulePersist();
  }

  clear(key?: string): boolean {
    if (key === undefined) {
      const had = this.#openUntil.size > 0 || this.#episodes.size > 0;
      this.#episodes.clear();
      this.#openUntil.clear();
      this.#reasons.clear();
      if (had) this.#schedulePersist();
      return had;
    }
    const had = this.#openUntil.delete(key) || this.#episodes.delete(key);
    this.#reasons.delete(key);
    if (had) this.#schedulePersist();
    return had;
  }

  recordFailureEpisode(key: string, policy: RouteRetryPolicy["breaker"]): void {
    const count = (this.#episodes.get(key) ?? 0) + 1;
    if (count >= policy.failures) {
      this.#openUntil.set(key, this.#now() + policy.cooldownMs);
      this.#episodes.delete(key);
      this.#schedulePersist();
    } else {
      this.#episodes.set(key, count);
    }
  }

  /** Snapshot for telemetry/UI: which breakers are currently open. */
  openBreakers(): Record<string, string> {
    const open: Record<string, string> = {};
    for (const [key, until] of this.#openUntil) {
      if (this.#now() < until) open[key] = new Date(until).toISOString();
    }
    return open;
  }

  openBreakerDetails(): Record<string, BreakerDetail> {
    const open: Record<string, BreakerDetail> = {};
    for (const [key, until] of this.#openUntil) {
      if (this.#now() < until) {
        const reason = this.#reasons.get(key);
        open[key] = {
          until: new Date(until).toISOString(),
          ...(reason === undefined ? {} : { reason }),
        };
      }
    }
    return open;
  }

  async flush(): Promise<void> {
    await this.#persistQueue;
  }

  #schedulePersist(): void {
    if (this.#cachePath === undefined) return;
    const cachePath = this.#cachePath;
    const current = this.#now();
    const entries: Record<string, { untilMs: number; reason?: string }> = {};
    for (const [key, untilMs] of this.#openUntil) {
      if (untilMs > current) {
        const reason = this.#reasons.get(key);
        entries[key] = { untilMs, ...(reason === undefined ? {} : { reason }) };
      }
    }
    const serialized = `${JSON.stringify({ version: 1, breakers: entries }, null, 2)}\n`;
    this.#persistQueue = this.#persistQueue
      .catch(() => undefined)
      .then(async () => {
        await mkdir(dirname(cachePath), { recursive: true });
        const tmp = `${cachePath}.${randomUUID()}.tmp`;
        await writeFile(tmp, serialized, { mode: 0o600 });
        await rename(tmp, cachePath);
      })
      .catch(() => undefined);
  }
}

export interface UsageLimitReset {
  isQuotaLimit: boolean;
  resetsAtMs?: number;
  reason?: string;
}

const QUOTA_ERROR_TYPES = new Set(["usage_limit_reached", "insufficient_quota"]);
const QUOTA_ERROR_CODES = new Set(["insufficient_quota", "credit_balance_exhausted"]);

export function parseUsageLimitReset(
  status: number | undefined,
  headers: Headers | Record<string, string | undefined> | undefined,
  body: unknown,
  nowMs: number = Date.now(),
): UsageLimitReset {
  if (status !== 429) return { isQuotaLimit: false };
  let parsed: unknown = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
  }
  const root = isObjectRecord(parsed) ? parsed : undefined;
  const err = isObjectRecord(root?.error) ? root.error : root;
  const errType = typeof err?.type === "string" ? err.type : undefined;
  const errCode = typeof err?.code === "string" ? err.code : undefined;
  const isQuotaLimit =
    (errType !== undefined && QUOTA_ERROR_TYPES.has(errType)) ||
    (errCode !== undefined && QUOTA_ERROR_CODES.has(errCode));
  if (!isQuotaLimit) return { isQuotaLimit: false };

  let resetsAtMs: number | undefined;
  if (typeof err?.resets_at === "number" && Number.isFinite(err.resets_at) && err.resets_at > 0) {
    resetsAtMs = err.resets_at * 1000;
  } else if (
    typeof err?.resets_in_seconds === "number" &&
    Number.isFinite(err.resets_in_seconds) &&
    err.resets_in_seconds > 0
  ) {
    resetsAtMs = nowMs + err.resets_in_seconds * 1000;
  } else {
    const retryAfter = readHeaderValue(headers, "retry-after");
    if (retryAfter !== undefined) {
      const secs = Number(retryAfter);
      if (Number.isFinite(secs) && secs > 0) {
        resetsAtMs = nowMs + secs * 1000;
      } else {
        const parsedDate = Date.parse(retryAfter);
        if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
          resetsAtMs = parsedDate;
        }
      }
    }
  }
  if (resetsAtMs === undefined || resetsAtMs <= nowMs) {
    resetsAtMs = nowMs + DEFAULT_QUOTA_COOLDOWN_MS;
  }
  const limitType = readHeaderValue(headers, "x-codex-rate-limit-reached-type");
  const reason = limitType ?? errType ?? errCode ?? "usage_limit_reached";
  return { isQuotaLimit: true, resetsAtMs, reason };
}

export function observeWhamUsageBody(
  body: unknown,
  breakers: TargetBreakers,
  nowMs: number = Date.now(),
): void {
  if (!isObjectRecord(body)) return;
  const rateLimit = isObjectRecord(body.rate_limit) ? body.rate_limit : undefined;
  const credits = isObjectRecord(body.credits) ? body.credits : undefined;
  const individual = isObjectRecord(body.individual_limit) ? body.individual_limit : undefined;

  const resetCandidates: number[] = [];
  const collectReset = (obj: Record<string, unknown> | undefined) => {
    if (!obj) return;
    const raw = obj.reset_at ?? obj.resets_at;
    if (typeof raw === "number" && Number.isFinite(raw) && raw * 1000 > nowMs) {
      resetCandidates.push(raw * 1000);
    }
  };

  const individualExhausted =
    individual !== undefined &&
    ((typeof individual.remaining_percent === "number" && individual.remaining_percent <= 0) ||
      (typeof individual.limit === "number" &&
        individual.limit > 0 &&
        typeof individual.used === "number" &&
        individual.used >= individual.limit));

  const rateLimitExhausted =
    rateLimit !== undefined && (rateLimit.allowed === false || rateLimit.limit_reached === true);

  const hasUnlimitedOrCredits =
    credits !== undefined && (credits.unlimited === true || credits.has_credits === true);

  if (individualExhausted) {
    collectReset(individual);
    const untilMs =
      resetCandidates.length > 0 ? Math.min(...resetCandidates) : nowMs + DEFAULT_QUOTA_COOLDOWN_MS;
    breakers.openUntil(NATIVE_QUOTA_BREAKER_KEY, untilMs, "individual_limit_reached");
    return;
  }

  if (rateLimitExhausted && !hasUnlimitedOrCredits) {
    if (isObjectRecord(rateLimit.primary_window)) collectReset(rateLimit.primary_window);
    if (isObjectRecord(rateLimit.secondary_window)) collectReset(rateLimit.secondary_window);
    const untilMs =
      resetCandidates.length > 0 ? Math.min(...resetCandidates) : nowMs + DEFAULT_QUOTA_COOLDOWN_MS;
    breakers.openUntil(NATIVE_QUOTA_BREAKER_KEY, untilMs, "usage_limit_reached");
    return;
  }

  if (rateLimit?.allowed === true && rateLimit.limit_reached !== true && !individualExhausted) {
    breakers.clear(NATIVE_QUOTA_BREAKER_KEY);
  }
}

export function observedUpstreamModelSlugs(body: unknown): Set<string> | undefined {
  if (!isObjectRecord(body) || !Array.isArray(body.models)) return undefined;
  const slugs = new Set<string>();
  for (const item of body.models) {
    if (isObjectRecord(item) && typeof item.slug === "string" && item.slug.length > 0) {
      slugs.add(item.slug);
    }
  }
  return slugs;
}

export function shouldPreferNativeTarget(
  route: ModelRoute,
  breakers: TargetBreakers,
  observedModelsBody?: unknown,
): { preferNative: boolean; nativeTarget?: RouteTarget; hasUpstreamFallback: boolean } {
  const activeTargets = route.targets.filter((t) => t.enabled);
  const observedSlugs = observedUpstreamModelSlugs(observedModelsBody);
  const hasUpstreamFallback = activeTargets.some((t) => t.kind === "upstream");

  for (const target of activeTargets) {
    if (target.kind === "upstream") {
      return { preferNative: false, hasUpstreamFallback };
    }
    // target.kind === "native"
    const nativeSlug = target.upstreamModel ?? route.model.slug;
    if (target.whenAdvertised && observedSlugs !== undefined && !observedSlugs.has(nativeSlug)) {
      continue;
    }
    if (breakers.isOpen(NATIVE_QUOTA_BREAKER_KEY) || breakers.isOpen(breakerKey(route, target))) {
      continue;
    }
    return { preferNative: true, nativeTarget: target, hasUpstreamFallback };
  }
  return { preferNative: false, hasUpstreamFallback };
}

function readHeaderValue(
  headers: Headers | Record<string, string | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v;
  }
  return undefined;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isFlexTarget(target: Pick<RouteTarget, "kind" | "upstreamModel">): boolean {
  return target.kind !== "native" && target.upstreamModel?.endsWith("-flex") === true;
}

export interface FetchWithFailoverOptions {
  signal?: AbortSignal;
  route: ModelRoute;
  /** Builds the request init for a target — the model rewrite happens here. */
  requestFor: (target: RouteTarget) => { url: URL; init: RequestInit };
  breakers?: TargetBreakers;
  /** When false, skips -flex targets if at least one enabled non-flex upstream target exists. */
  preferFlexTargets?: boolean;
  /**
   * Headers/first-event timeout in ms for `-flex` targets when a fallback target exists.
   * Defaults to `DEFAULT_FLEX_TIMEOUT_MS`; pass `0` to disable.
   */
  flexTimeoutMs?: number;
  fetchImpl?: (url: URL, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (event: FailoverEvent) => void;
}

export type FailoverEvent =
  | { type: "breaker-open"; targetIndex: number; upstreamModel: string }
  | {
      type: "backoff";
      targetIndex: number;
      upstreamModel: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
    }
  | {
      type: "attempt-started";
      targetIndex: number;
      upstreamModel: string;
      attempt: number;
      maxAttempts: number;
    }
  | {
      type: "attempt-finished";
      targetIndex: number;
      upstreamModel: string;
      attempt: number;
      maxAttempts: number;
      outcome: RouteAttempt["outcome"];
      status?: number;
    };

export interface FailoverResult {
  response: Response;
  attempts: RouteAttempt[];
  /** The target model that produced `response`, when one served (2xx). */
  servedBy?: string;
}

/**
 * Sequentially tries the route's targets: retries each one while it has
 * attempts left, fails over on model-level errors and exhausted attempts, and
 * returns fatal responses (or the final failure) verbatim so the client sees
 * the upstream's real error.
 */
export async function fetchWithFailover(
  options: FetchWithFailoverOptions,
): Promise<FailoverResult> {
  const { route, requestFor } = options;
  const breakers = options.breakers ?? new TargetBreakers();
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const attempts: RouteAttempt[] = [];
  let lastFailure: { response: Response } | { error: unknown } | undefined;

  const skipFlex =
    options.preferFlexTargets === false &&
    route.targets.some((t) => t.enabled && t.kind !== "native" && !isFlexTarget(t));

  for (const [targetIndex, target] of route.targets.entries()) {
    if (!target.enabled || target.kind === "native") continue;
    if (skipFlex && isFlexTarget(target)) continue;
    options.signal?.throwIfAborted();
    const upstreamModel = target.upstreamModel ?? route.model.slug;
    const key = breakerKey(route, target);
    if (breakers.isOpen(key)) {
      attempts.push({ upstreamModel, outcome: "breaker-open" });
      options.onEvent?.({ type: "breaker-open", targetIndex, upstreamModel });
      continue;
    }
    const hasFallbackTarget = route.targets
      .slice(targetIndex + 1)
      .some((candidate) => candidate.enabled && candidate.kind !== "native");
    const attemptTimeoutMs =
      isFlexTarget(target) && hasFallbackTarget
        ? (options.flexTimeoutMs ?? DEFAULT_FLEX_TIMEOUT_MS)
        : undefined;
    let exhausted = false;
    for (let attempt = 0; attempt < target.attempts; attempt++) {
      if (attempt > 0) {
        const delayMs = backoffDelayMs(route.retry.backoffMs, attempt - 1);
        options.onEvent?.({
          type: "backoff",
          targetIndex,
          upstreamModel,
          attempt: attempt + 1,
          maxAttempts: target.attempts,
          delayMs,
        });
        await sleep(delayMs);
      }
      options.signal?.throwIfAborted();
      options.onEvent?.({
        type: "attempt-started",
        targetIndex,
        upstreamModel,
        attempt: attempt + 1,
        maxAttempts: target.attempts,
      });
      const { url, init } = requestFor(target);
      const startedAt = performance.now();
      const durationMs = () => Math.round(performance.now() - startedAt);
      const timeoutController =
        attemptTimeoutMs !== undefined && attemptTimeoutMs > 0 ? new AbortController() : undefined;
      let timedOut = false;
      const timer =
        timeoutController !== undefined
          ? setTimeout(() => {
              timedOut = true;
              timeoutController.abort(
                new DOMException(
                  `Flex target ${upstreamModel} timed out after ${attemptTimeoutMs}ms`,
                  "TimeoutError",
                ),
              );
            }, attemptTimeoutMs)
          : undefined;
      const baseSignal = init.signal ?? options.signal;
      const attemptSignal =
        timeoutController === undefined
          ? baseSignal
          : baseSignal
            ? AbortSignal.any([baseSignal, timeoutController.signal])
            : timeoutController.signal;
      const attemptInit: RequestInit =
        attemptSignal === undefined ? init : { ...init, signal: attemptSignal };

      let response: Response;
      try {
        response = await fetchImpl(url, attemptInit);
        if (response.ok) {
          const resolved = await resolveEventStreamResponse(response);
          if (resolved.kind === "ok") {
            breakers.recordSuccess(key);
            attempts.push({
              upstreamModel,
              outcome: "served",
              status: response.status,
              durationMs: durationMs(),
            });
            options.onEvent?.({
              type: "attempt-finished",
              targetIndex,
              upstreamModel,
              attempt: attempt + 1,
              maxAttempts: target.attempts,
              outcome: "served",
              status: response.status,
            });
            return { response: resolved.response, attempts, servedBy: upstreamModel };
          }
          response = new Response(
            JSON.stringify({
              error: {
                code: resolved.status === 429 ? "rate_limit_exceeded" : "anthropic_overloaded",
                message:
                  resolved.status === 429 ? "rate_limit_exceeded" : "Anthropic upstream overloaded",
              },
            }),
            { status: resolved.status, headers: { "content-type": "application/json" } },
          );
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        if (timedOut) {
          attempts.push({ upstreamModel, outcome: "failover", durationMs: durationMs() });
          options.onEvent?.({
            type: "attempt-finished",
            targetIndex,
            upstreamModel,
            attempt: attempt + 1,
            maxAttempts: target.attempts,
            outcome: "failover",
          });
          lastFailure = { error };
          exhausted = true;
          break;
        }
        attempts.push({ upstreamModel, outcome: "network-error", durationMs: durationMs() });
        options.onEvent?.({
          type: "attempt-finished",
          targetIndex,
          upstreamModel,
          attempt: attempt + 1,
          maxAttempts: target.attempts,
          outcome: "network-error",
        });
        lastFailure = { error };
        if (attempt + 1 >= target.attempts) exhausted = true;
        continue;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const failureClass = classifyHttpFailure(response.status, route.retry.onStatus);
      if (failureClass === "fatal") {
        attempts.push({
          upstreamModel,
          outcome: failureClass,
          status: response.status,
          durationMs: durationMs(),
        });
        options.onEvent?.({
          type: "attempt-finished",
          targetIndex,
          upstreamModel,
          attempt: attempt + 1,
          maxAttempts: target.attempts,
          outcome: failureClass,
          status: response.status,
        });
        return { response, attempts };
      }
      if (failureClass === "failover") {
        attempts.push({
          upstreamModel,
          outcome: failureClass,
          status: response.status,
          durationMs: durationMs(),
        });
        options.onEvent?.({
          type: "attempt-finished",
          targetIndex,
          upstreamModel,
          attempt: attempt + 1,
          maxAttempts: target.attempts,
          outcome: failureClass,
          status: response.status,
        });
        lastFailure = { response };
        exhausted = true;
        break;
      }
      // retry: drain the error body so the connection is reusable, and keep a
      // replayable copy in case every later target is unavailable too
      const body = new Uint8Array(await response.arrayBuffer());
      attempts.push({
        upstreamModel,
        outcome: failureClass,
        status: response.status,
        durationMs: durationMs(),
      });
      options.onEvent?.({
        type: "attempt-finished",
        targetIndex,
        upstreamModel,
        attempt: attempt + 1,
        maxAttempts: target.attempts,
        outcome: failureClass,
        status: response.status,
      });
      lastFailure = {
        response: new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
      };
      if (attempt + 1 >= target.attempts) {
        exhausted = true;
      }
    }
    if (exhausted) {
      breakers.recordFailureEpisode(key, route.retry.breaker);
    }
  }

  if (lastFailure !== undefined && "response" in lastFailure) {
    return { response: lastFailure.response, attempts };
  }
  const detail =
    lastFailure !== undefined && "error" in lastFailure && lastFailure.error instanceof Error
      ? lastFailure.error.message
      : "all route targets unavailable";
  return {
    response: new Response(`model route ${route.model.slug} failed: ${detail}`, {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    }),
    attempts,
  };
}
