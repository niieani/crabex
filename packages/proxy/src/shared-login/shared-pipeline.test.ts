import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import type { EntranceSwitches } from "../config/entrance-switches.ts";
import { parseProxyConfig } from "../config/proxy-config-store.ts";
import type { Transformation } from "../context/transformation.ts";
import { LoginUnavailableError } from "../proxy/native-login.ts";
import { openSharedPipeline, startLocalEntrance } from "../proxy/server.ts";
import { FileCaptureRepository } from "../recording/capture-repository.ts";
import { openRotatingCaptureSink } from "../recording/ndjson-capture-sink.ts";
import { StatsStore } from "../recording/stats-store.ts";
import { LiveRequestStore } from "../requests/live-request-store.ts";
import { modelRouteFromConfig, type ModelRoute } from "../routing/model-routes.ts";
import { openClientKeyStore } from "./client-keys.ts";
import { startSharedLoginListener } from "./listener.ts";

/** Shared Login and localhost on one pipeline, with fake ChatGPT and gateway upstreams. */
const HOST_TOKEN = "host-token";
const HOST_ACCOUNT = "host-account";
const ROUTE_KEY = "route-secret";
const TRANSPORTS = ["http", "websocket"] as const;
type Transport = (typeof TRANSPORTS)[number];
const ENTRANCES = ["localhost", "shared_login"] as const;
type Entrance = (typeof ENTRANCES)[number];
type Payload = Record<string, unknown>;

const exits: Array<() => unknown> = [];
beforeEach(() => {
  process.env.SHARED_PIPELINE_ROUTE_KEY = ROUTE_KEY;
});
afterEach(async () => {
  for (const exit of exits.splice(0).reverse()) await exit();
  delete process.env.SHARED_PIPELINE_ROUTE_KEY;
});

interface Seen {
  path: string;
  headers: Record<string, string>;
  body: Payload;
  aborted: boolean;
}

const MODELS = [
  {
    slug: "gpt-6-astra",
    display_name: "Astra",
    model_messages: { instructions_template: "before" },
  },
];

