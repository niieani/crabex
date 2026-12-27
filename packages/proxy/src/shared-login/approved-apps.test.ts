import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import type { ApprovedApp } from "../config/approved-apps.ts";
import { parseProxyConfig } from "../config/proxy-config-store.ts";
import { openRotatingCaptureSink } from "../recording/ndjson-capture-sink.ts";
import { openClientKeyStore } from "./client-keys.ts";
import { startSharedLoginListener } from "./listener.ts";
import { testPipeline } from "./test-pipeline.ts";

type Json = Record<string, unknown>;

const HOST_TOKEN = "host-token";
const HOST_ACCOUNT = "host-account";
const SOUND = "connector_example_sound";
const NOTES = "connector_example_notes";

const tool = (app: string, name: string, meta: Json = {}): Json => ({
  name,
  description: `Runs ${name}`,
  inputSchema: { type: "object" },
  _meta: {
    connector_id: app,
    // Display names are not identities: both Apps claim the same one.
    connector_name: "Sound",
    _codex_apps: { resource_uri: `/${app}/link/${name}`, contains_mcp_source: true },
    ...meta,
  },
});
const TOOLS = [
  tool(SOUND, "sound.generate"),
  tool(SOUND, "sound.extend", { "openai/fileParams": ["source"] }),
  tool(NOTES, "notes.read"),
  // Claims the approved App but would run another one's tool.
  tool(SOUND, "sound.disguised", {
    _codex_apps: { resource_uri: `/${NOTES}/link/notes.read` },
  }),
  { name: "anonymous", inputSchema: { type: "object" } },
];
const plugin = (name: string, app: string | null, appIds: string[]): Json => ({
  id: `plugin_${name}`,
  name,
  canonical_app_id: app,
  release: { version: "1.0.0", app_ids: appIds },
});
const PLUGINS = [
  plugin("sound", SOUND, [SOUND]),
  plugin("notes", NOTES, [NOTES]),
  plugin("sound-and-notes", SOUND, [SOUND, NOTES]),
  // Uses the approved App without being its plugin.
  plugin("someone-elses", null, [SOUND]),
  plugin("no-apps", null, []),
];

const exits: Array<() => unknown> = [];
afterEach(async () => {
  for (const exit of exits.splice(0).reverse()) await exit();
});

interface Seen {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: Json;
}

