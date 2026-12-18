import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  backoffDelayMs,
  classifyHttpFailure,
  fetchWithFailover,
  NATIVE_QUOTA_BREAKER_KEY,
  observeWhamUsageBody,
  parseUsageLimitReset,
  shouldPreferNativeTarget,
  TargetBreakers,
} from "./failover.ts";
import { modelRouteFromConfig, type ModelRoute } from "./model-routes.ts";

const noSleep = () => Promise.resolve();

function astraRoute(): ModelRoute {
  return modelRouteFromConfig({
    authorization_env: "OPENAI_API_KEY",
    model: {
      description: "GPT-6 Astra via the AI gateway",
      display_name: "GPT-6 Astra",
      priority: 1,
      slug: "gpt-6-astra",
      template_slug: "gpt-6-astra",
    },
    upstream: "https://gateway.test/openai/v1",
    transport: "http",
    targets: [
      { upstream_model: "openai.gpt-6-astra-flex", attempts: 3 },
      { upstream_model: "openai.gpt-6-astra" },
    ],
    retry: { on_status: [429], backoff_ms: [0], breaker: { failures: 2, cooldown_ms: 60_000 } },
  });
}

function sseResponse(events: unknown[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function sseRateLimited(): Response {
  return sseResponse([
    { type: "response.created", response: { status: "in_progress" } },
    {
      type: "error",
      error: {
        code: "rate_limit_exceeded",
        message: "We're currently processing too many requests — please try again later.",
      },
    },
    {
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          code: "rate_limit_exceeded",
          message: "We're currently processing too many requests — please try again later.",
        },
      },
    },
  ]);
}

async function readSseData(response: Response): Promise<unknown[]> {
  const text = await response.text();
  return text.split("\n\n").flatMap((block) =>
    block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trimStart()) as unknown),
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeFetch(
  plan: Record<string, Array<Response | (() => Response)>>,
): typeof fetch & { seen: string[] } {
  const seen: string[] = [];
  const impl = async (...args: Parameters<typeof fetch>) => {
    const model = JSON.parse(args[1]?.body as string) as { model: string };
    seen.push(model.model);
    const next = plan[model.model]?.shift();
    if (next === undefined) throw new Error(`unexpected request for ${model.model}`);
    return typeof next === "function" ? next() : next;
  };
  return Object.assign(impl, { seen }) as typeof fetch & { seen: string[] };
}

describe("classifyHttpFailure", () => {
  it("classifies retry, failover, and fatal statuses", () => {
    expect(classifyHttpFailure(429, [429])).toBe("retry");
    expect(classifyHttpFailure(503, [429])).toBe("fatal");
    expect(classifyHttpFailure(503, [429, 503])).toBe("retry");
    expect(classifyHttpFailure(404, [429])).toBe("failover");
    expect(classifyHttpFailure(403, [429])).toBe("failover");
    expect(classifyHttpFailure(400, [429])).toBe("fatal");
    expect(classifyHttpFailure(401, [429])).toBe("fatal");
  });
});

describe("backoffDelayMs", () => {
  it("stays within the configured ceiling and clamps to the last value", () => {
    for (let i = 0; i < 100; i++) {
      expect(backoffDelayMs([500, 2000], 0)).toBeLessThanOrEqual(500);
      expect(backoffDelayMs([500, 2000], 1)).toBeLessThanOrEqual(2000);
      expect(backoffDelayMs([500, 2000], 9)).toBeLessThanOrEqual(2000);
    }
    expect(backoffDelayMs([0], 3)).toBe(0);
  });
});