let responses = 0;
const completed = (extra: Payload = {}) => ({
  type: "response.completed",
  response: {
    id: `resp-${++responses}`,
    model: "gpt-example",
    output: [],
    usage: { input_tokens: 7, output_tokens: 3 },
    ...extra,
  },
});
const sse = (event: Payload) =>
  new Response(`data: ${JSON.stringify(event)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });

function upstream(answer: (seen: Seen) => Response | undefined = () => undefined) {
  const seen: Seen[] = [];
  const server = Bun.serve<Seen>({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request, serving) {
      const text = await request.text();
      const entry: Seen = {
        path: new URL(request.url).pathname,
        headers: Object.fromEntries(request.headers),
        body: text === "" ? {} : (JSON.parse(text) as Payload),
        aborted: false,
      };
      seen.push(entry);
      request.signal.addEventListener("abort", () => (entry.aborted = true));
      const answered = answer(entry);
      if (answered !== undefined) return answered;
      if (request.headers.has("upgrade")) {
        serving.upgrade(request, { data: entry });
        return undefined;
      }
      if (entry.path.endsWith("/models")) return Response.json({ models: MODELS });
      return sse(completed());
    },
    websocket: {
      message(socket, data) {
        socket.data.body = JSON.parse(String(data)) as Payload;
        socket.send(JSON.stringify(completed()));
      },
    },
  });
  exits.push(() => server.stop(true));
  return { origin: server.url.origin, seen };
}

function route(origin: string, slug: string, extra: Payload = {}): ModelRoute {
  return modelRouteFromConfig({
    authorization_env: "SHARED_PIPELINE_ROUTE_KEY",
    upstream: `${origin}/openai`,
    transport: "http",
    retry: { backoff_ms: [0] },
    model: {
      slug,
      display_name: slug,
      description: slug,
      template_slug: "gpt-6-astra",
      priority: 1,
    },
    ...extra,
  } as Parameters<typeof modelRouteFromConfig>[0]);
}

interface HostOptions {
  routes?: ModelRoute[];
  transformations?: Transformation[];
  routedAgents?: boolean;
}

async function host(chatgptOrigin: string, options: HostOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "crabex-shared-pipeline-"));
  const captures = join(directory, "captures");
  const sink = await openRotatingCaptureSink(captures, {
    retention: { maxAgeDays: 1, maxTotalBytes: 1e9 },
  });
  const stats = await StatsStore.open(join(directory, "stats.json"));
  const liveRequests = new LiveRequestStore();
  let config = parseProxyConfig({
    version: 1,
    appsAuthRelay: true,
    routed_agents: { enabled: options.routedAgents ?? false },
  });
  const proxyConfigSource = { get: () => config, subscribe: () => () => {} };
  const setSwitches = (entrance: Entrance, switches: Partial<EntranceSwitches>) => {
    config = { ...config, [entrance]: { ...config[entrance], ...switches } };
  };
  const shared = await openSharedPipeline({
    upstreamOrigin: chatgptOrigin,
    captureSink: sink,
    stats,
    liveRequests,
    proxyConfigSource,
    sessionCacheDirectory: directory,
    transformationSource: { get: () => options.transformations ?? [] },
    modelRouteSource: {
      get: () => ({ routes: options.routes ?? [], adjustments: [], fixturePins: [] }),
    },
  });
  const local = startLocalEntrance({ port: 0, proxyConfigSource }, shared);
  const keys = await openClientKeyStore(join(directory, "client-keys.json"));
  const log: string[] = [];
  const login = {
    token: HOST_TOKEN,
    available: true,
    /** Set to renew a refused login. */
    renewTo: undefined as string | undefined,
    reports: [] as Payload[],
  };
  const listener = await startSharedLoginListener({
    host: "127.0.0.1",
    port: 0,
    pipeline: shared.pipeline,
    keys,
    login: {
      status: async () => ({ state: "ready", path: "auth.json", detail: "" }),
      credential: async () => {
        if (!login.available) throw new LoginUnavailableError("No login in /home/owner/.codex");
        return { accessToken: login.token, accountId: HOST_ACCOUNT, expiresAt: login.token };
      },
    },
    onRejected: async (report) => {
      login.reports.push({ ...report });
      if (login.renewTo === undefined || report.renew === false) return false;
      login.token = login.renewTo;
      return true;
    },
    log: (line) => log.push(line),
  });
  exits.push(async () => {
    await listener.close();
    await local.close();
    await shared.pipeline.flush();
    await sink.close();
  });
  const captured = async () => {
    const files = await readdir(captures);
    const texts = await Promise.all(files.map((file) => readFile(join(captures, file), "utf8")));
    return texts.join("");
  };
  return {
    directory,
    captures,
    captured,
    events: async () =>
      (await captured())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Payload),
    stats,
    liveRequests,
    keys,
    login,
    log,
    listener,
    local,
    pipeline: shared.pipeline,
    setSwitches,
    async client(name: string) {
      const key = await keys.issue(name);
      return { ...key, base: `${listener.origin}/v1`, headers: bearer(key.secret) };
    },
    localClient: {
      base: `${local.origin}/backend-api/codex`,
      headers: { ...bearer("local-token"), "chatgpt-account-id": "local-account" },
    },
  };
}

const bearer = (secret: string): Record<string, string> => ({ authorization: `Bearer ${secret}` });

interface Client {
  base: string;
  headers: Record<string, string>;
}

interface Answer {
  status: number;
  text: string;
}

async function connect(client: Client, headers: Record<string, string> = {}) {
  const socket = new WebSocket(`${client.base.replace("http", "ws")}/responses`, {
    headers: { ...client.headers, ...headers },
  } as unknown as string[]);
  const messages: string[] = [];
  socket.onmessage = ({ data }) => messages.push(String(data));
  const closed = new Promise<number>((resolve) => {
    socket.onclose = ({ code }) => resolve(code);
  });
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("WebSocket refused"));
  });
  exits.push(() => socket.close());
  const send = (payload: Payload) =>
    socket.send(JSON.stringify({ type: "response.create", ...payload }));
  return { socket, messages, closed, send };
}

/** Sends one turn and gives the final event, or the refusal, whichever transport carried it. */
async function turn(
  transport: Transport,
  client: Client,
  payload: Payload,
  headers: Record<string, string> = {},
): Promise<Answer> {
  if (transport === "http") {
    const response = await fetch(`${client.base}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", ...client.headers, ...headers },
      body: JSON.stringify(payload),
    });
    return { status: response.status, text: await response.text() };
  }
  const { socket, messages, send } = await connect(client, headers);
  send(payload);
  const final = () => messages.find((text) => /"type":"(response\.completed|error)"/.test(text));
  await until(() => final() !== undefined);
  socket.close();
  const text = final()!;
  const event = JSON.parse(text) as { type: string; status?: number };
  return { status: event.type === "error" ? (event.status ?? 0) : 200, text };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

