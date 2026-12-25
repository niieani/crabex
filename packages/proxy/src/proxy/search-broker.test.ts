import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { SearchBrokerConfig } from "../config/proxy-config-store.ts";
import { LiveRequestStore } from "../requests/live-request-store.ts";
import { NATIVE_QUOTA_BREAKER_KEY, TargetBreakers } from "../routing/failover.ts";
import { modelRouteFromConfig, type ModelRoute } from "../routing/model-routes.ts";
import {
  nativeSearchLogin,
  resolveSearchBroker,
  runSearchBroker,
  type SearchBroker,
} from "./search-broker.ts";
import { startReverseProxy } from "./server.ts";

const LOGIN = { authorization: "Bearer chatgpt-login", "chatgpt-account-id": "account-1" };
const SECRETS = ["chatgpt-login", "account-1", "route-key", "claude-key"];
const exits: (() => unknown)[] = [];
afterEach(async () => {
  for (const exit of exits.splice(0).reverse()) await exit();
  delete process.env.SEARCH_ROUTE_KEY;
  delete process.env.SEARCH_CLAUDE_KEY;
  vi.restoreAllMocks();
});

type Handler = (request: Request) => Response | Promise<Response>;

function serve(handler: Handler) {
  const requests: { path: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      requests.push({
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: (await request.clone().json()) as Record<string, unknown>,
      });
      return handler(request);
    },
  });
  exits.push(() => server.stop(true));
  return { origin: server.url.origin, requests };
}

const usage = { input_tokens: 10, output_tokens: 2 };
const message = (text: string) => ({ type: "message", content: [{ type: "output_text", text }] });

/** As observed live: no content type, and an empty output in the terminal event. */
function nativeAnswer(text = "native answer"): Response {
  const events = [
    { type: "response.created", response: {} },
    { type: "response.output_item.done", output_index: 0, item: message(text) },
    { type: "response.completed", response: { output: [], usage } },
  ];
  return new Response(
    new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")),
  );
}
const routeAnswer = () => Response.json({ output: [message("route answer")], usage });
const status = (code: number, body: unknown = { error: { message: "private-detail" } }) =>
  Response.json(body, { status: code });

const model = { display_name: "m", description: "m", template_slug: "gpt-6-astra", priority: 1 };
function searchRoute(origin: string): ModelRoute {
  process.env.SEARCH_ROUTE_KEY = "route-key";
  return modelRouteFromConfig({
    authorization_env: "SEARCH_ROUTE_KEY",
    upstream: `${origin}/openai`,
    transport: "http",
    retry: { backoff_ms: [0] },
    model: { ...model, slug: "gpt-6-luna" },
  });
}
function claudeRoute(origin: string): ModelRoute {
  process.env.SEARCH_CLAUDE_KEY = "claude-key";
  return modelRouteFromConfig({
    api: "anthropic-messages",
    authorization_env: "SEARCH_CLAUDE_KEY",
    upstream: `${origin}/anthropic`,
    model: { ...model, slug: "claude-test" },
    tool_policy: { web_search: "broker" },
  });
}
const config = (...sources: SearchBrokerConfig["sources"]): SearchBrokerConfig => ({
  route: "gpt-6-luna",
  sources,
  native_model: "gpt-6-luna",
});

function setup(native: Handler, route: Handler, sources = config("native", "route")) {
  const chatgpt = serve(native);
  const gateway = serve(route);
  const search = searchRoute(gateway.origin);
  const broker = resolveSearchBroker({
    route: claudeRoute(gateway.origin),
    routes: [search],
    config: sources,
    login: nativeSearchLogin(new Headers(LOGIN), new URL(chatgpt.origin)),
  });
  return { chatgpt, gateway, broker };
}
const run = (broker: SearchBroker, breakers = new TargetBreakers(), signal?: AbortSignal) =>
  runSearchBroker(broker, "a fact", breakers, signal, { type: "web_search" });