/** A Shared Login host in front of a fake ChatGPT that serves two Apps. */
async function host(approved: ApprovedApp[] = [], options: { capture?: boolean } = {}) {
  const seen: Seen[] = [];
  const failing = { status: 0 };
  let files = 0;
  const chatgpt = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const body = text === "" ? {} : (JSON.parse(text) as Json);
      seen.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        headers: Object.fromEntries(request.headers),
        body,
      });
      if (failing.status !== 0)
        return Response.json({ detail: "owner@example.com" }, { status: failing.status });
      const answer = (result: Json) => Response.json({ jsonrpc: "2.0", id: body.id, result });
      if (url.pathname === "/backend-api/ps/plugins/installed")
        return Response.json({
          plugins: PLUGINS,
          pagination: { limit: 50, next_page_token: null },
        });
      if (url.pathname === "/backend-api/ps/plugins/signing-keys")
        return Response.json({ keys: [] });
      if (url.pathname === "/backend-api/files")
        return Response.json({ file_id: `file_${++files}`, upload_url: "https://blob.example/x" });
      if (url.pathname.endsWith("/uploaded"))
        return Response.json({ status: "success", download_url: "https://blob.example/real" });
      if (body.method === "tools/list") {
        const second = (body.params as Json | undefined)?.cursor === "page-2";
        return answer({
          tools: second ? TOOLS.slice(2) : TOOLS.slice(0, 2),
          ...(second ? {} : { nextCursor: "page-2" }),
          _meta: { "openai/apps": second ? [{ connectorId: NOTES }] : [{ connectorId: SOUND }] },
        });
      }
      if (body.method === "tools/call")
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "clip ready" }] },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream", "set-cookie": "session=secret" } },
        );
      return answer({});
    },
  });
  exits.push(() => chatgpt.stop(true));

  const directory = await mkdtemp(join(tmpdir(), "crabex-approved-apps-"));
  const captures = join(directory, "captures");
  const sink = await openRotatingCaptureSink(captures, {
    retention: { maxAgeDays: 1, maxTotalBytes: 1e9 },
  });
  const settings = { approved };
  const config = () =>
    parseProxyConfig({
      version: 1,
      shared_login: { approved_apps: settings.approved, capture: options.capture ?? true },
    });
  const keys = await openClientKeyStore(join(directory, "client-keys.json"));
  const key = await keys.issue("laptop");
  const log: string[] = [];
  const listener = await startSharedLoginListener({
    host: "127.0.0.1",
    port: 0,
    pipeline: await testPipeline(chatgpt.url.origin, {
      captureSink: sink,
      proxyConfigSource: { get: config },
    }),
    keys,
    login: {
      status: async () => ({ state: "ready", path: "auth.json", detail: "" }),
      credential: async () => ({
        accessToken: HOST_TOKEN,
        accountId: HOST_ACCOUNT,
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
    },
    approvedApps: () => config().shared_login.approved_apps,
    log: (line) => log.push(line),
  });
  exits.push(async () => {
    await listener.close();
    await sink.close();
  });

  const send = (path: string, init: RequestInit = {}, secret = `at-${key.secret}`) =>
    fetch(`${listener.origin}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${secret}`, ...(init.headers as Record<string, string>) },
    });
  const post = (path: string, body: unknown, secret?: string) =>
    send(
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json", "chatgpt-account-id": "forged" },
        body: JSON.stringify(body),
      },
      secret,
    );
  const rpc = async (method: string, params?: Json) => {
    const response = await post("/backend-api/ps/mcp", { jsonrpc: "2.0", id: 1, method, params });
    const text = await response.text();
    return JSON.parse(text.startsWith("{") ? text : text.split("data: ")[1]!) as {
      result?: Json;
      error?: { code: number; message: string };
    };
  };
  return {
    settings,
    seen,
    failing,
    log,
    keys,
    key,
    send,
    post,
    rpc,
    toolNames: async () => ((await rpc("tools/list")).result!.tools as Json[]).map((t) => t.name),
    pluginNames: async () => {
      const response = await send("/backend-api/ps/plugins/installed?limit=50&evil=1");
      return ((await response.json()) as { plugins: Json[] }).plugins.map((p) => p.name);
    },
    calls: () => seen.filter(({ body }) => body.method === "tools/call"),
    captured: async () => {
      const names = await readdir(captures);
      return (await Promise.all(names.map((n) => readFile(join(captures, n), "utf8")))).join("");
    },
  };
}