const NATIVE = { model: "gpt-example", input: [], stream: true };
const ROUTED = { ...NATIVE, model: "routed" };
const SESSION = { "session-id": "session-1", "thread-id": "thread-1" };

describe.each(TRANSPORTS)("a Shared Login turn over %s", (transport) => {
  it("appears in captures, stats and live requests under its Client Key, without secrets", async () => {
    const chatgpt = upstream();
    const gateway = upstream();
    const crabex = await host(chatgpt.origin, { routes: [route(gateway.origin, "routed")] });
    const sandbox = await crabex.client("sandbox");
    const source = { kind: "client-key", id: sandbox.id, name: "sandbox" };

    expect((await turn(transport, sandbox, NATIVE)).status).toBe(200);
    expect((await turn(transport, sandbox, ROUTED)).status).toBe(200);
    expect((await turn(transport, crabex.localClient, ROUTED)).status).toBe(200);

    const requests = (await crabex.events()).filter(
      ({ direction }) => direction === "client_to_upstream",
    );
    expect(requests.map((event) => event.source)).toEqual([source, source, { kind: "local" }]);
    const { recent } = crabex.liveRequests.snapshot();
    expect(recent).toHaveLength(3);
    expect(recent.filter((request) => request.source.kind === "client-key")).toHaveLength(2);
    const usage = Object.values(crabex.stats.usageLedger()).flatMap((day) => Object.values(day));
    expect(usage).toContainEqual(
      expect.objectContaining({ source, routeSlug: "routed", inputTokens: 7, outputTokens: 3 }),
    );
    expect(usage).toContainEqual(
      expect.objectContaining({ source: { kind: "local" }, routeSlug: "routed", responses: 1 }),
    );
    // Native usage is counted from WebSocket events; native HTTP answers are only relayed.
    if (transport === "websocket")
      expect(usage).toContainEqual(expect.objectContaining({ source, model: "gpt-example" }));

    await crabex.stats.flush();
    const kept = [
      await crabex.captured(),
      await readFile(join(crabex.directory, "stats.json"), "utf8"),
      JSON.stringify(recent),
      crabex.log.join("\n"),
    ].join("\n");
    for (const secret of [HOST_TOKEN, HOST_ACCOUNT, sandbox.secret, ROUTE_KEY])
      expect(kept).not.toContain(secret);
  });

  it("sends the host login only to ChatGPT, and the Client Key nowhere", async () => {
    const chatgpt = upstream();
    const gateway = upstream();
    const crabex = await host(chatgpt.origin, { routes: [route(gateway.origin, "routed")] });
    const sandbox = await crabex.client("sandbox");
    await turn(transport, sandbox, NATIVE);
    await turn(transport, sandbox, ROUTED);
    expect(chatgpt.seen).toHaveLength(1);
    expect(chatgpt.seen[0]).toMatchObject({
      path: "/backend-api/codex/responses",
      headers: { authorization: `Bearer ${HOST_TOKEN}`, "chatgpt-account-id": HOST_ACCOUNT },
    });
    expect(gateway.seen).toHaveLength(1);
    expect(gateway.seen[0]?.headers.authorization).toBe(`Bearer ${ROUTE_KEY}`);
    expect(JSON.stringify(gateway.seen)).not.toMatch(new RegExp(`${HOST_TOKEN}|${HOST_ACCOUNT}`));
    expect(JSON.stringify([chatgpt.seen, gateway.seen])).not.toContain(sandbox.secret);
  });

  it("uses routes while the host login is unavailable, and hides why ChatGPT is not reachable", async () => {
    const chatgpt = upstream();
    const gateway = upstream();
    const crabex = await host(chatgpt.origin, {
      routes: [
        route(gateway.origin, "routed"),
        route(gateway.origin, "native-first", {
          targets: [{ kind: "native" }, { upstream_model: "fallback" }],
        }),
      ],
    });
    const sandbox = await crabex.client("sandbox");
    crabex.login.available = false;
    expect((await turn(transport, sandbox, ROUTED)).status).toBe(200);
    expect((await turn(transport, sandbox, { ...ROUTED, model: "native-first" })).status).toBe(200);
    expect(gateway.seen).toHaveLength(2);

    const refused = await turn(transport, sandbox, NATIVE);
    expect(refused.status).toBe(503);
    expect(refused.text).toContain("login_unavailable");
    expect(refused.text).not.toContain("/home/owner");
    expect(crabex.log.join("\n")).toContain("/home/owner");
    expect(chatgpt.seen).toEqual([]);
  });

  it("does not tell the client which variable a broken route needs", async () => {
    const crabex = await host(upstream().origin, {
      routes: [route("http://127.0.0.1:1", "routed", { authorization_env: "UNSET_PRIVATE_NAME" })],
    });
    const refused = await turn(transport, await crabex.client("sandbox"), ROUTED);
    expect(refused.status).toBe(502);
    expect(refused.text).not.toContain("UNSET_PRIVATE_NAME");
    expect(crabex.log.join("\n")).toContain("UNSET_PRIVATE_NAME");
  });

  it.each([false, true])(
    "renews a refused login and retries, or passes the refusal on (routes configured: %s)",
    async (withRoutes) => {
      const refusal = { error: { code: "token_expired", message: "expired" } };
      const chatgpt = upstream(({ headers }) =>
        headers.authorization === "Bearer renewed"
          ? undefined
          : Response.json(refusal, { status: 401 }),
      );
      const crabex = await host(chatgpt.origin, {
        routes: withRoutes ? [route("http://127.0.0.1:1", "routed")] : [],
      });
      const sandbox = await crabex.client("sandbox");
      // Without routes the upstream is reached before the upgrade, so its refusal is an HTTP one.
      if (transport === "http" || withRoutes) {
        const refused = await turn(transport, sandbox, NATIVE);
        expect(refused.status).toBe(401);
        expect(refused.text).toContain("token_expired");
      }
      crabex.login.renewTo = "renewed";
      crabex.login.reports.length = 0;
      expect((await turn(transport, sandbox, NATIVE)).status).toBe(200);
      expect(crabex.login.reports).toEqual([{ code: "token_expired", expiresAt: HOST_TOKEN }]);
      expect(chatgpt.seen.at(-1)?.headers.authorization).toBe("Bearer renewed");
    },
  );

  it.each([403, 429])("passes on the upstream's %s", async (status) => {
    const chatgpt = upstream(() =>
      Response.json({ error: { code: "no", message: "No" } }, { status }),
    );
    const crabex = await host(chatgpt.origin, { routes: [route("http://127.0.0.1:1", "routed")] });
    const refused = await turn(transport, await crabex.client("sandbox"), NATIVE);
    expect(refused.status).toBe(status);
    expect(refused.text).toContain('"no"');
  });

  it("searches the web for a routed model with the host login, renewing it when refused", async () => {
    const chatgpt = upstream(({ headers }) =>
      headers.authorization === "Bearer renewed"
        ? undefined
        : Response.json({ error: { code: "token_expired" } }, { status: 401 }),
    );
    let calls = 0;
    const usage = { input_tokens: 1, output_tokens: 1 };
    const gateway = upstream(() =>
      Response.json(
        ++calls === 1
          ? {
              type: "message",
              usage,
              stop_reason: "tool_use",
              content: [{ type: "tool_use", id: "t", name: "web_search", input: { query: "q" } }],
            }
          : {
              type: "message",
              usage,
              stop_reason: "end_turn",
              content: [{ type: "text", text: "ok" }],
            },
      ),
    );
    const crabex = await host(chatgpt.origin, {
      routes: [
        route(gateway.origin, "claude-test", {
          api: "anthropic-messages",
          tool_policy: { web_search: "broker" },
        }),
      ],
    });
    crabex.login.renewTo = "renewed";
    const answer = await turn(transport, await crabex.client("sandbox"), {
      model: "claude-test",
      stream: true,
      input: [{ role: "user", content: "Search" }],
      tools: [{ type: "web_search" }],
    });
    expect(answer.status).toBe(200);
    expect(chatgpt.seen.map(({ headers }) => headers.authorization)).toEqual([
      `Bearer ${HOST_TOKEN}`,
      "Bearer renewed",
    ]);
    expect(crabex.liveRequests.snapshot().recent[0]?.brokerUsage).toMatchObject({ errors: 0 });
    expect(JSON.stringify(gateway.seen)).not.toMatch(/host-token|renewed|host-account/);
  });

  it("keeps session state apart for each key and localhost, even with the same session ids", async () => {
    const message = (role: string, id: string) => ({ type: "message", role, id, content: id });
    const output = [message("assistant", "answer")];
    const gateway = upstream(() => sse(completed({ output })));
    const crabex = await host(upstream().origin, {
      routedAgents: true,
      routes: [
        route(gateway.origin, "routed", {
          bridge_response_state: "stored",
          tool_policy: { tool_search: "translate" },
        }),
      ],
    });
    const first = message("user", "question");
    const replay = { ...ROUTED, input: [first, ...output, message("user", "next")] };
    const previous = () => gateway.seen.at(-1)?.body.previous_response_id;
    const sandbox = await crabex.client("sandbox");
    const other = await crabex.client("other");

    await turn(transport, sandbox, { ...ROUTED, input: [first] }, SESSION);
    for (const client of [other, crabex.localClient]) {
      expect((await turn(transport, client, replay, SESSION)).status).toBe(200);
      expect(previous()).toBeUndefined();
    }
    await turn(transport, sandbox, replay, SESSION);
    expect(previous()).toMatch(/^resp-/);

    // A key reissued under the same name starts afresh.
    await crabex.keys.revoke(sandbox.id);
    await turn(transport, await crabex.client("sandbox"), replay, SESSION);
    expect(previous()).toBeUndefined();

    await crabex.pipeline.flush();
    for (const cache of ["stored-responses", "loaded-tools", "routed-agents"]) {
      const file = await readFile(join(crabex.directory, `${cache}-cache.json`), "utf8");
      // One entry for each of the four holders of these session ids.
      expect((JSON.parse(file) as { entries: unknown[] }).entries).toHaveLength(4);
    }
  });

  it("refuses to continue a response the client did not receive", async () => {
    const chatgpt = upstream();
    const gateway = upstream();
    const crabex = await host(chatgpt.origin, {
      routes: [route(gateway.origin, "routed", { bridge_response_state: "stored" })],
    });
    const sandbox = await crabex.client("sandbox");
    const owner = await turn(transport, crabex.localClient, ROUTED, SESSION);
    const id = /resp-\d+/.exec(owner.text)?.[0];
    expect(id).toBeDefined();
    for (const payload of [
      { ...ROUTED, previous_response_id: id },
      { ...NATIVE, previous_response_id: id },
      { ...ROUTED, input: [{ type: "item_reference", id: "item-1" }] },
    ]) {
      const refused = await turn(transport, sandbox, payload, SESSION);
      expect(refused.status).toBe(400);
      expect(refused.text).toContain("previous_response_not_found");
    }
    expect(gateway.seen).toHaveLength(1);
    expect(chatgpt.seen).toEqual([]);
  });
});

