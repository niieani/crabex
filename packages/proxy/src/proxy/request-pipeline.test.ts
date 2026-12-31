import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { modelRouteFromConfig, type ModelRoute } from "../routing/model-routes.ts";
import { CloudflareCookieJar } from "./cloudflare-cookie-jar.ts";
import { EventRecorder } from "./event-recorder.ts";
import { createRequestPipeline } from "./request-pipeline.ts";

/** What the client sent, which must never reach any upstream. */
const CLIENT = { authorization: "Bearer client-secret", "chatgpt-account-id": "client-account" };
const PROVIDED = { authorization: "Bearer provided-1", account: "provided-account" };
const RESPONSES = "/backend-api/codex/responses";

const exits: (() => unknown)[] = [];
beforeEach(() => {
  process.env.PIPELINE_ROUTE_KEY = "route-key";
});
afterEach(async () => {
  for (const exit of exits.splice(0).reverse()) await exit();
  delete process.env.PIPELINE_ROUTE_KEY;
});

interface Seen {
  path: string;
  authorization: string | null;
  account: string | null;
}

const completed = `data: ${JSON.stringify({
  type: "response.completed",
  response: { id: "r1", output: [], usage: { input_tokens: 1, output_tokens: 1 } },
})}\n\n`;
const sse = () => new Response(completed, { headers: { "content-type": "text/event-stream" } });

function upstream(answer: (request: Request) => Response | Promise<Response> = sse) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, serving) {
      seen.push({
        path: new URL(request.url).pathname,
        authorization: request.headers.get("authorization"),
        account: request.headers.get("chatgpt-account-id"),
      });
      if (request.headers.has("upgrade")) {
        serving.upgrade(request);
        return undefined;
      }
      return answer(request);
    },
    websocket: {
      message: (socket) => void socket.send(completed.slice("data: ".length).trim()),
    },
  });
  exits.push(() => server.stop(true));
  return { origin: server.url.origin, seen };
}

function route(origin: string, slug: string, extra: Record<string, unknown> = {}): ModelRoute {
  return modelRouteFromConfig({
    authorization_env: "PIPELINE_ROUTE_KEY",
    upstream: `${origin}/openai`,
    transport: "http",
    retry: { backoff_ms: [0] },
    model: { slug, display_name: "m", description: "m", template_slug: "gpt-6-astra", priority: 1 },
    ...extra,
  });
}

/** An entrance whose login differs from the client's and is renewed on every use. */
async function entrance(nativeOrigin: string, routes: ModelRoute[] = []) {
  let uses = 0;
  const pipeline = await createRequestPipeline({
    upstreamOrigin: new URL(nativeOrigin),
    recorder: new EventRecorder(
      { async record() {} },
      () => new Date(),
      () => "session",
    ),
    cookies: new CloudflareCookieJar(),
    modelRouteSource: { get: () => ({ routes, adjustments: [], fixturePins: [] }) },
  });
  const server = Bun.serve({
    port: 0,
    fetch: (request, serving) =>
      pipeline.handle(request, (data) => serving.upgrade(request, { data }), {
        source: { kind: "client-key", id: "key-1", name: "sandbox" },
        nativeLogin: async () => ({
          authorization: `Bearer provided-${++uses}`,
          accountId: PROVIDED.account,
        }),
      }),
    websocket: pipeline.websocket,
  });
  exits.push(() => server.stop(true));
  return server.url.origin;
}