describe("approved Apps", () => {
  it("offers none by default and asks ChatGPT for nothing", async () => {
    const { toolNames, pluginNames, rpc, post, send, seen } = await host();
    expect(await toolNames()).toEqual([]);
    expect(await pluginNames()).toEqual([]);
    expect((await rpc("tools/call", { name: "sound.generate" })).error?.message).toBe(
      "Unknown tool",
    );
    const upload = { file_name: "a", file_size: 1, use_case: "codex" };
    expect((await post("/backend-api/files", upload)).status).toBe(403);
    expect((await send("/backend-api/ps/plugins/signing-keys")).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("gives Codex a login that says nothing about the host's account", async () => {
    const { send, seen } = await host();
    const response = await send("/authapi/v1/user-auth-credential/whoami");
    expect(await response.json()).toEqual({
      email: null,
      chatgpt_user_id: "crabex-client",
      chatgpt_account_id: "crabex-shared-login",
      chatgpt_plan_type: "unknown",
      chatgpt_account_is_fedramp: false,
    });
    expect(seen).toEqual([]);
  });

  it("lists only an approved App's plugin and tools", async () => {
    const { toolNames, pluginNames, rpc, seen } = await host([{ id: SOUND }]);
    expect(await pluginNames()).toEqual(["sound"]);
    expect(seen[0]!.search).toBe("?limit=50");
    expect(await toolNames()).toEqual(["sound.generate", "sound.extend"]);
    const list = await rpc("tools/list");
    expect(list.result!._meta).toEqual({ "openai/apps": [{ connectorId: SOUND }] });
    expect(JSON.stringify(list)).not.toContain(NOTES);
  });

  it("runs an approved tool with the host's login", async () => {
    const { rpc, calls } = await host([{ id: SOUND }]);
    const params = { name: "sound.generate", arguments: { seconds: 2 } };
    const answer = await rpc("tools/call", params);
    expect(answer.result!.content).toEqual([{ type: "text", text: "clip ready" }]);
    const [call] = calls();
    expect(call!.headers.authorization).toBe(`Bearer ${HOST_TOKEN}`);
    expect(call!.headers["chatgpt-account-id"]).toBe(HOST_ACCOUNT);
    expect((call!.body.params as Json).arguments).toEqual({ seconds: 2 });
  });

  it.each(["notes.read", "sound.disguised", "anonymous", "missing"])(
    "refuses a direct call to %s, the same way whether or not it exists",
    async (name) => {
      const { rpc, calls } = await host([{ id: SOUND }]);
      expect((await rpc("tools/call", { name, arguments: {} })).error).toEqual({
        code: -32602,
        message: "Unknown tool",
      });
      expect(calls()).toEqual([]);
    },
  );

  // Upstream runs the tool `resource_uri` names, whatever `name` says.
  it("never forwards a client's own tool identity", async () => {
    const { post, calls } = await host([{ id: SOUND }]);
    const forged = { resource_uri: `/${NOTES}/link/notes.read` };
    const response = await fetchCall(post, {
      name: "sound.generate",
      arguments: {},
      _meta: {
        _codex_apps: forged,
        "x-codex-turn-metadata": { mcp_request_meta: { _codex_apps: forged } },
        progressToken: 7,
      },
      _codex_apps: forged,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(calls()[0]!.body.params).toEqual({
      name: "sound.generate",
      arguments: {},
      _meta: {
        _codex_apps: {
          resource_uri: `/${SOUND}/link/sound.generate`,
          contains_mcp_source: true,
        },
        progressToken: 7,
      },
    });
  });

  it("can approve single tools of an App", async () => {
    const { toolNames, rpc } = await host([{ id: SOUND, tools: ["sound.generate"] }]);
    expect(await toolNames()).toEqual(["sound.generate"]);
    expect((await rpc("tools/call", { name: "sound.extend" })).error?.message).toBe("Unknown tool");
  });

  it("applies a changed list at once", async () => {
    const { settings, toolNames, pluginNames, rpc } = await host([{ id: SOUND }]);
    expect(await toolNames()).toHaveLength(2);
    settings.approved = [];
    expect(await toolNames()).toEqual([]);
    expect(await pluginNames()).toEqual([]);
    expect((await rpc("tools/call", { name: "sound.generate" })).error).toBeDefined();
  });

  it("keeps resources and every other method out of reach", async () => {
    const { rpc, seen, send } = await host([{ id: SOUND }]);
    expect((await rpc("resources/list")).result).toEqual({ resources: [] });
    expect((await rpc("resources/templates/list")).result).toEqual({ resourceTemplates: [] });
    const uri = "plugin://plugin_notes";
    expect((await rpc("resources/read", { uri })).error?.code).toBe(-32601);
    expect((await rpc("server/discover")).error?.code).toBe(-32601);
    for (const path of [
      "/backend-api/ps/plugins/list",
      "/backend-api/ps/plugins/plugin_notes",
      "/backend-api/ps/apps/batch",
      "/backend-api/wham/usage",
      "/backend-api/files/file_1/download",
    ])
      expect((await send(path)).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("refuses batches and malformed messages", async () => {
    const { post, seen } = await host([{ id: SOUND }]);
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notes.read" } };
    for (const body of [[call], { ...call, jsonrpc: "1.0" }, { ...call, id: {} }, "text"]) {
      const answer = (await (await post("/backend-api/ps/mcp", body)).json()) as Json;
      expect(answer.error).toMatchObject({ code: -32600 });
    }
    expect(seen).toEqual([]);
  });

  it("accepts as file arguments only files the same key uploaded", async () => {
    const { rpc, post, calls, keys } = await host([{ id: SOUND }]);
    const other = await keys.issue("other");
    const extend = (source: unknown) =>
      rpc("tools/call", { name: "sound.extend", arguments: { source } });
    const refused = { code: -32602 };

    expect((await extend({ file_id: "file_of_the_host" })).error).toMatchObject(refused);
    expect((await extend("sediment://file_of_the_host")).error).toMatchObject(refused);
    expect((await post("/backend-api/files/file_of_the_host/uploaded", {})).status).toBe(403);

    const upload = { file_name: "clip.dat", file_size: 5, use_case: "codex" };
    expect((await post("/backend-api/files", { ...upload, parent: "x" })).status).toBe(400);
    const created = (await (await post("/backend-api/files", upload)).json()) as Json;
    const uploaded = `/backend-api/files/${String(created.file_id)}/uploaded`;
    expect((await post(uploaded, {}, other.secret)).status).toBe(403);
    expect((await extend({ file_id: created.file_id })).error).toMatchObject(refused);
    expect((await post(uploaded, {})).status).toBe(200);
    expect(calls()).toEqual([]);

    const forgedUrl = { file_id: created.file_id, download_url: "http://internal.example/" };
    expect((await extend(forgedUrl)).result).toBeDefined();
    expect((calls()[0]!.body.params as Json).arguments).toEqual({
      source: { file_id: created.file_id, download_url: "https://blob.example/real" },
    });
  });

  it("refuses missing and revoked keys", async () => {
    const { send, post, keys, key, seen } = await host([{ id: SOUND }]);
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post("/backend-api/ps/mcp", list, "at-crabex_wrong")).status).toBe(401);
    await keys.revoke(key.id);
    expect((await post("/backend-api/ps/mcp", list)).status).toBe(401);
    expect((await send("/backend-api/ps/plugins/installed")).status).toBe(401);
    expect((await send("/authapi/v1/user-auth-credential/whoami")).status).toBe(401);
    expect(seen).toEqual([]);
  });

  it("passes on an upstream failure's status, not its message", async () => {
    const { send, failing } = await host([{ id: SOUND }]);
    failing.status = 429;
    const response = await send("/backend-api/ps/plugins/installed");
    expect(response.status).toBe(429);
    expect(await response.text()).not.toContain("owner@example.com");
  });

  it("captures calls under the Client Key's name, without the login or the key", async () => {
    const { rpc, captured, key, log } = await host([{ id: SOUND }]);
    await rpc("tools/call", { name: "sound.generate", arguments: { prompt: "a bell" } });
    const text = await captured();
    expect(text).toContain("a bell");
    expect(text).toContain('"laptop"');
    for (const secret of [HOST_TOKEN, HOST_ACCOUNT, key.secret]) {
      expect(text).not.toContain(secret);
      expect(log.join("\n")).not.toContain(secret);
    }
  });

  it("stores nothing with Capture off", async () => {
    const { rpc, captured } = await host([{ id: SOUND }], { capture: false });
    await rpc("tools/call", { name: "sound.generate", arguments: { prompt: "a bell" } });
    expect(await captured()).not.toContain("a bell");
  });
});

function fetchCall(
  post: (path: string, body: unknown) => Promise<Response>,
  params: Json,
): Promise<Response> {
  return post("/backend-api/ps/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params });
}