describe("Shared Login on the shared pipeline", () => {
  it("applies transformations, and shows the turn in the captures catalog with its source", async () => {
    const chatgpt = upstream();
    const crabex = await host(chatgpt.origin, {
      transformations: [
        {
          id: "swap",
          name: "swap",
          enabled: true,
          scope: {},
          target: { field: "message_text" },
          operation: { type: "replace", find: "before", replacement: "after" },
        },
      ],
    });
    const input = [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "before" }] },
    ];
    await turn("websocket", await crabex.client("sandbox"), { ...NATIVE, input });
    expect(JSON.stringify(chatgpt.seen[0]?.body)).toContain("after");
    expect(crabex.stats.transformationTelemetry()).toMatchObject([
      { hits: 1, sources: { "client-key:sandbox": 1 } },
    ]);
    const [snapshot] = await new FileCaptureRepository(crabex.captures).list();
    expect(snapshot).toMatchObject({
      source: { kind: "client-key", name: "sandbox" },
      usage: { inputTokens: 7 },
    });
  });

  it("lists routed models", async () => {
    const crabex = await host(upstream().origin, {
      routes: [route("http://127.0.0.1:1", "routed")],
    });
    const sandbox = await crabex.client("sandbox");
    const response = await fetch(`${sandbox.base}/models`, { headers: sandbox.headers });
    const { models } = (await response.json()) as { models: Array<{ slug: string }> };
    expect(models.map(({ slug }) => slug)).toEqual(
      expect.arrayContaining(["routed", "gpt-6-astra"]),
    );
  });

  it("continues a stored response received on the same WebSocket", async () => {
    const gateway = upstream();
    const crabex = await host(upstream().origin, {
      routes: [route(gateway.origin, "routed", { bridge_response_state: "stored" })],
    });
    const { messages, send } = await connect(await crabex.client("sandbox"), SESSION);
    send(ROUTED);
    await until(() => messages.length === 1);
    const id = /resp-\d+/.exec(messages[0]!)?.[0];
    send({ ...ROUTED, previous_response_id: id });
    await until(() => messages.length === 2);
    expect(gateway.seen.at(-1)?.body.previous_response_id).toBe(id);
  });

  it("stops routed work and queued turns when the key is revoked", async () => {
    const gateway = upstream(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) =>
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"response.output_text.delta","delta":"a"}\n\n',
                ),
              ),
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const chatgpt = upstream();
    const crabex = await host(chatgpt.origin, { routes: [route(gateway.origin, "routed")] });
    const sandbox = await crabex.client("sandbox");
    const bystander = await connect(await crabex.client("other"));
    const { messages, send, closed } = await connect(sandbox);
    send(ROUTED);
    send(NATIVE);
    await until(() => messages.length === 1);
    await crabex.keys.revoke(sandbox.id);
    expect(await closed).toBe(1008);
    await until(() => gateway.seen[0]?.aborted === true);
    await Bun.sleep(50);
    expect(chatgpt.seen).toEqual([]);
    expect(crabex.liveRequests.snapshot().active).toEqual([]);
    expect(bystander.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("never lends the host login to localhost's Apps relay", async () => {
    const chatgpt = upstream();
    const crabex = await host(chatgpt.origin);
    const sandbox = await crabex.client("sandbox");
    for (const transport of TRANSPORTS) await turn(transport, sandbox, NATIVE);
    await fetch(`${sandbox.base}/models`, { headers: sandbox.headers });
    // The relay waits for a login to appear, so an unanswered request means it saw none.
    const apps = fetch(`${crabex.local.origin}/backend-api/ps/mcp`, {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(300),
    });
    await expect(apps).rejects.toThrow();
    expect(chatgpt.seen.some(({ path }) => path.includes("/ps/mcp"))).toBe(false);
  });

  it.each(["/__crabex/api/live-requests", "/backend-api/ps/mcp", "/v1/wham/usage", "/"])(
    "does not serve %s to a Client Key",
    async (path) => {
      const chatgpt = upstream();
      const crabex = await host(chatgpt.origin);
      const { headers } = await crabex.client("sandbox");
      expect((await fetch(`${crabex.listener.origin}${path}`, { headers })).status).toBe(403);
      expect(chatgpt.seen).toEqual([]);
    },
  );
});