describe("TargetBreakers", () => {
  it("opens after the configured consecutive episodes and cools down", () => {
    let now = 1_000;
    const breakers = new TargetBreakers(() => now);
    const policy = { failures: 2, cooldownMs: 60_000 };

    breakers.recordFailureEpisode("a", policy);
    expect(breakers.isOpen("a")).toBe(false);
    breakers.recordFailureEpisode("a", policy);
    expect(breakers.isOpen("a")).toBe(true);

    now += 59_999;
    expect(breakers.isOpen("a")).toBe(true);
    now += 1;
    expect(breakers.isOpen("a")).toBe(false); // half-open probe allowed

    breakers.recordFailureEpisode("a", policy);
    breakers.recordFailureEpisode("a", policy);
    expect(breakers.isOpen("a")).toBe(true);
    breakers.recordSuccess("a");
    expect(breakers.isOpen("a")).toBe(false);
  });
});

describe("fetchWithFailover", () => {
  it("serves from the first target when it succeeds", async () => {
    const fetchImpl = fakeFetch({ "openai.gpt-6-astra-flex": [jsonResponse(200, { ok: true })] });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.response.status).toBe(200);
    expect(result.servedBy).toBe("openai.gpt-6-astra-flex");
    expect(result.attempts).toEqual([
      {
        upstreamModel: "openai.gpt-6-astra-flex",
        outcome: "served",
        status: 200,
        durationMs: expect.any(Number),
      },
    ]);
  });

  it("retries a 429ing flex target with backoff before serving", async () => {
    const fetchImpl = fakeFetch({
      "openai.gpt-6-astra-flex": [
        jsonResponse(429, { error: "resource unavailable" }),
        jsonResponse(429, { error: "resource unavailable" }),
        jsonResponse(200, { ok: true }),
      ],
    });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.response.status).toBe(200);
    expect(fetchImpl.seen).toEqual([
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra-flex",
    ]);
    expect(result.attempts.map((attempt) => attempt.outcome)).toEqual(["retry", "retry", "served"]);
  });

  it("treats an SSE rate_limit_exceeded after HTTP 200 like a 429", async () => {
    const fetchImpl = fakeFetch({
      "openai.gpt-6-astra-flex": [sseRateLimited(), sseRateLimited(), sseRateLimited()],
      "openai.gpt-6-astra": [
        sseResponse([
          { type: "response.created", response: { status: "in_progress" } },
          { type: "response.output_text.delta", delta: "ok" },
          { type: "response.completed", response: { status: "completed" } },
        ]),
      ],
    });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra");
    expect(fetchImpl.seen).toEqual([
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra",
    ]);
    expect(result.attempts.map((attempt) => attempt.outcome)).toEqual([
      "retry",
      "retry",
      "retry",
      "served",
    ]);
    expect(result.attempts[0]).toMatchObject({ status: 429 });
    expect(await readSseData(result.response)).toEqual([
      { type: "response.created", response: { status: "in_progress" } },
      { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", response: { status: "completed" } },
    ]);
  });

  it.each(["error", "response.failed", "response.error"])(
    "retries a streamed flex_unavailable %s before falling back to standard",
    async (type) => {
      const error = {
        type: "resource_unavailable",
        code: "flex_unavailable",
        message: "Flex capacity unavailable.",
      };
      const failure =
        type === "error" ? { type, error } : { type, response: { status: "failed", error } };
      const flexUnavailable = () =>
        sseResponse([{ type: "response.created", response: { status: "in_progress" } }, failure]);
      const standardEvents = [
        { type: "response.output_text.delta", delta: "ok" },
        { type: "response.completed", response: { status: "completed" } },
      ];
      const fetchImpl = fakeFetch({
        "openai.gpt-6-astra-flex": [flexUnavailable, flexUnavailable, flexUnavailable],
        "openai.gpt-6-astra": [sseResponse(standardEvents)],
      });

      const result = await fetchWithFailover({
        route: astraRoute(),
        fetchImpl,
        sleep: noSleep,
        requestFor: (target) => ({
          url: new URL("https://gateway.test/openai/v1/responses"),
          init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
        }),
      });

      expect(result.servedBy).toBe("openai.gpt-6-astra");
      expect(fetchImpl.seen).toEqual([
        "openai.gpt-6-astra-flex",
        "openai.gpt-6-astra-flex",
        "openai.gpt-6-astra-flex",
        "openai.gpt-6-astra",
      ]);
      expect(result.attempts.map(({ outcome, status }) => ({ outcome, status }))).toEqual([
        { outcome: "retry", status: 429 },
        { outcome: "retry", status: 429 },
        { outcome: "retry", status: 429 },
        { outcome: "served", status: 200 },
      ]);
      expect(await readSseData(result.response)).toEqual(standardEvents);
    },
  );

  it("forwards flex_unavailable after output starts without retrying or falling back", async () => {
    const events = [
      { type: "response.created", response: { status: "in_progress" } },
      { type: "response.output_item.added", item: { type: "message" } },
      {
        type: "response.failed",
        response: {
          status: "failed",
          error: { code: "flex_unavailable", message: "Flex capacity unavailable." },
        },
      },
    ];
    const fetchImpl = fakeFetch({ "openai.gpt-6-astra-flex": [sseResponse(events)] });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(fetchImpl.seen).toEqual(["openai.gpt-6-astra-flex"]);
    expect(await readSseData(result.response)).toEqual(events);
  });

  it("fails over to the regular model when flex exhausts its attempts", async () => {
    const fetchImpl = fakeFetch({
      "openai.gpt-6-astra-flex": [
        jsonResponse(429, {}),
        jsonResponse(429, {}),
        jsonResponse(429, {}),
      ],
      "openai.gpt-6-astra": [jsonResponse(200, { ok: "standard" })],
    });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.response.status).toBe(200);
    expect(result.servedBy).toBe("openai.gpt-6-astra");
    expect(fetchImpl.seen).toEqual([
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra-flex",
      "openai.gpt-6-astra",
    ]);
  });

  it("fails over immediately on 404 without spending retries", async () => {
    const fetchImpl = fakeFetch({
      "openai.gpt-6-astra-flex": [jsonResponse(404, { error: "no such model" })],
      "openai.gpt-6-astra": [jsonResponse(200, { ok: true })],
    });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra");
    expect(fetchImpl.seen).toEqual(["openai.gpt-6-astra-flex", "openai.gpt-6-astra"]);
    expect(result.attempts[0]?.outcome).toBe("failover");
  });

  it("returns fatal responses verbatim without trying further targets", async () => {
    const fetchImpl = fakeFetch({
      "openai.gpt-6-astra-flex": [jsonResponse(400, { error: "bad request" })],
    });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.response.status).toBe(400);
    expect(await result.response.json()).toEqual({ error: "bad request" });
    expect(fetchImpl.seen).toEqual(["openai.gpt-6-astra-flex"]);
  });

  it("forwards the last upstream error when every target is exhausted", async () => {
    const fetchImpl = fakeFetch({
      "openai.gpt-6-astra-flex": [
        jsonResponse(429, {}),
        jsonResponse(429, {}),
        jsonResponse(429, {}),
      ],
      "openai.gpt-6-astra": [jsonResponse(503, { error: "overloaded" })],
    });

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.response.status).toBe(503);
    expect(await result.response.json()).toEqual({ error: "overloaded" });
  });

  it("skips a target whose breaker is open", async () => {
    const breakers = new TargetBreakers();
    const route = astraRoute();
    breakers.recordFailureEpisode("gpt-6-astra::openai.gpt-6-astra-flex", route.retry.breaker);
    breakers.recordFailureEpisode("gpt-6-astra::openai.gpt-6-astra-flex", route.retry.breaker);
    expect(breakers.isOpen("gpt-6-astra::openai.gpt-6-astra-flex")).toBe(true);

    const fetchImpl = fakeFetch({ "openai.gpt-6-astra": [jsonResponse(200, { ok: true })] });
    const result = await fetchWithFailover({
      route,
      breakers,
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra");
    expect(fetchImpl.seen).toEqual(["openai.gpt-6-astra"]);
    expect(result.attempts[0]).toEqual({
      upstreamModel: "openai.gpt-6-astra-flex",
      outcome: "breaker-open",
    });
  });

  it("synthesizes a 502 when every target fails at the network level", async () => {
    const fetchImpl = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;

    const result = await fetchWithFailover({
      route: astraRoute(),
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.response.status).toBe(502);
    expect(await result.response.text()).toContain("connection refused");
    expect(result.attempts).toHaveLength(4);
  });

  it("parses usage_limit_reached resets_at and persists quota breakers across restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "crabex-breakers-"));
    try {
      const cachePath = join(dir, "breakers.json");
      const nowMs = 1_700_000_000_000;
      const resetEpochSec = 1_700_003_600;
      const parsed = parseUsageLimitReset(
        429,
        { "x-codex-rate-limit-reached-type": "workspace_member_usage_limit_reached" },
        JSON.stringify({
          error: { type: "usage_limit_reached", resets_at: resetEpochSec },
        }),
        nowMs,
      );
      expect(parsed).toEqual({
        isQuotaLimit: true,
        resetsAtMs: resetEpochSec * 1000,
        reason: "workspace_member_usage_limit_reached",
      });

      const breakers = await TargetBreakers.open(cachePath, () => nowMs);
      breakers.openUntil(NATIVE_QUOTA_BREAKER_KEY, parsed.resetsAtMs!, parsed.reason);
      await breakers.flush();

      const reloaded = await TargetBreakers.open(cachePath, () => nowMs + 1000);
      expect(reloaded.isOpen(NATIVE_QUOTA_BREAKER_KEY)).toBe(true);
      expect(reloaded.openBreakerDetails()[NATIVE_QUOTA_BREAKER_KEY]).toEqual({
        until: new Date(resetEpochSec * 1000).toISOString(),
        reason: "workspace_member_usage_limit_reached",
      });

      // Clearing resets it
      reloaded.clear(NATIVE_QUOTA_BREAKER_KEY);
      await reloaded.flush();
      expect(reloaded.isOpen(NATIVE_QUOTA_BREAKER_KEY)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("observes /wham/usage to open and clear the native quota breaker", () => {
    const nowMs = 1_700_000_000_000;
    const breakers = new TargetBreakers(() => nowMs);
    observeWhamUsageBody(
      {
        individual_limit: { limit: 100, used: 100, remaining_percent: 0, reset_at: 1_700_086_400 },
      },
      breakers,
      nowMs,
    );
    expect(breakers.isOpen(NATIVE_QUOTA_BREAKER_KEY)).toBe(true);
    expect(breakers.openBreakerDetails()[NATIVE_QUOTA_BREAKER_KEY]?.reason).toBe(
      "individual_limit_reached",
    );

    // When admin increases cap or window resets, /wham/usage clears the breaker early
    observeWhamUsageBody(
      {
        rate_limit: { allowed: true, limit_reached: false },
        individual_limit: { limit: 200, used: 100, remaining_percent: 50, reset_at: 1_700_086_400 },
      },
      breakers,
      nowMs,
    );
    expect(breakers.isOpen(NATIVE_QUOTA_BREAKER_KEY)).toBe(false);
  });

  it("checks when_advertised dynamically and respects target order and toggles", () => {
    const nowMs = 1_700_000_000_000;
    const breakers = new TargetBreakers(() => nowMs);
    const tieredRoute = modelRouteFromConfig({
      authorization_env: "OPENAI_API_KEY",
      upstream: "https://gateway.test/openai/v1",
      transport: "http",
      targets: [
        { kind: "native", when_advertised: true, label: "Enterprise" },
        { upstream_model: "openai.gpt-6.3-astra-flex", attempts: 3, label: "Flex" },
        { upstream_model: "openai.gpt-6.3-astra", attempts: 1, label: "Standard" },
      ],
      model: {
        slug: "gpt-6.3-astra",
        display_name: "GPT-6.3 Astra",
        description: "Tiered route",
        priority: 1,
        template_slug: "gpt-6.3-astra",
      },
    });

    // Absent from observed Enterprise /models -> skips native, routes straight to gateway
    expect(
      shouldPreferNativeTarget(tieredRoute, breakers, { models: [{ slug: "gpt-6.2-sol" }] })
        .preferNative,
    ).toBe(false);

    // Present in observed Enterprise /models -> prefers native
    expect(
      shouldPreferNativeTarget(tieredRoute, breakers, { models: [{ slug: "gpt-6.3-astra" }] })
        .preferNative,
    ).toBe(true);

    // Once native::quota breaker opens -> skips native, falls back to gateway
    breakers.openUntil(NATIVE_QUOTA_BREAKER_KEY, nowMs + 60_000, "usage_limit_reached");
    expect(
      shouldPreferNativeTarget(tieredRoute, breakers, { models: [{ slug: "gpt-6.3-astra" }] })
        .preferNative,
    ).toBe(false);
  });

  it("skips -flex targets globally when preferFlexTargets is false", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (_url: URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        model: string;
      };
      seen.push(body.model);
      return Response.json({ id: "resp_ok" });
    }) as unknown as typeof fetch;

    const result = await fetchWithFailover({
      route: astraRoute(),
      preferFlexTargets: false,
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra");
    expect(seen).toEqual(["openai.gpt-6-astra"]);
  });

  it("fails over immediately when a -flex target exceeds flexTimeoutMs before responding", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (_url: URL, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        model: string;
      };
      seen.push(body.model);
      if (body.model.endsWith("-flex")) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return Response.json({ id: "resp_standard" });
    }) as unknown as typeof fetch;

    const result = await fetchWithFailover({
      route: astraRoute(),
      flexTimeoutMs: 25,
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra");
    // Should not burn remaining flex retries after a timeout — jump straight to standard.
    expect(seen).toEqual(["openai.gpt-6-astra-flex", "openai.gpt-6-astra"]);
    expect(result.attempts).toMatchObject([
      { upstreamModel: "openai.gpt-6-astra-flex", outcome: "failover" },
      { upstreamModel: "openai.gpt-6-astra", outcome: "served", status: 200 },
    ]);
  });

  it("does not apply flexTimeoutMs when a -flex target has no fallback target", async () => {
    const flexOnlyRoute = modelRouteFromConfig({
      authorization_env: "OPENAI_API_KEY",
      upstream: "https://gateway.test/openai/v1",
      transport: "http",
      targets: [{ upstream_model: "openai.gpt-6-astra-flex", attempts: 1 }],
      model: {
        slug: "gpt-6-astra-flex",
        display_name: "GPT-6 Astra Flex",
        description: "Flex only",
        priority: 1,
        template_slug: "gpt-6-astra",
      },
    });
    const fetchImpl = (async (_url: URL, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(init?.signal?.aborted ?? false).toBe(false);
      return Response.json({ id: "resp_flex_slow" });
    }) as unknown as typeof fetch;

    const result = await fetchWithFailover({
      route: flexOnlyRoute,
      flexTimeoutMs: 15,
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra-flex");
  });

  it("clears flexTimeoutMs once the first output SSE event commits so streaming can continue", async () => {
    const encoder = new TextEncoder();
    const fetchImpl = (async (_url: URL, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"type":"response.output_text.delta","delta":"hi"}\n\n'),
          );
          setTimeout(() => {
            expect(init?.signal?.aborted ?? false).toBe(false);
            controller.enqueue(
              encoder.encode('data: {"type":"response.completed","response":{"id":"resp_1"}}\n\n'),
            );
            controller.close();
          }, 40);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const result = await fetchWithFailover({
      route: astraRoute(),
      flexTimeoutMs: 15,
      fetchImpl,
      sleep: noSleep,
      requestFor: (target) => ({
        url: new URL("https://gateway.test/openai/v1/responses"),
        init: { method: "POST", body: JSON.stringify({ model: target.upstreamModel }) },
      }),
    });

    expect(result.servedBy).toBe("openai.gpt-6-astra-flex");
    const text = await result.response.text();
    expect(text).toContain("response.completed");
  });
});
