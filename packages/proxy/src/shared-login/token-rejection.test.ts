import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { openProxyConfigStore } from "../config/proxy-config-store.ts";
import { createSharedLoginApi } from "./api.ts";
import { openClientKeyStore } from "./client-keys.ts";
import { startSharedLoginListener, type SharedLoginListener } from "./listener.ts";
import type { LoginSource } from "./login.ts";
import {
  createLoginRefresher,
  RENEW_AFTER_REJECTION_INTERVAL_MS,
  RETRY_AFTER_FAILURE_MS,
  type LoginRefresher,
} from "./login-refresher.ts";
import { startSharedLoginService } from "./service.ts";
import { testPipeline } from "./test-pipeline.ts";

/**
 * The 2026-12-09 outage: OpenAI revoked the shared access token days before its `exp`, and
 * answered every request with 401 token_expired. The fake upstream does the same to any token
 * listed in `refused`, however far its expiry.
 */
const KEY = "crabex_test";
const REJECTION = JSON.stringify({
  error: { message: "Provided authentication token is expired.", code: "token_expired" },
});
const X_ERROR_JSON = Buffer.from(JSON.stringify({ error: { code: "token_expired" } })).toString(
  "base64",
);

let upstream: Bun.Server<undefined>;
let upstreamOrigin: string;
let refused: Set<string>;
let seenTokens: string[];
let listener: SharedLoginListener | undefined;
const closeables: Array<() => Promise<void>> = [];

beforeEach(() => {
  refused = new Set(["token-1"]);
  seenTokens = [];
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const token = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
      seenTokens.push(token);
      if (refused.has(token))
        return new Response(REJECTION, {
          status: 401,
          headers: { "content-type": "application/json", "x-error-json": X_ERROR_JSON },
        });
      if (request.headers.get("upgrade") === "websocket" && server.upgrade(request))
        return undefined;
      return new Response("data: ok\n\n", { headers: { "content-type": "text/event-stream" } });
    },
    websocket: {
      message: (socket, data) => {
        socket.send(`echo:${String(data)}`);
      },
    },
  });
  upstreamOrigin = upstream.url.origin;
  closeables.push(() => upstream.stop(true));
});

afterEach(async () => {
  await listener?.close();
  listener = undefined;
  await Promise.all(closeables.splice(0).map((close) => close()));
});