const BEFORE_AFTER: Transformation = {
  id: "swap",
  name: "swap",
  enabled: true,
  scope: {},
  target: { field: "message_text" },
  operation: { type: "replace", find: "before", replacement: "after" },
};
const ALL_OFF: EntranceSwitches = { capture: false, transform: false, routes: false };
const developer = (text: string) => ({
  type: "message",
  role: "developer",
  content: [{ type: "input_text", text }],
});

/** Every file below a directory, in one string. */
async function written(directory: string): Promise<string> {
  const files = await readdir(directory, { recursive: true, withFileTypes: true });
  const texts = files
    .filter((file) => file.isFile())
    .map((file) => readFile(join(file.parentPath, file.name), "utf8"));
  return (await Promise.all(texts)).join("\n");
}

async function getModels(client: Client) {
  const response = await fetch(`${client.base}/models`, { headers: client.headers });
  const text = await response.text();
  return { text, models: (JSON.parse(text) as { models: Payload[] }).models };
}

const otherEntrance = (entrance: Entrance): Entrance =>
  entrance === "localhost" ? "shared_login" : "localhost";

describe.each(ENTRANCES)("the switches of %s", (entrance) => {
  const clients = async (crabex: Awaited<ReturnType<typeof host>>) => {
    const sandbox = await crabex.client("sandbox");
    return entrance === "localhost"
      ? { switched: crabex.localClient, other: sandbox, source: "local" }
      : { switched: sandbox, other: crabex.localClient, source: "client-key:sandbox" };
  };

  describe.each(TRANSPORTS)("over %s", (transport) => {
    it("Capture off writes no contents, and keeps counting tokens and requests", async () => {
      const gateway = upstream(() =>
        sse(completed({ output: [{ type: "message", id: "m", content: "private-answer" }] })),
      );
      const crabex = await host(upstream().origin, {
        routes: [route(gateway.origin, "routed", { tool_policy: { tool_search: "translate" } })],
        routedAgents: true,
      });
      const { switched, other, source } = await clients(crabex);
      crabex.setSwitches(entrance, { capture: false });
      const loaded = {
        type: "tool_search_output",
        call_id: "search",
        status: "completed",
        tools: [{ type: "function", name: "private_tool", parameters: {} }],
      };
      const input = [developer("private-prompt"), loaded];
      expect((await turn(transport, switched, { ...ROUTED, input }, SESSION)).status).toBe(200);
      expect((await turn(transport, switched, { ...NATIVE, input }, SESSION)).status).toBe(200);
      await crabex.pipeline.flush();
      await crabex.stats.flush();
      expect(JSON.stringify(gateway.seen)).toContain("private_tool");
      expect(await written(crabex.directory)).not.toMatch(/private/);
      expect(await crabex.events()).toEqual([]);
      expect(crabex.stats.routingTelemetry()).toMatchObject([
        { routeSlug: "routed", count: 1, sources: { [source]: 1 } },
      ]);
      const usage = Object.values(crabex.stats.usageLedger()).flatMap((day) => Object.values(day));
      expect(usage).toContainEqual(
        expect.objectContaining({ routeSlug: "routed", responses: 1, inputTokens: 7 }),
      );
      if (transport === "websocket")
        expect(usage).toContainEqual(
          expect.objectContaining({ model: "gpt-example", responses: 1, inputTokens: 7 }),
        );

      await turn(transport, other, { ...ROUTED, input }, SESSION);
      expect(await crabex.captured()).toContain("private-prompt");
    });

    it("Transform off runs no transformation", async () => {
      const chatgpt = upstream();
      const crabex = await host(chatgpt.origin, { transformations: [BEFORE_AFTER] });
      const { switched, other } = await clients(crabex);
      crabex.setSwitches(entrance, { transform: false });
      // Codex sends no `type` over HTTP, so there only model instructions are transformed.
      const seenBy = async (client: Client) => {
        if (transport === "http") return (await getModels(client)).text;
        await turn(transport, client, { ...NATIVE, input: [developer("before")] });
        return JSON.stringify(chatgpt.seen.at(-1)?.body);
      };
      expect(await seenBy(switched)).toContain("before");
      expect(crabex.stats.transformationTelemetry()).toEqual([]);
      expect(await seenBy(other)).toContain("after");
      crabex.setSwitches(entrance, { transform: true });
      expect(await seenBy(switched)).toContain("after");
    });

    it("Routes off sends every model to ChatGPT and lists no routed model", async () => {
      const chatgpt = upstream();
      const gateway = upstream();
      const crabex = await host(chatgpt.origin, { routes: [route(gateway.origin, "routed")] });
      const { switched, other } = await clients(crabex);
      crabex.setSwitches(entrance, { routes: false });
      expect((await turn(transport, switched, ROUTED)).status).toBe(200);
      expect(gateway.seen).toEqual([]);
      expect(chatgpt.seen.at(-1)?.body.model).toBe("routed");
      expect((await getModels(switched)).models.map(({ slug }) => slug)).toEqual(["gpt-6-astra"]);

      expect((await turn(transport, other, ROUTED)).status).toBe(200);
      expect(gateway.seen).toHaveLength(1);
      expect((await getModels(other)).models.map(({ slug }) => slug)).toContain("routed");
    });

    it("all three off is a plain relay", async () => {
      const chatgpt = upstream();
      const crabex = await host(chatgpt.origin, {
        routes: [route("http://127.0.0.1:1", "routed")],
        transformations: [BEFORE_AFTER],
        routedAgents: true,
      });
      const { switched } = await clients(crabex);
      crabex.setSwitches(entrance, ALL_OFF);
      const payload = { ...ROUTED, service_tier: "priority", input: [developer("before")] };
      const answer = await turn(transport, switched, payload, SESSION);
      expect(chatgpt.seen.at(-1)?.body).toEqual(
        transport === "http" ? payload : { type: "response.create", ...payload },
      );
      expect(answer.text).toContain(`"id":"resp-${responses}"`);
      expect((await getModels(switched)).text).toBe(JSON.stringify({ models: MODELS }));
      expect(await crabex.events()).toEqual([]);
    });
  });

  it("apply to a WebSocket that is already open", async () => {
    const chatgpt = upstream();
    const gateway = upstream();
    const crabex = await host(chatgpt.origin, {
      transformations: [BEFORE_AFTER],
      routes: [
        route(gateway.origin, "routed"),
        route(gateway.origin, "routed-socket", { transport: "ws" }),
      ],
    });
    const { switched } = await clients(crabex);
    const input = [developer("before")];
    const socketRoute = { ...ROUTED, model: "routed-socket", input };
    const { messages, send, socket } = await connect(switched);
    const next = async (payload: Payload) => {
      const count = messages.length;
      send(payload);
      await until(() => messages.length > count);
    };

    await next(socketRoute);
    expect(gateway.seen).toHaveLength(1);
    const captured = (await crabex.events()).length;
    crabex.setSwitches(entrance, ALL_OFF);
    await next(socketRoute);
    await next({ ...ROUTED, input });
    expect(gateway.seen).toHaveLength(1);
    expect(chatgpt.seen).toHaveLength(1);
    expect(JSON.stringify(chatgpt.seen[0]?.body)).toContain("before");
    expect(await crabex.events()).toHaveLength(captured);
    // Two turns went to ChatGPT, and count as that rather than as the route's.
    const usage = Object.values(crabex.stats.usageLedger()).flatMap((day) => Object.values(day));
    expect(usage.find(({ routeSlug }) => routeSlug === undefined)?.responses).toBe(2);
    expect(socket.readyState).toBe(WebSocket.OPEN);

    crabex.setSwitches(entrance, { capture: true, transform: true, routes: true });
    await next({ ...ROUTED, input });
    expect(gateway.seen).toHaveLength(2);
    expect(JSON.stringify(gateway.seen[1]?.body)).toContain("after");
    expect((await crabex.events()).length).toBeGreaterThan(captured);
  });

  it("Routes turned on reach a WebSocket opened without them", async () => {
    const gateway = upstream();
    const crabex = await host(upstream().origin, { routes: [route(gateway.origin, "routed")] });
    const { switched } = await clients(crabex);
    crabex.setSwitches(entrance, { routes: false });
    const { messages, send } = await connect(switched);
    crabex.setSwitches(entrance, { routes: true });
    send(ROUTED);
    await until(() => messages.length === 1);
    expect(gateway.seen).toHaveLength(1);
  });

  it("leave the other entrance alone", async () => {
    const crabex = await host(upstream().origin);
    const { other } = await clients(crabex);
    crabex.setSwitches(entrance, ALL_OFF);
    crabex.setSwitches(otherEntrance(entrance), { transform: false });
    await turn("http", other, NATIVE);
    expect(await crabex.events()).not.toEqual([]);
  });
});