describe("search broker sources", () => {
  it("uses the native login first, and only for the native upstream", async () => {
    const { chatgpt, gateway, broker } = setup(() => nativeAnswer(), routeAnswer);
    const result = await run(broker);
    expect(result).toMatchObject({
      text: "native answer",
      usage: { inputTokens: 10, outputTokens: 2 },
      servedBy: "Native login (gpt-6-luna)",
      failedSources: [],
    });
    expect(gateway.requests).toHaveLength(0);
    expect(chatgpt.requests[0]?.path).toBe("/backend-api/codex/responses");
    expect(chatgpt.requests[0]?.headers.get("authorization")).toBe("Bearer chatgpt-login");
    expect(chatgpt.requests[0]?.headers.get("chatgpt-account-id")).toBe("account-1");
    expect(chatgpt.requests[0]?.body).toMatchObject({
      model: "gpt-6-luna",
      tool_choice: "required",
      tools: [{ type: "web_search" }],
      store: false,
      stream: true,
    });
  });

  it.each([401, 403, 404, 429, 500])(
    "falls back to the route on HTTP %i without crossing credentials",
    async (code) => {
      const { chatgpt, gateway, broker } = setup(() => status(code), routeAnswer);
      const result = await run(broker);
      expect(result).toMatchObject({
        text: "route answer",
        servedBy: 'Route "gpt-6-luna"',
        failedSources: [
          { source: "Native login (gpt-6-luna)", reason: `HTTP ${code} (http_error)` },
        ],
      });
      expect(gateway.requests[0]?.headers.get("authorization")).toBe("Bearer route-key");
      expect(gateway.requests[0]?.headers.has("chatgpt-account-id")).toBe(false);
      expect(JSON.stringify([...chatgpt.requests[0]!.headers])).not.toContain("route-key");
    },
  );

  it("shares the native quota breaker, so later searches skip an exhausted login", async () => {
    const { chatgpt, broker } = setup(
      () => status(429, { error: { type: "usage_limit_reached", resets_in_seconds: 600 } }),
      routeAnswer,
    );
    const breakers = new TargetBreakers();
    expect((await run(broker, breakers)).text).toBe("route answer");
    expect(breakers.isOpen(NATIVE_QUOTA_BREAKER_KEY)).toBe(true);
    expect((await run(broker, breakers)).failedSources).toEqual([
      { source: "Native login (gpt-6-luna)", reason: "quota_exhausted" },
    ]);
    expect(chatgpt.requests).toHaveLength(1);
  });

  it("honors a reversed order", async () => {
    const reversed = config("route", "native");
    const first = setup(() => nativeAnswer(), routeAnswer, reversed);
    expect((await run(first.broker)).text).toBe("route answer");
    expect(first.chatgpt.requests).toHaveLength(0);
    const second = setup(
      () => nativeAnswer(),
      () => status(429),
      reversed,
    );
    expect(await run(second.broker)).toMatchObject({
      text: "native answer",
      servedBy: "Native login (gpt-6-luna)",
    });
  });

  it("never uses a source that is left out", async () => {
    const login = setup(() => status(429), routeAnswer, config("native"));
    expect((await run(login.broker)).error).toEqual({ code: "http_error", status: 429 });
    expect(login.gateway.requests).toHaveLength(0);
    const route = setup(
      () => nativeAnswer(),
      () => status(429),
      config("route"),
    );
    expect((await run(route.broker)).error).toEqual({ code: "http_error", status: 429 });
    expect(route.chatgpt.requests).toHaveLength(0);
  });

  it("does not repeat a request that a source refused as invalid", async () => {
    const { gateway, broker } = setup(() => status(400), routeAnswer);
    expect((await run(broker)).error).toEqual({ code: "http_error", status: 400 });
    expect(gateway.requests).toHaveLength(0);
  });

  it("does not fall through when the client aborts", async () => {
    const abort = new AbortController();
    const { gateway, broker } = setup(async () => {
      abort.abort();
      await Bun.sleep(20);
      return nativeAnswer();
    }, routeAnswer);
    await expect(run(broker, undefined, abort.signal)).rejects.toThrow();
    expect(gateway.requests).toHaveLength(0);
  });

  it("requires a ChatGPT login and an advertised model for the native source", () => {
    const origin = new URL("https://chatgpt.example");
    expect(
      nativeSearchLogin(new Headers({ authorization: "Bearer api-key" }), origin),
    ).toBeUndefined();
    const search = searchRoute("https://gateway.example");
    const options = {
      route: claudeRoute("https://gateway.example"),
      routes: [search],
      login: nativeSearchLogin(new Headers(LOGIN), origin),
    };
    expect(resolveSearchBroker({ ...options, login: undefined })).toEqual({
      sources: [{ kind: "route", route: search }],
      unavailable: [{ source: "Native login (gpt-6-luna)", reason: "no ChatGPT login" }],
    });
    expect(
      resolveSearchBroker({ ...options, observedModelsBody: { models: [{ slug: "other" }] } })
        .sources,
    ).toEqual([{ kind: "route", route: search }]);
    expect(resolveSearchBroker({ ...options, routes: [] }).sources).toMatchObject([
      { kind: "native" },
    ]);
  });
});