/** A Codex home whose renewal hands out the next token, valid for days like the refused one. */
function sharedLogin() {
  let now = Date.parse("2026-12-09T02:30:00Z");
  let generation = 1;
  const expiry = (n: number) => new Date(Date.parse("2026-12-18T00:00:00Z") + n * 1000);
  const login: LoginSource = {
    status: async () => ({
      state: "ready",
      path: "auth.json",
      expiresAt: expiry(generation).toISOString(),
      detail: "ChatGPT login available",
    }),
    credential: async () => {
      const read = {
        accessToken: `token-${generation}`,
        accountId: "account-1",
        expiresAt: expiry(generation).toISOString(),
      };
      codex.afterRead?.();
      codex.afterRead = undefined;
      return read;
    },
  };
  const codex = {
    renewals: 0,
    works: true,
    /** Runs once, right after the next request reads the login. */
    afterRead: undefined as (() => void) | undefined,
    /** Resolves pending renewals; unset renewals finish at once. */
    gate: undefined as Promise<void> | undefined,
    /** Another Codex using the same home renews it, as loginbox's own Codex once did. */
    renewElsewhere: () => {
      generation += 1;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
  const refresher = createLoginRefresher({
    login,
    renew: async () => {
      codex.renewals += 1;
      await codex.gate;
      if (!codex.works) throw new Error("refresh_token_reused");
      generation += 1;
    },
    now: () => now,
    log: () => {},
  });
  return { login, refresher, codex };
}

async function start(login: LoginSource, refresher: LoginRefresher): Promise<string> {
  listener = await startSharedLoginListener({
    host: "127.0.0.1",
    port: 0,
    pipeline: await testPipeline(upstreamOrigin),
    keys: {
      list: () => [{ id: "1", name: "guest", createdAt: "now" }],
      issue: async () => {
        throw new Error("unused");
      },
      revoke: async () => {},
      onRevoke: () => () => {},
      verify: (secret) =>
        secret === KEY ? { id: "1", name: "guest", createdAt: "now" } : undefined,
    },
    login,
    onRejected: (report) => refresher.rejected(report),
    log: () => {},
  });
  return listener.origin;
}

const respond = (origin: string) =>
  fetch(`${origin}/v1/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-example", input: "hello" }),
  });

const handshake = (origin: string) =>
  fetch(`${origin}/v1/responses`, {
    headers: {
      authorization: `Bearer ${KEY}`,
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  });

function openSocket(origin: string): Promise<{ socket: WebSocket; messages: string[] }> {
  return new Promise((resolve, reject) => {
    const url = `${origin.replace("http", "ws")}/v1/responses`;
    // Bun's client accepts headers; the standard constructor type does not declare them.
    const socket = new WebSocket(url, {
      headers: { authorization: `Bearer ${KEY}` },
    } as unknown as string[]);
    const messages: string[] = [];
    socket.onmessage = (event) => messages.push(String(event.data));
    socket.onopen = () => resolve({ socket, messages });
    socket.onerror = () => reject(new Error("WebSocket failed"));
  });
}

describe("Shared Login when the upstream rejects an unexpired token", () => {
  it("renews once for concurrent requests, then sends each again with the new login", async () => {
    const { login, refresher, codex } = sharedLogin();
    let release: () => void = () => {};
    codex.gate = new Promise((resolve) => {
      release = resolve;
    });
    const origin = await start(login, refresher);

    const pending = Array.from({ length: 4 }, () => respond(origin));
    while (seenTokens.length < 4) await Bun.sleep(5);
    release();
    const responses = await Promise.all(pending);

    expect(codex.renewals).toBe(1);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
    expect(await responses[0]?.text()).toBe("data: ok\n\n");
    expect(seenTokens.filter((token) => token === "token-2")).toHaveLength(4);

    const next = await respond(origin);
    expect(next.status).toBe(200);
    expect(codex.renewals).toBe(1);
  });

  it("skips the renewal when another Codex renewed the login first", async () => {
    const { login, refresher, codex } = sharedLogin();
    const origin = await start(login, refresher);
    // The request reads token-1; by the time the rejection arrives, the home has token-2.
    codex.afterRead = codex.renewElsewhere;

    expect((await respond(origin)).status).toBe(200);
    expect(codex.renewals).toBe(0);
    expect(seenTokens).toEqual(["token-1", "token-2"]);
  });

  it("passes the 401 on and waits before trying a failed renewal again", async () => {
    const { login, refresher, codex } = sharedLogin();
    codex.works = false;
    const origin = await start(login, refresher);

    const first = await respond(origin);
    expect(first.status).toBe(401);
    expect(await first.json()).toMatchObject({ error: { code: "token_expired" } });
    expect(codex.renewals).toBe(1);

    expect((await respond(origin)).status).toBe(401);
    codex.advance(RETRY_AFTER_FAILURE_MS - 1);
    expect((await respond(origin)).status).toBe(401);
    expect(codex.renewals).toBe(1);

    codex.works = true;
    codex.advance(1);
    expect((await respond(origin)).status).toBe(200);
    expect(codex.renewals).toBe(2);
  });

  it("does not renew again at once when the upstream also refuses the new login", async () => {
    const { login, refresher, codex } = sharedLogin();
    refused.add("token-2");
    const origin = await start(login, refresher);

    expect((await respond(origin)).status).toBe(401);
    // The renewed login's refusal is recorded, so status and the periodic check know of it.
    expect(refresher.state().rejected).toMatchObject({ code: "token_expired" });
    expect(refresher.annotate(await login.status()).state).toBe("rejected");
    expect((await respond(origin)).status).toBe(401);
    expect(codex.renewals).toBe(1);

    codex.advance(RENEW_AFTER_REJECTION_INTERVAL_MS);
    await refresher.check();
    expect(codex.renewals).toBe(2);
    expect((await respond(origin)).status).toBe(200);
  });

  it("renews on a refused WebSocket upgrade and connects with the new login", async () => {
    const { login, refresher, codex } = sharedLogin();
    const origin = await start(login, refresher);

    const { socket, messages } = await openSocket(origin);
    socket.send(JSON.stringify({ type: "response.create", model: "gpt-example" }));
    while (messages.length === 0) await Bun.sleep(5);
    socket.close();

    expect(codex.renewals).toBe(1);
    // The refused upgrade, the HTTP read of its reason, then the upgrade with the new login.
    expect(seenTokens).toEqual(["token-1", "token-1", "token-2"]);
    expect(messages[0]).toContain("echo:");
  });

  it("answers a refused WebSocket upgrade with the upstream's 401, not 502", async () => {
    const { login, refresher, codex } = sharedLogin();
    codex.works = false;
    const origin = await start(login, refresher);

    const response = await handshake(origin);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-error-json")).toBe(X_ERROR_JSON);
    expect(await response.json()).toMatchObject({ error: { code: "token_expired" } });
  });

  it("reports the rejected login in the status, without token values", async () => {
    const { login, refresher, codex } = sharedLogin();
    codex.works = false;
    const directory = await mkdtemp(join(tmpdir(), "crabex-shared-login-rejection-"));
    const service = await startSharedLoginService({
      config: await openProxyConfigStore(join(directory, "config.json")),
      keys: await openClientKeyStore(join(directory, "client-keys.json")),
      login,
      refresher,
      pipeline: await testPipeline(upstreamOrigin),
      log: () => {},
    });
    closeables.push(() => service.close());
    const api = createSharedLoginApi(service);
    const status = async () => {
      const response = await api(new Request("http://127.0.0.1/__crabex/api/shared-login"), "::1");
      return (await response?.json()) as Record<string, unknown>;
    };
    expect(await status()).toMatchObject({ login: { state: "ready" } });

    const origin = await start(login, refresher);
    expect((await respond(origin)).status).toBe(401);

    const reported = await status();
    expect(reported).toMatchObject({
      login: { state: "rejected", detail: expect.stringContaining("token_expired") },
      renewal: {
        rejected: { at: "2026-12-09T02:30:00.000Z", code: "token_expired" },
        lastFailedAt: "2026-12-09T02:30:00.000Z",
        error: "refresh_token_reused",
      },
    });
    expect(JSON.stringify(reported)).not.toContain("token-1");

    // Once the home holds a login the upstream accepts, the status is ready again.
    codex.works = true;
    codex.advance(RETRY_AFTER_FAILURE_MS);
    expect((await respond(origin)).status).toBe(200);
    const recovered = await status();
    expect(recovered).toMatchObject({ login: { state: "ready" } });
    expect((recovered.renewal as Record<string, unknown>).rejected).toBeUndefined();
  });
});