describe.each(TRANSPORTS)("a transformation's source target over %s", (transport) => {
  it.each([
    { sources: undefined, reached: ["local", "sandbox", "other"] },
    { sources: ["local"], reached: ["local"] },
    { sources: ["shared-login"], reached: ["sandbox", "other"] },
    { sources: ["client-key:sandbox"], reached: ["sandbox"] },
    { sources: ["local", "client-key:other"], reached: ["local", "other"] },
    { sources: ["client-key:revoked"], reached: [] },
  ])("$sources reaches $reached", async ({ sources, reached }) => {
    const chatgpt = upstream();
    const crabex = await host(chatgpt.origin, {
      transformations: [{ ...BEFORE_AFTER, scope: sources === undefined ? {} : { sources } }],
    });
    const targets: Record<string, Client> = {
      local: crabex.localClient,
      sandbox: await crabex.client("sandbox"),
      other: await crabex.client("other"),
    };
    const changed: string[] = [];
    for (const [name, client] of Object.entries(targets)) {
      let text: string;
      if (transport === "http") ({ text } = await getModels(client));
      else {
        await turn(transport, client, { ...NATIVE, input: [developer("before")] });
        text = JSON.stringify(chatgpt.seen.at(-1)?.body);
      }
      if (text.includes("after")) changed.push(name);
    }
    expect(changed).toEqual(reached);
    if (transport === "websocket")
      expect(crabex.stats.transformationTelemetry().map(({ hits }) => hits)).toEqual(
        reached.length === 0 ? [] : [reached.length],
      );
  });

  it("follows a key reissued under the same name", async () => {
    const crabex = await host(upstream().origin, {
      transformations: [{ ...BEFORE_AFTER, scope: { sources: ["client-key:sandbox"] } }],
    });
    await crabex.keys.revoke((await crabex.client("sandbox")).id);
    expect((await getModels(await crabex.client("sandbox"))).text).toContain("after");
  });
});