describe.each(["http", "websocket"] as const)("search broker over %s", (transport) => {
  async function turn(native: Handler, route: Handler, headers: Record<string, string> = LOGIN) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const chatgpt = serve(native);
    const results: string[] = [];
    const gateway = serve(async (request) => {
      if (new URL(request.url).pathname.startsWith("/openai")) return route(request);
      const body = (await request.json()) as { messages: unknown[] };
      if (body.messages.length === 1)
        return Response.json({
          type: "message",
          content: [{ type: "tool_use", id: "t1", name: "web_search", input: { query: "q" } }],
          stop_reason: "tool_use",
          usage,
        });
      results.push(JSON.stringify(body.messages.at(-1)));
      return Response.json({
        type: "message",
        content: [{ type: "text", text: "done" }],
        stop_reason: "end_turn",
        usage,
      });
    });
    const liveRequests = new LiveRequestStore();
    const captured: unknown[] = [];
    const onNativeLogin = vi.fn();
    const routes = [claudeRoute(gateway.origin), searchRoute(gateway.origin)];
    const proxy = await startReverseProxy({
      port: 0,
      upstreamOrigin: chatgpt.origin,
      captureSink: {
        async record(event) {
          captured.push(event);
        },
      },
      modelRouteSource: { get: () => ({ routes, adjustments: [], fixturePins: [] }) },
      liveRequests,
      onNativeLogin,
    });
    exits.push(() => proxy.close());
    const payload = {
      model: "claude-test",
      stream: true,
      input: [{ role: "user", content: "Search" }],
      tools: [{ type: "web_search" }],
    };
    const url = `${proxy.origin}/backend-api/codex/responses`;
    if (transport === "http") {
      const response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(await response.text()).toContain("response.completed");
    } else {
      const socket = new WebSocket(url.replace("http:", "ws:"), { headers } as never);
      exits.push(() => socket.close());
      await new Promise((resolve, reject) => {
        socket.onerror = reject;
        socket.onopen = () => socket.send(JSON.stringify({ type: "response.create", ...payload }));
        socket.onmessage = ({ data }) => {
          const { type } = JSON.parse(String(data)) as { type: string };
          if (type === "response.completed") resolve(undefined);
          if (type === "response.failed" || type === "error") reject(new Error(String(data)));
        };
      });
    }
    for (const { headers: sent } of gateway.requests) {
      expect(JSON.stringify([...sent])).not.toContain("chatgpt-login");
      expect(sent.has("chatgpt-account-id")).toBe(false);
    }
    for (const { headers: sent } of chatgpt.requests)
      expect(JSON.stringify([...sent])).not.toMatch(/route-key|claude-key/);
    const snapshot = liveRequests.snapshot();
    const [request] = [...snapshot.active, ...snapshot.recent];
    const visible = JSON.stringify([captured, request, vi.mocked(console.warn).mock.calls]);
    for (const secret of [...SECRETS, "private-detail"]) expect(visible).not.toContain(secret);
    return { chatgpt, gateway, request, onNativeLogin, result: results[0] };
  }

  it("serves from the login on the request and reports the source", async () => {
    const { request, result, onNativeLogin } = await turn(() => nativeAnswer(), routeAnswer);
    expect(result).toContain("native answer");
    expect(request?.brokerUsage).toMatchObject({
      served: { "Native login (gpt-6-luna)": 1 },
      calls: 1,
      errors: 0,
    });
    expect(onNativeLogin).toHaveBeenCalled();
  });

  it("uses the route when the request has no ChatGPT login", async () => {
    const { chatgpt, request, result, onNativeLogin } = await turn(
      () => nativeAnswer(),
      routeAnswer,
      {},
    );
    expect(result).toContain("route answer");
    expect(chatgpt.requests).toHaveLength(0);
    expect(onNativeLogin).not.toHaveBeenCalled();
    expect(request?.brokerUsage?.served).toEqual({ 'Route "gpt-6-luna"': 1 });
  });

  it("names every source when all fail", async () => {
    const { request, result } = await turn(
      () => status(429),
      () => status(503),
    );
    const summary =
      'Web search failed: Native login (gpt-6-luna): HTTP 429 (http_error); Route "gpt-6-luna": HTTP 503 (http_error)';
    expect(result).toContain(JSON.stringify(summary).slice(1, -1));
    expect(result).toContain('"is_error":true');
    expect(request?.events.map((event) => event.detail)).toContain(summary);
    expect(request?.brokerUsage).toMatchObject({ served: {}, errors: 1 });
  });
});