async function overHttp(origin: string, payload: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${origin}${RESPONSES}`, {
    method: "POST",
    headers: { ...CLIENT, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return response.text();
}

async function overWebSocket(origin: string, ...payloads: Record<string, unknown>[]) {
  const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
    headers: CLIENT,
  } as never);
  exits.push(() => socket.close());
  await new Promise((resolve, reject) => {
    const next = () => {
      const payload = payloads.shift();
      if (payload === undefined) return resolve(undefined);
      socket.send(JSON.stringify({ type: "response.create", ...payload }));
    };
    socket.onerror = reject;
    socket.onclose = reject;
    socket.onopen = next;
    socket.onmessage = ({ data }) => {
      const { type } = JSON.parse(String(data)) as { type: string };
      if (type === "response.completed") next();
      else if (type === "error") reject(new Error(String(data)));
    };
  });
}

const native = { path: RESPONSES, ...PROVIDED };
const routed = { path: "/openai/responses", authorization: "Bearer route-key", account: null };

describe("the pipeline's ChatGPT login", () => {
  it("comes from the provider for native HTTP requests", async () => {
    const chatgpt = upstream();
    await overHttp(await entrance(chatgpt.origin), { model: "gpt-6-astra", input: [] });
    expect(chatgpt.seen).toEqual([native]);
  });

  it.each([false, true])(
    "comes from the provider for native WebSockets (routes configured: %s)",
    async (withRoutes) => {
      const chatgpt = upstream();
      const routes = withRoutes ? [route("http://127.0.0.1:1", "routed")] : [];
      await overWebSocket(await entrance(chatgpt.origin, routes), {
        model: "gpt-6-astra",
        input: [],
      });
      expect(chatgpt.seen).toEqual([native]);
    },
  );

  it.each(["http", "websocket"])("never reaches a route over %s", async (transport) => {
    const chatgpt = upstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const payload = { model: "routed", input: [], stream: true };
    if (transport === "http") await overHttp(origin, payload);
    else await overWebSocket(origin, payload);
    expect(chatgpt.seen).toEqual([]);
    expect(gateway.seen).toEqual([routed]);
  });

  it("is sent to ChatGPT but not to the fallback on native-first failover", async () => {
    const chatgpt = upstream(() => Response.json({ error: {} }, { status: 503 }));
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [
      route(gateway.origin, "routed", {
        targets: [{ kind: "native" }, { upstream_model: "routed-upstream" }],
      }),
    ]);
    expect(await overHttp(origin, { model: "routed", input: [], stream: true })).toContain(
      "response.completed",
    );
    expect(chatgpt.seen).toEqual([native]);
    expect(gateway.seen).toEqual([routed]);
  });

  it("removes Claude reasoning before a native-first ChatGPT request", async () => {
    let seenInput: { type: string; encrypted_content?: string }[] = [];
    const chatgpt = upstream(async (request) => {
      const payload = (await request.json()) as { input: typeof seenInput };
      seenInput = payload.input;
      return seenInput.some((item) => item.encrypted_content?.startsWith("acta1:"))
        ? Response.json({ error: { code: "invalid_encrypted_content" } }, { status: 400 })
        : sse();
    });
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [
      route(gateway.origin, "gpt-6.2-sol", {
        targets: [{ kind: "native" }, { upstream_model: "gpt-6.2-sol" }],
      }),
    ]);
    expect(
      await overHttp(origin, {
        model: "gpt-6.2-sol",
        stream: true,
        input: [
          { type: "reasoning", id: "claude", encrypted_content: "acta1:sealed" },
          { type: "reasoning", id: "gpt", encrypted_content: "gAAAA-own" },
          { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
        ],
      }),
    ).toContain("response.completed");
    expect(seenInput).toEqual([
      { type: "reasoning", id: "gpt", encrypted_content: "gAAAA-own" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Continue" }] },
    ]);
    expect(gateway.seen).toEqual([]);
  });

  it("is asked for again for each web search on an open WebSocket", async () => {
    const chatgpt = upstream();
    const usage = { input_tokens: 1, output_tokens: 1 };
    let turn = 0;
    const gateway = upstream(() =>
      Response.json({
        type: "message",
        usage,
        ...(turn++ % 2 === 0
          ? {
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "t1", name: "web_search", input: { query: "q" } }],
            }
          : { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }),
      }),
    );
    const claude = route(gateway.origin, "claude-test", {
      api: "anthropic-messages",
      tool_policy: { web_search: "broker" },
    });
    const search = { model: "claude-test", stream: true, tools: [{ type: "web_search" }] };
    const input = [{ role: "user", content: "Search" }];
    await overWebSocket(
      await entrance(chatgpt.origin, [claude]),
      { ...search, input },
      { ...search, input },
    );
    expect(chatgpt.seen).toEqual([native, { ...native, authorization: "Bearer provided-2" }]);
    expect(gateway.seen.every(({ account }) => account === null)).toBe(true);
    expect(JSON.stringify(gateway.seen)).not.toMatch(/provided|client-secret/);
  });
});

describe("WebSocket response.interrupt handling", () => {
  const FIRST_FRAME_ERROR = JSON.stringify({
    type: "error",
    error: {
      message: "Expected a 'response.create' message as the first websocket event.",
      type: "invalid_request_error",
      param: null,
      code: null,
    },
    status: 400,
  });

  function strictNativeUpstream() {
    const seenFrames: unknown[] = [];
    const connections = new WeakSet<object>();
    const server = Bun.serve({
      port: 0,
      fetch(request, serving) {
        if (request.headers.has("upgrade")) {
          serving.upgrade(request);
          return undefined;
        }
        return sse();
      },
      websocket: {
        message(socket, raw) {
          const parsed = JSON.parse(String(raw)) as { type?: string };
          seenFrames.push(parsed);
          if (!connections.has(socket)) {
            connections.add(socket);
            if (parsed.type !== "response.create") {
              socket.send(FIRST_FRAME_ERROR);
              return;
            }
          }
          if (parsed.type === "response.create") {
            socket.send(
              JSON.stringify({ type: "response.created", response: { id: "resp_native" } }),
            );
            socket.send(
              JSON.stringify({
                type: "response.completed",
                response: { id: "resp_native", output: [] },
              }),
            );
          } else if (parsed.type === "response.interrupt") {
            socket.send(
              JSON.stringify({
                type: "response.interrupt.accepted",
                response_id: (parsed as { response_id?: string }).response_id ?? "",
              }),
            );
          }
        },
      },
    });
    exits.push(() => server.stop(true));
    return { origin: server.url.origin, seenFrames };
  }

  it("handles mid-stream response.interrupt on a bridged HTTP route without touching native upstream", async () => {
    const chatgpt = strictNativeUpstream();
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const encoder = new TextEncoder();
    const gateway = upstream(() => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_gw", model: "upstream-m" } })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`,
            ),
          );
          await streamGate;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_gw", model: "upstream-m", output: [] } })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });

    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    const received: Record<string, unknown>[] = [];
    const done = new Promise<void>((resolve, reject) => {
      let sentInterrupt = false;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        received.push(event);
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (event.type === "response.created" && !sentInterrupt) {
          sentInterrupt = true;
          const id = (event.response as { id?: string } | undefined)?.id ?? "";
          socket.send(
            JSON.stringify({
              type: "response.interrupt",
              response_id: id,
              mode: "discard_partial_items",
            }),
          );
          return;
        }
        if (event.type === "response.interrupt.failed") {
          releaseStream();
          return;
        }
        if (event.type === "response.completed") {
          resolve();
        }
      };
    });

    await done;
    expect(chatgpt.seenFrames).toEqual([]);
    expect(received.map((e) => e.type)).toEqual([
      "response.created",
      "response.output_text.delta",
      "response.interrupt.failed",
      "response.completed",
    ]);
  });

  it("handles a late response.interrupt after a bridged HTTP turn completes without opening native upstream", async () => {
    const chatgpt = strictNativeUpstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    const received: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      let step = 0;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        received.push(event);
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (step === 0 && event.type === "response.completed") {
          step = 1;
          socket.send(
            JSON.stringify({
              type: "response.interrupt",
              response_id: "",
              mode: "discard_partial_items",
            }),
          );
          return;
        }
        if (step === 1 && event.type === "response.interrupt.failed") {
          step = 2;
          socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
          return;
        }
        if (step === 2 && event.type === "response.completed") {
          resolve();
        }
      };
    });

    expect(chatgpt.seenFrames).toEqual([]);
    expect(received.map((e) => e.type)).toEqual([
      "response.completed",
      "response.interrupt.failed",
      "response.completed",
    ]);
  });

  it("does not leak a bridged turn's response.interrupt to an already-open native WebSocket", async () => {
    const chatgpt = strictNativeUpstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    const received: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      let step = 0;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        // First turn opens the native WebSocket upstream.
        socket.send(JSON.stringify({ type: "response.create", model: "gpt-6-astra", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        received.push(event);
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (step === 0 && event.type === "response.completed") {
          // Second turn switches to a bridged HTTP route.
          step = 1;
          socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
          return;
        }
        if (step === 1 && event.type === "response.completed") {
          // Interrupt for the bridged turn must NOT reach the open native socket.
          step = 2;
          socket.send(
            JSON.stringify({
              type: "response.interrupt",
              response_id: "",
              mode: "discard_partial_items",
            }),
          );
          return;
        }
        if (step === 2 && event.type === "response.interrupt.failed") {
          resolve();
        }
      };
    });

    expect(chatgpt.seenFrames).toEqual([
      { type: "response.create", model: "gpt-6-astra", input: [] },
    ]);
    expect(received.at(-1)).toMatchObject({
      type: "response.interrupt.failed",
      response_id: "",
    });
  });

  it("forwards response.interrupt to native WebSocket upstream for native turns", async () => {
    const chatgpt = strictNativeUpstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    const received: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      let sentInterrupt = false;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: "response.create", model: "gpt-6-astra", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        received.push(event);
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (event.type === "response.completed" && !sentInterrupt) {
          sentInterrupt = true;
          socket.send(
            JSON.stringify({
              type: "response.interrupt",
              response_id: "resp_native",
              mode: "discard_partial_items",
            }),
          );
          return;
        }
        if (event.type === "response.interrupt.accepted") {
          resolve();
        }
      };
    });

    expect(chatgpt.seenFrames).toEqual([
      { type: "response.create", model: "gpt-6-astra", input: [] },
      {
        type: "response.interrupt",
        response_id: "resp_native",
        mode: "discard_partial_items",
      },
    ]);
    expect(received.at(-1)).toEqual({
      type: "response.interrupt.accepted",
      response_id: "resp_native",
    });
  });

  it("echoes preserved response_id on response.interrupt.failed for stored bridged HTTP routes", async () => {
    const chatgpt = strictNativeUpstream();
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const encoder = new TextEncoder();
    const gateway = upstream(() => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_stored_1", model: "upstream-m" } })}\n\n`,
            ),
          );
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`,
            ),
          );
          await streamGate;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_stored_1", model: "upstream-m", output: [] } })}\n\n`,
            ),
          );
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });

    const origin = await entrance(chatgpt.origin, [
      route(gateway.origin, "routed", { bridge_response_state: "stored" }),
    ]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    let interruptReply: Record<string, unknown> | undefined;
    await new Promise<void>((resolve, reject) => {
      let sentInterrupt = false;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (event.type === "response.created" && !sentInterrupt) {
          sentInterrupt = true;
          const id = (event.response as { id?: string } | undefined)?.id ?? "";
          expect(id).toBe("resp_stored_1");
          socket.send(
            JSON.stringify({
              type: "response.interrupt",
              response_id: id,
              mode: "discard_partial_items",
            }),
          );
          return;
        }
        if (event.type === "response.interrupt.failed") {
          interruptReply = event;
          releaseStream();
          return;
        }
        if (event.type === "response.completed") {
          resolve();
        }
      };
    });

    expect(chatgpt.seenFrames).toEqual([]);
    expect(interruptReply).toMatchObject({
      type: "response.interrupt.failed",
      response_id: "resp_stored_1",
    });
  });

  it("refuses foreign response_id on response.interrupt for remote clients", async () => {
    const chatgpt = strictNativeUpstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    const errorEvent = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.onerror = reject;
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: "response.create", model: "gpt-6-astra", input: [] }));
      };
      let sentInterrupt = false;
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        if (event.type === "response.completed" && !sentInterrupt) {
          sentInterrupt = true;
          socket.send(
            JSON.stringify({
              type: "response.interrupt",
              response_id: "resp_someone_else",
              mode: "discard_partial_items",
            }),
          );
          return;
        }
        if (event.type === "error") resolve(event);
      };
    });

    expect(errorEvent).toMatchObject({
      type: "error",
      status: 400,
      error: { code: "previous_response_not_found" },
    });
    expect(chatgpt.seenFrames).toEqual([
      { type: "response.create", model: "gpt-6-astra", input: [] },
    ]);
  });

  it("ignores a late response.cancel after a bridged HTTP turn completes without opening native upstream", async () => {
    const chatgpt = strictNativeUpstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    await new Promise<void>((resolve, reject) => {
      let step = 0;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (step === 0 && event.type === "response.completed") {
          step = 1;
          socket.send(JSON.stringify({ type: "response.cancel" }));
          socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
          return;
        }
        if (step === 1 && event.type === "response.completed") {
          resolve();
        }
      };
    });

    expect(chatgpt.seenFrames).toEqual([]);
  });

  it("never opens or leaks unknown non-response.create frames to native upstream", async () => {
    const chatgpt = strictNativeUpstream();
    const gateway = upstream();
    const origin = await entrance(chatgpt.origin, [route(gateway.origin, "routed")]);
    const socket = new WebSocket(`${origin.replace("http", "ws")}${RESPONSES}`, {
      headers: CLIENT,
    } as never);
    exits.push(() => socket.close());

    await new Promise<void>((resolve, reject) => {
      let step = 0;
      socket.onerror = reject;
      socket.onclose = () => reject(new Error("socket closed unexpectedly"));
      socket.onopen = () => {
        // 1. Unknown control frame before any response.create (including one carrying a model field).
        socket.send(JSON.stringify({ type: "session.update", model: "routed" }));
        socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
      };
      socket.onmessage = ({ data }) => {
        const event = JSON.parse(String(data)) as Record<string, unknown>;
        if (event.type === "error") {
          reject(new Error(`Unexpected error event: ${String(data)}`));
          return;
        }
        if (step === 0 && event.type === "response.completed") {
          // 2. Unknown future control frame after a bridged HTTP turn.
          step = 1;
          socket.send(JSON.stringify({ type: "response.steer", response_id: "" }));
          socket.send(JSON.stringify({ type: "response.create", model: "gpt-6-astra", input: [] }));
          return;
        }
        if (step === 1 && event.type === "response.completed") {
          // 3. Switch back to bridged HTTP, then send an unknown control frame with native WS open.
          step = 2;
          socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
          return;
        }
        if (step === 2 && event.type === "response.completed") {
          step = 3;
          socket.send(JSON.stringify({ type: "response.steer", response_id: "" }));
          socket.send(JSON.stringify({ type: "response.create", model: "routed", input: [] }));
          return;
        }
        if (step === 3 && event.type === "response.completed") {
          resolve();
        }
      };
    });

    expect(chatgpt.seenFrames).toEqual([
      { type: "response.create", model: "gpt-6-astra", input: [] },
    ]);
  });
});
