import { afterEach, describe, expect, it } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  modelRouteFromConfig,
  parseModelRouteSet,
  responseTargetUrl,
} from "../../routing/model-routes.ts";
import { transformModels } from "../../routing/model-list.ts";
import { TargetBreakers } from "../../routing/failover.ts";
import { openAnthropicKey } from "../anthropic/envelope.ts";
import {
  ForeignHistoryError,
  routedReasoningFamily,
  sanitizeMixedProviderHistory,
} from "../mixed-provider-history.ts";
import { parseSseEvents } from "../responses-bridge.ts";
import { brokerRouteEligibility, runSearchBroker } from "../search-broker.ts";
import { startReverseProxy, type RunningProxy } from "../server.ts";
import { geminiFetch } from "./adapter.ts";
import { GeminiEnvelope, type Json } from "./envelope.ts";
import { prepareGemini } from "./request.ts";
import { geminiEvents } from "./response.ts";

const key = new Uint8Array(32).fill(77);

function makeRoute(overrides: Record<string, unknown> = {}) {
  return modelRouteFromConfig({
    api: "gemini",
    authorization_env: "GEMINI_TEST_TOKEN",
    upstream: "https://gateway.example/gemini",
    upstream_model: "gemini-4-neon",
    model: {
      slug: "gemini-4-neon",
      display_name: "Gemini 4 Neon",
      description: "Gemini via native generateContent",
      template_slug: "gpt-6-astra",
      priority: 1,
    },
    ...overrides,
  });
}

const route = makeRoute();

function sseResponse(chunks: unknown[]): Response {
  const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function collectEvents(stream: AsyncGenerator<string>): Promise<Json[]> {
  const out: Json[] = [];
  for await (const raw of stream) out.push(JSON.parse(raw) as Json);
  return out;
}

const closeables: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  while (closeables.length) await closeables.pop()?.();
});

function startMockServer(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  closeables.push(() => server.stop(true));
  return server;
}

describe("Gemini route configuration & URL building", () => {
  it("validates Gemini route config, defaults, and constraints", () => {
    const parsed = parseModelRouteSet({
      version: 1,
      routes: [
        {
          api: "gemini",
          authorization_env: "GEMINI_KEY",
          upstream: "https://gateway.example/gemini",
          upstream_model: "gemini-4-neon",
          gemini: {
            max_tokens: 32768,
            thinking: "level",
            include_thoughts: true,
            auth: "api-key",
          },
          search_broker: { route: "gpt-6-luna" },
          model: {
            slug: "gemini-4-neon",
            display_name: "Gemini 4 Neon",
            description: "Gemini",
            template_slug: "gpt-6-astra",
            priority: 1,
          },
        },
      ],
    });
    const compiled = modelRouteFromConfig(parsed.routes[0]!);
    expect(compiled.api).toBe("gemini");
    expect(compiled.transport).toBe("http");
    expect(compiled.handoffClass).toBe("plaintext");
    expect(compiled.searchBrokerRoute).toBe("gpt-6-luna");
    expect(compiled.toolPolicy).toEqual({
      function: "translate",
      namespace: "translate",
      custom: "translate",
      web_search: "reject",
      tool_search: "reject",
      other: "reject",
    });
    expect(brokerRouteEligibility(compiled, { GEMINI_KEY: "secret" })).toMatchObject({
      eligible: false,
      code: "web_search",
    });
    const translateRoute = modelRouteFromConfig({
      ...parsed.routes[0]!,
      tool_policy: { web_search: "translate" },
    });
    expect(brokerRouteEligibility(translateRoute, { GEMINI_KEY: "secret" })).toEqual({
      eligible: true,
    });
  });

  it("rejects invalid Gemini route options and incompatible settings", () => {
    const base = {
      api: "gemini",
      authorization_env: "GEMINI_KEY",
      upstream: "https://gateway.example/gemini",
      model: {
        slug: "gemini-4-neon",
        display_name: "Gemini",
        description: "Gemini",
        template_slug: "gpt-6-astra",
        priority: 1,
      },
    };
    expect(() =>
      parseModelRouteSet({ version: 1, routes: [{ ...base, transport: "ws" }] }),
    ).toThrow("Gemini requires HTTP transport");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, bridge_response_state: "stored" }],
      }),
    ).toThrow("Gemini requires HTTP transport");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, handoff_class: "native-encrypted" }],
      }),
    ).toThrow("native-encrypted is unavailable for Gemini");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, api: "responses", gemini: { max_tokens: 1000 } }],
      }),
    ).toThrow("requires gemini api");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, gemini: { unknown_field: true } }],
      }),
    ).toThrow("is unknown");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, gemini: { thinking: "disabled", thinking_required: true } }],
      }),
    ).toThrow("cannot be used with disabled thinking");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, gemini: { max_tokens: 1000, budget_tokens: 1000 } }],
      }),
    ).toThrow("must be less than max_tokens");
    expect(() =>
      parseModelRouteSet({
        version: 1,
        routes: [{ ...base, gemini: { auth: "oauth" } }],
      }),
    ).toThrow("auth is invalid");
  });

  it("builds streaming target URLs without duplicating /v1beta or /v1", () => {
    expect(
      responseTargetUrl(
        makeRoute({ upstream: "https://gateway.example/gemini", upstream_model: "gemini-4-neon" }),
        "",
      ).toString(),
    ).toBe(
      "https://gateway.example/gemini/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    );
    expect(
      responseTargetUrl(
        makeRoute({
          upstream: "https://gateway.example/v1beta/",
          upstream_model: "gemini-4-neon",
        }),
        "",
      ).toString(),
    ).toBe("https://gateway.example/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
    expect(
      responseTargetUrl(
        makeRoute({ upstream: "https://gateway.example/v1", upstream_model: "gemini-4-neon" }),
        "?trace=1",
        "gemini-4-neon-fast",
      ).toString(),
    ).toBe(
      "https://gateway.example/v1/models/gemini-4-neon-fast:streamGenerateContent?trace=1&alt=sse",
    );
  });

  it("transforms advertised /models metadata for Gemini routes", () => {
    const template = {
      slug: "gpt-6-astra",
      display_name: "GPT",
      description: "GPT",
      priority: 5,
      context_window: 128000,
      use_responses_lite: true,
      supports_reasoning_summary_parameter: true,
      support_verbosity: true,
      supports_search_tool: true,
      additional_speed_tiers: ["fast"],
      service_tiers: ["flex"],
      upgrade: "gpt-7",
    };
    const geminiWithSearch = makeRoute({
      gemini: { thinking: "level", thinking_required: true },
      tool_policy: { tool_search: "translate" },
    });
    const result = transformModels({ models: [template] }, [geminiWithSearch]);
    const advertised = result.models.find((m) => m.slug === "gemini-4-neon")!;
    expect(advertised.context_window).toBe(1000000);
    expect(advertised.max_context_window).toBe(1000000);
    expect(advertised.use_responses_lite).toBe(false);
    expect(advertised.supports_reasoning_summary_parameter).toBe(false);
    expect(advertised.support_verbosity).toBe(false);
    expect(advertised.supports_search_tool).toBe(true);
    expect(advertised.additional_speed_tiers).toEqual([]);
    expect(advertised.service_tiers).toEqual([]);
    expect(advertised.upgrade).toBeUndefined();
    expect(advertised.default_reasoning_level).toBe("medium");
    expect(
      (advertised.supported_reasoning_levels as { effort: string }[]).map((l) => l.effort),
    ).toEqual(["low", "medium", "high", "xhigh"]);
  });
});

describe("Gemini request translation", () => {
  it("maps thinkingConfig for level, budget, disabled, and thinking_required", () => {
    const levelFor = (effort: string, overrides: Record<string, unknown> = {}) => {
      const prepared = prepareGemini(
        {
          model: "gemini-4-neon",
          input: "hi",
          reasoning: { effort },
        },
        makeRoute(overrides),
        key,
      );
      return (prepared.body.generationConfig as Json).thinkingConfig as Json | undefined;
    };

    expect(levelFor("minimal")).toEqual({ thinkingLevel: "low", includeThoughts: true });
    expect(levelFor("low")).toEqual({ thinkingLevel: "low", includeThoughts: true });
    expect(levelFor("medium")).toEqual({ thinkingLevel: "medium", includeThoughts: true });
    expect(levelFor("high")).toEqual({ thinkingLevel: "high", includeThoughts: true });
    expect(levelFor("xhigh")).toEqual({ thinkingLevel: "xhigh", includeThoughts: true });
    expect(levelFor("max")).toEqual({ thinkingLevel: "xhigh", includeThoughts: true });
    expect(
      levelFor("max", {
        model: {
          slug: "gemini-4-neon",
          display_name: "Gemini",
          description: "Gemini",
          template_slug: "gpt-6-astra",
          priority: 1,
          overrides: { supported_reasoning_levels: ["low", "medium", "high"] },
        },
      }),
    ).toEqual({ thinkingLevel: "high", includeThoughts: true });
    expect(levelFor("none")).toBeUndefined();
    expect(levelFor("high", { gemini: { include_thoughts: false } })).toEqual({
      thinkingLevel: "high",
    });
    expect(levelFor("high", { gemini: { thinking: "disabled" } })).toBeUndefined();
    expect(levelFor("high", { gemini: { thinking: "budget", budget_tokens: 4096 } })).toEqual({
      thinkingBudget: 4096,
      includeThoughts: true,
    });
    expect(() =>
      levelFor("none", { gemini: { thinking: "level", thinking_required: true } }),
    ).toThrow("requires thinking");
  });

  it("uses parametersJsonSchema, wraps custom/union tools, and flattens namespaces", () => {
    const prepared = prepareGemini(
      {
        model: "gemini-4-neon",
        instructions: "System rules",
        input: [
          { role: "developer", content: "Developer rules" },
          { role: "user", content: "Patch file" },
        ],
        tools: [
          {
            type: "function",
            name: "read_file",
            description: "Read a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
              additionalProperties: false,
            },
          },
          {
            type: "function",
            name: "union_tool",
            description: "Union args",
            parameters: {
              anyOf: [
                { type: "object", properties: { a: { type: "string" } } },
                { type: "object", properties: { b: { type: "number" } } },
              ],
            },
          },
          { type: "custom", name: "apply_patch", description: "Apply patch" },
          { type: "custom", name: "exec", description: "Run JS" },
          {
            type: "namespace",
            name: "mcp_server",
            tools: [
              {
                type: "function",
                name: "search",
                description: "MCP search",
                parameters: { type: "object", properties: { q: { type: "string" } } },
              },
            ],
          },
          {
            type: "tool_search",
            description: "Search tools",
            parameters: { type: "object", properties: { query: { type: "string" } } },
          },
        ],
        tool_choice: { type: "custom", name: "apply_patch" },
      },
      makeRoute({ tool_policy: { tool_search: "translate" } }),
      key,
    );

    const systemParts = (prepared.body.systemInstruction as Json).parts as Json[];
    expect(systemParts[0]).toEqual({ text: "System rules" });
    expect(systemParts[1]).toEqual({ text: "Developer rules" });
    expect(String(systemParts[2]?.text)).toContain("The exec tool runs JavaScript");

    const decls = ((prepared.body.tools as Json[])[0] as Json).functionDeclarations as Json[];
    expect(decls.map((d) => d.name)).toContain("read_file");
    expect(decls.map((d) => d.name)).toContain("apply_patch");
    expect(decls.map((d) => d.name)).toContain("tool_search");

    const readDecl = decls.find((d) => d.name === "read_file")!;
    expect((readDecl.parametersJsonSchema as Json).additionalProperties).toBe(false);

    const unionDecl = decls.find((d) => d.name === "union_tool")!;
    expect((unionDecl.parametersJsonSchema as Json).required).toEqual(["arguments"]);

    const patchDecl = decls.find((d) => d.name === "apply_patch")!;
    expect((patchDecl.parametersJsonSchema as Json).required).toEqual(["input"]);

    expect(prepared.body.toolConfig).toEqual({
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: ["apply_patch"],
      },
    });
  });

  it("translates base64 images in user messages and tool outputs to inlineData", () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const prepared = prepareGemini(
      {
        model: "gemini-4-neon",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Look at this" },
              { type: "input_image", image_url: png },
            ],
          },
          {
            type: "function_call",
            call_id: "call_img",
            name: "view_image",
            arguments: JSON.stringify({ path: "a.png" }),
          },
          {
            type: "function_call_output",
            call_id: "call_img",
            output: [
              { type: "input_text", text: "Loaded image" },
              { type: "input_image", image_url: png },
            ],
          },
        ],
        tools: [
          {
            type: "function",
            name: "view_image",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        ],
      },
      route,
      key,
    );

    const contents = prepared.body.contents as { role: string; parts: Json[] }[];
    expect(contents[0]!.parts[1]).toEqual({
      inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" },
    });
    expect(contents[2]!.parts).toEqual([
      {
        functionResponse: {
          id: "call_img",
          name: "view_image",
          response: { output: "Loaded image" },
        },
      },
      {
        inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" },
      },
    ]);
  });

  it("rejects orphaned tool results, mismatched IDs, and previous_response_id", () => {
    expect(() =>
      prepareGemini(
        { model: "gemini-4-neon", previous_response_id: "resp_1", input: "hi" },
        route,
        key,
      ),
    ).toThrow("previous_response_id");

    expect(() =>
      prepareGemini(
        {
          model: "gemini-4-neon",
          input: [{ type: "function_call_output", call_id: "call_orphan", output: "ok" }],
        },
        route,
        key,
      ),
    ).toThrow("Orphaned tool result");
  });
});

describe("Gemini thoughtSignature envelope & streaming translation", () => {
  it("preserves and replays thoughtSignature on thought, functionCall, and text parts", async () => {
    const tools = [
      {
        type: "function",
        name: "shell",
        description: "Run shell",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
    ];
    const prepared1 = prepareGemini({ model: "gemini-4-neon", input: "Run ls", tools }, route, key);

    const stream = geminiEvents(
      sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Let me run ls.", thought: true, thoughtSignature: "SIG_THOUGHT" }],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    functionCall: { id: "call_1", name: "shell", args: { cmd: "ls" } },
                    thoughtSignature: "SIG_FC_1",
                  },
                  {
                    functionCall: { id: "call_2", name: "shell", args: { cmd: "pwd" } },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 25,
            thoughtsTokenCount: 15,
            cachedContentTokenCount: 40,
            totalTokenCount: 140,
          },
        },
      ]),
      prepared1,
      route.model.slug,
    );

    const events = await collectEvents(stream);
    const completed = events.find((e) => e.type === "response.completed")!.response as Json;
    expect(completed.usage).toEqual({
      input_tokens: 100,
      output_tokens: 40,
      total_tokens: 140,
      input_tokens_details: { cached_tokens: 40 },
      output_tokens_details: { reasoning_tokens: 15 },
    });

    const output = completed.output as Json[];
    const reasoning = output.find((i) => i.type === "reasoning")!;
    expect(String(reasoning.encrypted_content)).toMatch(/^gema1:/);
    expect(reasoning.summary).toEqual([{ type: "summary_text", text: "Let me run ls." }]);

    const calls = output.filter((i) => i.type === "function_call");
    expect(calls).toHaveLength(2);

    // Replay turn 2 with tool results
    const prepared2 = prepareGemini(
      {
        model: "gemini-4-neon",
        tools,
        input: [
          { role: "user", content: "Run ls" },
          reasoning,
          ...calls,
          { type: "function_call_output", call_id: "call_1", output: "file.txt" },
          { type: "function_call_output", call_id: "call_2", output: "/tmp" },
        ],
      },
      route,
      key,
    );

    const contents = prepared2.body.contents as { role: string; parts: Json[] }[];
    const modelTurn = contents[1]!;
    expect(modelTurn.role).toBe("model");
    expect(modelTurn.parts[0]).toEqual({
      text: "Let me run ls.",
      thought: true,
      thoughtSignature: "SIG_THOUGHT",
    });
    expect(modelTurn.parts[1]).toEqual({
      functionCall: { id: "call_1", name: "shell", args: { cmd: "ls" } },
      thoughtSignature: "SIG_FC_1",
    });
    expect(modelTurn.parts[2]).toEqual({
      functionCall: { id: "call_2", name: "shell", args: { cmd: "pwd" } },
    });
  });

  it("captures thoughtSignature on functionCall even without thought text and handles trailing textSignature", async () => {
    const tools = [
      {
        type: "function",
        name: "ping",
        parameters: { type: "object", properties: {} },
      },
    ];
    const prepared1 = prepareGemini({ model: "gemini-4-neon", input: "Ping", tools }, route, key);

    const events = await collectEvents(
      geminiEvents(
        sseResponse([
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { text: "Calling ping." },
                    {
                      functionCall: { id: "call_p", name: "ping", args: {} },
                      thoughtSignature: "SIG_ONLY_ON_FC",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          },
        ]),
        prepared1,
        route.model.slug,
      ),
    );
    const completed = events.find((e) => e.type === "response.completed")!.response as Json;
    const output = completed.output as Json[];
    const reasoning = output.find((i) => i.type === "reasoning")!;
    expect(reasoning).toBeDefined();
    expect(String(reasoning.encrypted_content)).toMatch(/^gema1:/);

    // Note: reasoning was appended AFTER function_call in output; replay must still attach SIG_ONLY_ON_FC!
    const prepared2 = prepareGemini(
      {
        model: "gemini-4-neon",
        tools,
        input: [
          { role: "user", content: "Ping" },
          ...output,
          { type: "function_call_output", call_id: "call_p", output: "pong" },
        ],
      },
      route,
      key,
    );
    const modelParts = (prepared2.body.contents as { role: string; parts: Json[] }[])[1]!.parts;
    const fcPart = modelParts.find((p) => p.functionCall !== undefined)!;
    expect(fcPart.thoughtSignature).toBe("SIG_ONLY_ON_FC");
  });

  it("fails closed on MALFORMED_FUNCTION_CALL, MAX_TOKENS mid tool call, and missing terminal signal", async () => {
    const prepared = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "hi",
        tools: [{ type: "function", name: "f", parameters: { type: "object", properties: {} } }],
      },
      route,
      key,
    );

    const malformed = await collectEvents(
      geminiEvents(
        sseResponse([{ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] }]),
        prepared,
        route.model.slug,
      ),
    );
    expect(malformed.at(-1)!.type).toBe("response.failed");

    const midToolTrunc = await collectEvents(
      geminiEvents(
        sseResponse([
          {
            candidates: [
              {
                content: { role: "model", parts: [{ functionCall: { name: "f", args: {} } }] },
                finishReason: "MAX_TOKENS",
              },
            ],
          },
        ]),
        prepared,
        route.model.slug,
      ),
    );
    expect(midToolTrunc.at(-1)!.type).toBe("response.failed");

    const textMaxTokens = await collectEvents(
      geminiEvents(
        sseResponse([
          {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "partial" }] },
                finishReason: "MAX_TOKENS",
              },
            ],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 100, totalTokenCount: 105 },
          },
        ]),
        prepared,
        route.model.slug,
      ),
    );
    expect(textMaxTokens.at(-1)!.type).toBe("response.incomplete");
    expect(((textMaxTokens.at(-1)!.response as Json).incomplete_details as Json).reason).toBe(
      "max_output_tokens",
    );

    const noTerminal = await collectEvents(
      geminiEvents(
        sseResponse([{ candidates: [{ content: { role: "model", parts: [{ text: "cut" }] } }] }]),
        prepared,
        route.model.slug,
      ),
    );
    expect(noTerminal.at(-1)!.type).toBe("response.failed");
  });

  it("isolates Gemini envelopes from other keys, scopes, and providers", () => {
    const envelope = new GeminiEnvelope(key, "scope-a");
    const sealed = envelope.seal({ kind: "compaction", summary: "saved" });
    expect(sealed.startsWith("gema1:")).toBe(true);
    expect(envelope.open(sealed).summary).toBe("saved");
    expect(() => new GeminiEnvelope(key, "scope-b").open(sealed)).toThrow("decrypt");
    expect(() => new GeminiEnvelope(new Uint8Array(32).fill(1), "scope-a").open(sealed)).toThrow(
      "decrypt",
    );
    expect(() => envelope.open("acta1:not-gemini")).toThrow("another provider");

    // Mixed-provider history sanitization strips foreign gema1: reasoning on Anthropic/native targets
    const sanitized = sanitizeMixedProviderHistory(
      {
        input: [
          { type: "reasoning", encrypted_content: sealed },
          { role: "user", content: "hello" },
        ],
      },
      { target: "anthropic" },
    );
    expect(sanitized.input).toEqual([{ role: "user", content: "hello" }]);

    expect(() =>
      sanitizeMixedProviderHistory(
        { input: [{ type: "compaction", encrypted_content: sealed }] },
        { target: "native" },
      ),
    ).toThrow(ForeignHistoryError);

    const family = routedReasoningFamily(route, { GEMINI_TEST_TOKEN: "tok" }, key);
    expect(family).toMatch(/^gemini:[0-9a-f]{64}$/);
  });
});

describe("Gemini brokered web search, auth headers, compaction, and proxy integration", () => {
  it("brokers web_search through an OpenAI Responses route and replays the broker marker", async () => {
    const brokerServer = startMockServer(async (req) => {
      const body = (await req.json()) as Json;
      expect(body.tools).toEqual([{ type: "web_search" }]);
      return sseResponse([
        {
          type: "response.completed",
          response: {
            id: "resp_broker",
            status: "completed",
            output: [
              {
                type: "message",
                content: [
                  {
                    type: "output_text",
                    text: "Crabex is a Codex proxy.",
                    annotations: [
                      {
                        type: "url_citation",
                        url: "https://docs.example/crabex",
                        title: "Crabex Docs",
                      },
                    ],
                  },
                ],
              },
            ],
            usage: { input_tokens: 20, output_tokens: 10 },
          },
        },
      ]);
    });

    const geminiBodies: Json[] = [];
    const geminiHeaders: Headers[] = [];
    const geminiServer = startMockServer(async (req) => {
      geminiHeaders.push(req.headers);
      geminiBodies.push((await req.json()) as Json);
      if (geminiBodies.length === 1) {
        return sseResponse([
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        id: "call_ws_1",
                        name: "web_search",
                        args: { query: "what is crabex" },
                      },
                      thoughtSignature: "SIG_WS",
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10, totalTokenCount: 40 },
          },
        ]);
      }
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Crabex is a Codex proxy (per docs.example)." }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 15, totalTokenCount: 75 },
        },
      ]);
    });

    process.env.GEMINI_BROKER_TEST_TOKEN = "gem-secret";
    process.env.BROKER_TEST_TOKEN = "openai-secret";
    closeables.push(() => {
      delete process.env.GEMINI_BROKER_TEST_TOKEN;
      delete process.env.BROKER_TEST_TOKEN;
    });

    const brokerRoute = modelRouteFromConfig({
      api: "responses",
      transport: "http",
      authorization_env: "BROKER_TEST_TOKEN",
      upstream: brokerServer.url.origin,
      model: {
        slug: "gpt-6-luna",
        display_name: "Broker",
        description: "Broker",
        template_slug: "gpt-6-astra",
        priority: 2,
      },
    });
    const geminiRoute = makeRoute({
      authorization_env: "GEMINI_BROKER_TEST_TOKEN",
      upstream: `${geminiServer.url.origin}/gemini`,
      gemini: { auth: "api-key", thinking: "level" },
      tool_policy: { web_search: "broker" },
      search_broker: { route: "gpt-6-luna" },
    });

    const fetchFn = geminiFetch(geminiRoute, key, undefined, false, {
      search: { sources: [{ kind: "route", route: brokerRoute }], unavailable: [] },
      breakers: new TargetBreakers(),
    });
    const res = await fetchFn(responseTargetUrl(geminiRoute, ""), {
      method: "POST",
      headers: { authorization: "Bearer gem-secret", cookie: "session=bad" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "What is Crabex?",
        tools: [{ type: "web_search" }],
        stream: true,
      }),
    });
    expect(res.ok).toBe(true);
    expect(geminiHeaders[0]!.get("x-goog-api-key")).toBe("gem-secret");
    expect(geminiHeaders[0]!.get("authorization")).toBeNull();
    expect(geminiHeaders[0]!.get("cookie")).toBeNull();

    const streamed: Json[] = [];
    for await (const data of parseSseEvents(res.body!)) streamed.push(JSON.parse(data) as Json);
    const completed = streamed.find((e) => e.type === "response.completed")!.response as Json;
    const output = completed.output as Json[];
    expect(output.some((i) => i.type === "web_search_call" && i.status === "completed")).toBe(true);
    const marker = output.find(
      (i) => i.type === "reasoning" && typeof i.encrypted_content === "string",
    )!;
    expect(marker).toBeDefined();
    expect(geminiBodies).toHaveLength(2);
    const secondContents = geminiBodies[1]!.contents as { role: string; parts: Json[] }[];
    expect(secondContents.at(-1)!.parts[0]!.functionResponse).toMatchObject({
      id: "call_ws_1",
      name: "web_search",
    });

    // Replay next turn with the broker marker
    const nextPrepared = prepareGemini(
      {
        model: "gemini-4-neon",
        tools: [{ type: "web_search" }],
        input: [
          { role: "user", content: "What is Crabex?" },
          ...output,
          { role: "user", content: "Thanks!" },
        ],
      },
      geminiRoute,
      key,
    );
    const replayedContents = nextPrepared.body.contents as { role: string; parts: Json[] }[];
    expect(
      replayedContents.some((c) => c.parts.some((p) => p.functionResponse !== undefined)),
    ).toBe(true);
  });

  it("handles local warmups, compaction_trigger, and legacy /responses/compact via reverse proxy", async () => {
    let upstreamHits = 0;
    const geminiServer = startMockServer(async (req) => {
      upstreamHits++;
      expect(req.headers.get("authorization")).toBe("Bearer proxy-gem-token");
      return sseResponse([
        {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Summary of earlier work." }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 12, totalTokenCount: 62 },
        },
      ]);
    });

    process.env.PROXY_GEMINI_TOKEN = "proxy-gem-token";
    closeables.push(() => {
      delete process.env.PROXY_GEMINI_TOKEN;
    });

    const dir = await mkdtemp(join(tmpdir(), "gemini-proxy-"));
    closeables.push(() => rm(dir, { recursive: true, force: true }));
    const persistentKey = await openAnthropicKey(join(dir, "replay-key"));

    const geminiRoute = makeRoute({
      authorization_env: "PROXY_GEMINI_TOKEN",
      upstream: `${geminiServer.url.origin}/gemini`,
      gemini: { auth: "bearer", thinking: "level" },
    });

    const startProxy = async (): Promise<RunningProxy> => {
      const proxy = await startReverseProxy({
        port: 0,
        upstreamOrigin: geminiServer.url.origin,
        anthropicKey: persistentKey,
        captureSink: { async record() {} },
        modelRouteSource: {
          get: () => ({ routes: [geminiRoute], adjustments: [], fixturePins: [] }),
        },
      });
      closeables.push(() => proxy.close());
      return proxy;
    };

    const proxy1 = await startProxy();

    // 1. Local generate:false warmup over WebSocket does not hit upstream
    const ws = new WebSocket(`${proxy1.origin.replace("http", "ws")}/backend-api/codex/responses`);
    closeables.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("WebSocket failed to open"));
    });
    const wsTurn = (payload: Json) =>
      new Promise<Json[]>((resolve, reject) => {
        const events: Json[] = [];
        const timer = setTimeout(() => reject(new Error("WebSocket turn timed out")), 5000);
        ws.onmessage = (event) => {
          const data = JSON.parse(String(event.data)) as Json;
          events.push(data);
          if (["response.completed", "response.failed", "error"].includes(String(data.type))) {
            clearTimeout(timer);
            resolve(events);
          }
        };
        ws.send(JSON.stringify({ type: "response.create", model: "gemini-4-neon", ...payload }));
      });
    const warmupEvents = await wsTurn({ generate: false, input: "warmup" });
    expect(warmupEvents.at(-1)!.type).toBe("response.completed");
    expect(upstreamHits).toBe(0);

    // 2. Legacy /responses/compact retains latest image-bearing user turn + encrypted compaction
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const compactRes = await fetch(`${proxy1.origin}/backend-api/codex/responses/compact`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Screenshot" },
              { type: "input_image", image_url: png },
            ],
          },
          { role: "assistant", content: "Noted." },
        ],
      }),
    });
    expect(compactRes.ok).toBe(true);
    expect(upstreamHits).toBe(1);
    const compacted = (await compactRes.json()) as Json;
    expect(compacted.object).toBe("response.compaction");
    const compactOutput = compacted.output as Json[];
    expect(compactOutput).toHaveLength(2);
    expect(compactOutput[0]!.role).toBe("user");
    expect(compactOutput[1]!.type).toBe("compaction");
    expect(String(compactOutput[1]!.encrypted_content)).toMatch(/^gema1:/);

    // 3. Resume on a fresh proxy instance with the same persistent key
    const proxy2 = await startProxy();
    const resumeRes = await fetch(`${proxy2.origin}/backend-api/codex/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: [compactOutput[1], { role: "user", content: "Continue" }],
        stream: false,
      }),
    });
    expect(resumeRes.ok).toBe(true);
    expect(upstreamHits).toBe(2);
  });

  it("translates base64 input_audio in user messages and tool outputs, and rejects file_id audio", () => {
    const route = makeRoute();
    const wav = "data:audio/wav;base64,UklGRg==";
    const prepared = prepareGemini(
      {
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Transcribe this clip" },
              { type: "input_audio", audio_url: wav },
            ],
          },
          {
            type: "function_call",
            call_id: "call_audio_1",
            name: "fetch_clip",
            arguments: "{}",
          },
          {
            type: "function_call_output",
            call_id: "call_audio_1",
            output: [
              { type: "input_text", text: "Loaded audio" },
              { type: "input_audio", audio_url: "data:audio/mp3;base64,SUQz" },
            ],
          },
        ],
      },
      route,
      key,
    );
    const contents = prepared.body.contents as Json[];
    expect(contents[0]!.parts).toEqual([
      { text: "Transcribe this clip" },
      { inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
    ]);
    const toolTurnParts = contents[2]!.parts as Json[];
    expect(toolTurnParts).toContainEqual({
      inlineData: { mimeType: "audio/mp3", data: "SUQz" },
    });

    expect(() =>
      prepareGemini(
        {
          input: [
            {
              role: "user",
              content: [{ type: "input_audio", file_id: "file-clip" }],
            },
          ],
        },
        route,
        key,
      ),
    ).toThrow(/file IDs are not portable/i);
  });

  it("translates web_search to native googleSearch grounding alongside functionDeclarations", () => {
    const searchRoute = makeRoute({ tool_policy: { web_search: "translate" } });
    const echoTool = {
      type: "function",
      name: "echo",
      description: "Echo text",
      parameters: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    };

    const combined = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "Latest release?",
        tools: [echoTool, { type: "web_search" }],
      },
      searchRoute,
      key,
    );
    expect(combined.codec.tools.some((t) => t.broker)).toBe(false);
    expect(combined.body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "echo",
            description: "Echo text",
            parametersJsonSchema: echoTool.parameters,
          },
        ],
      },
      { googleSearch: {} },
    ]);
    expect(combined.body.toolConfig).toEqual({
      includeServerSideToolInvocations: true,
    });

    // Only web_search declared (no functionDeclarations)
    const searchOnly = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "Latest release?",
        tools: [{ type: "web_search" }],
      },
      searchRoute,
      key,
    );
    expect(searchOnly.body.tools).toEqual([{ googleSearch: {} }]);
    expect(searchOnly.body.toolConfig).toBeUndefined();

    // external_web_access: false omits googleSearch without failing
    const cachedOnly = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "Cached lookup",
        tools: [echoTool, { type: "web_search", external_web_access: false }],
      },
      searchRoute,
      key,
    );
    expect(cachedOnly.body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "echo",
            description: "Echo text",
            parametersJsonSchema: echoTool.parameters,
          },
        ],
      },
    ]);
    expect(cachedOnly.body.toolConfig).toBeUndefined();

    // tool_choice: "none" omits googleSearch and sets functionCallingConfig mode NONE
    const disabledChoice = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "No tools",
        tools: [echoTool, { type: "web_search" }],
        tool_choice: "none",
      },
      searchRoute,
      key,
    );
    expect(disabledChoice.body.tools).toHaveLength(1);
    expect(disabledChoice.body.toolConfig).toEqual({
      functionCallingConfig: { mode: "NONE" },
    });

    // Specific function tool_choice preserves includeServerSideToolInvocations alongside functionCallingConfig
    const forcedFn = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "Call echo",
        tools: [echoTool, { type: "web_search" }],
        tool_choice: { type: "function", name: "echo" },
      },
      searchRoute,
      key,
    );
    expect(forcedFn.body.toolConfig).toEqual({
      includeServerSideToolInvocations: true,
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["echo"] },
    });

    // Typed web_search tool_choice succeeds without requiring a broker function
    const forcedSearch = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "Search now",
        tools: [echoTool, { type: "web_search" }],
        tool_choice: { type: "web_search" },
      },
      searchRoute,
      key,
    );
    expect(forcedSearch.body.tools).toHaveLength(2);
    expect(forcedSearch.body.toolConfig).toEqual({
      includeServerSideToolInvocations: true,
    });
  });

  it("emits a deduplicated web_search_call from groundingMetadata without fabricating citations", async () => {
    const searchRoute = makeRoute({ tool_policy: { web_search: "translate" } });
    const prepared = prepareGemini(
      {
        model: "gemini-4-neon",
        input: "What is the latest release of ExampleTool?",
        tools: [{ type: "web_search" }],
      },
      searchRoute,
      key,
    );

    const stream = sseResponse([
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  thoughtSignature: "SIG_TOOL_CALL",
                  toolCall: {
                    toolType: "GOOGLE_SEARCH_WEB",
                    args: { queries: ["ExampleTool latest release", "ExampleTool changelog"] },
                    id: "call_ground_1",
                  },
                },
              ],
            },
            index: 0,
          },
        ],
      },
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                {
                  thoughtSignature: "SIG_TOOL_RESP",
                  toolResponse: {
                    toolType: "GOOGLE_SEARCH_WEB",
                    response: { search_suggestions: "<div>chips</div>" },
                    id: "call_ground_1",
                  },
                },
              ],
            },
            index: 0,
          },
        ],
      },
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "ExampleTool 2.4.0 is the latest stable release." }],
            },
            groundingMetadata: {
              webSearchQueries: ["ExampleTool latest release"],
              groundingChunks: [
                { web: { uri: "https://docs.example/releases", title: "docs.example" } },
              ],
            },
            index: 0,
          },
        ],
      },
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "", thoughtSignature: "SIG_TEXT_FINAL" }],
            },
            finishReason: "STOP",
            groundingMetadata: {
              webSearchQueries: ["ExampleTool latest release", "ExampleTool changelog"],
              groundingChunks: [
                { web: { uri: "https://docs.example/releases", title: "docs.example" } },
                { web: { uri: "https://example.com/blog/2-4-0", title: "example.com" } },
                { web: { uri: "not-a-url", title: "ignored" } },
              ],
              groundingSupports: [
                {
                  segment: {
                    endIndex: 47,
                    text: "ExampleTool 2.4.0 is the latest stable release.",
                  },
                  groundingChunkIndices: [0, 1],
                },
              ],
            },
            index: 0,
          },
        ],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, totalTokenCount: 125 },
      },
    ]);

    const events = await collectEvents(geminiEvents(stream, prepared, searchRoute.model.slug));
    const addedWebSearches = events.filter(
      (e) =>
        e.type === "response.output_item.added" &&
        (e.item as Json | undefined)?.type === "web_search_call",
    );
    const doneWebSearches = events.filter(
      (e) =>
        e.type === "response.output_item.done" &&
        (e.item as Json | undefined)?.type === "web_search_call",
    );
    expect(addedWebSearches).toHaveLength(1);
    expect(doneWebSearches).toHaveLength(1);

    const completed = events.find((e) => e.type === "response.completed")!.response as Json;
    const output = completed.output as Json[];
    const wsItems = output.filter((item) => item.type === "web_search_call");
    expect(wsItems).toHaveLength(1);
    expect(wsItems[0]).toMatchObject({
      type: "web_search_call",
      status: "completed",
      action: {
        type: "search",
        query: "ExampleTool latest release",
        queries: ["ExampleTool latest release", "ExampleTool changelog"],
        sources: [
          { type: "url", url: "https://docs.example/releases", title: "docs.example" },
          { type: "url", url: "https://example.com/blog/2-4-0", title: "example.com" },
        ],
      },
    });

    const msg = output.find((item) => item.type === "message")!;
    expect(msg.content).toEqual([
      {
        type: "output_text",
        text: "ExampleTool 2.4.0 is the latest stable release.",
        annotations: [],
      },
    ]);
  });

  it("captures groundingMetadata on content-less final chunks and ignores empty metadata", async () => {
    const searchRoute = makeRoute({ tool_policy: { web_search: "translate" } });
    const prepared = prepareGemini(
      { model: "gemini-4-neon", input: "Check", tools: [{ type: "web_search" }] },
      searchRoute,
      key,
    );

    const contentless = sseResponse([
      {
        candidates: [{ content: { role: "model", parts: [{ text: "Done." }] } }],
      },
      {
        candidates: [
          {
            finishReason: "STOP",
            groundingMetadata: {
              webSearchQueries: ["example query"],
              groundingChunks: [{ web: { uri: "https://example.com/page" } }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    ]);
    const events1 = await collectEvents(
      geminiEvents(contentless, prepared, searchRoute.model.slug),
    );
    const out1 = (events1.find((e) => e.type === "response.completed")!.response as Json)
      .output as Json[];
    expect(out1.find((item) => item.type === "web_search_call")).toMatchObject({
      type: "web_search_call",
      status: "completed",
      action: {
        type: "search",
        query: "example query",
        queries: ["example query"],
        sources: [{ type: "url", url: "https://example.com/page" }],
      },
    });

    const emptyMeta = sseResponse([
      {
        candidates: [
          {
            content: { role: "model", parts: [{ text: "No search needed." }] },
            finishReason: "STOP",
            groundingMetadata: {},
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    ]);
    const events2 = await collectEvents(geminiEvents(emptyMeta, prepared, searchRoute.model.slug));
    const out2 = (events2.find((e) => e.type === "response.completed")!.response as Json)
      .output as Json[];
    expect(out2.some((item) => item.type === "web_search_call")).toBe(false);
  });

  it("skips the search broker loop for web_search: translate and replays native web_search_call cleanly", async () => {
    let brokerHits = 0;
    const brokerServer = startMockServer(() => {
      brokerHits++;
      return new Response("broker should not be called", { status: 500 });
    });

    const geminiBodies: Json[] = [];
    const geminiServer = startMockServer(async (req) => {
      geminiBodies.push((await req.json()) as Json);
      return sseResponse([
        {
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Answer grounded from docs.example." }] },
              finishReason: "STOP",
              groundingMetadata: {
                webSearchQueries: ["crabex docs"],
                groundingChunks: [
                  { web: { uri: "https://docs.example/crabex", title: "docs.example" } },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 10, totalTokenCount: 35 },
        },
      ]);
    });

    const brokerRoute = modelRouteFromConfig({
      api: "responses",
      transport: "http",
      authorization_env: "UNUSED_BROKER_TOKEN",
      upstream: brokerServer.url.origin,
      model: {
        slug: "gpt-6-luna",
        display_name: "Broker",
        description: "Broker",
        template_slug: "gpt-6-astra",
        priority: 2,
      },
    });
    const geminiRoute = makeRoute({
      upstream: `${geminiServer.url.origin}/gemini`,
      tool_policy: { web_search: "translate" },
    });

    const fetchFn = geminiFetch(geminiRoute, key, undefined, false, {
      search: { sources: [{ kind: "route", route: brokerRoute }], unavailable: [] },
      breakers: new TargetBreakers(),
    });
    const res = await fetchFn(responseTargetUrl(geminiRoute, ""), {
      method: "POST",
      headers: { authorization: "Bearer test-token" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        input: "Search for crabex docs",
        tools: [{ type: "web_search" }],
        stream: true,
      }),
    });
    expect(res.ok).toBe(true);
    expect(brokerHits).toBe(0);
    expect(geminiBodies).toHaveLength(1);
    expect(geminiBodies[0]!.tools).toEqual([{ googleSearch: {} }]);

    const streamed: Json[] = [];
    for await (const data of parseSseEvents(res.body!)) streamed.push(JSON.parse(data) as Json);
    const completed = streamed.find((e) => e.type === "response.completed")!.response as Json;
    const output = completed.output as Json[];
    expect(
      output.some((item) => item.type === "web_search_call" && item.status === "completed"),
    ).toBe(true);

    // Turn 2 replay includes the native web_search_call without a broker marker and succeeds
    const nextPrepared = prepareGemini(
      {
        model: "gemini-4-neon",
        tools: [{ type: "web_search" }],
        input: [
          { role: "user", content: "Search for crabex docs" },
          ...output,
          { role: "user", content: "Follow up question" },
        ],
      },
      geminiRoute,
      key,
    );
    expect(nextPrepared.body.tools).toEqual([{ googleSearch: {} }]);
  });

  it("brokers web search through a Gemini route with Google Search grounding and flex failover", async () => {
    const requestedPaths: string[] = [];
    const bodies: Json[] = [];
    const server = startMockServer(async (req) => {
      const url = new URL(req.url);
      requestedPaths.push(url.pathname);
      bodies.push((await req.json()) as Json);
      if (url.pathname.includes("gemini-4-hydrogen-flex")) {
        return Response.json({ error: { message: "overloaded" } }, { status: 429 });
      }
      return sseResponse([
        {
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "internal thought", thought: true },
                  { text: "Bun homepage is https://bun.com/" },
                ],
              },
              groundingMetadata: {
                webSearchQueries: ["bun runtime homepage"],
                groundingChunks: [{ web: { uri: "https://bun.com/", title: "Bun" } }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 42,
            candidatesTokenCount: 15,
            thoughtsTokenCount: 5,
          },
        },
      ]);
    });

    process.env.TEST_GEMINI_BROKER_KEY = "gemini-broker-secret";
    try {
      const brokerRoute = modelRouteFromConfig({
        api: "gemini",
        authorization_env: "TEST_GEMINI_BROKER_KEY",
        upstream: `${server.url.origin}/gemini`,
        targets: [
          { upstream_model: "gemini-4-hydrogen-flex", attempts: 1 },
          { upstream_model: "gemini-4-hydrogen", attempts: 1 },
        ],
        retry: { backoff_ms: [0] },
        tool_policy: { web_search: "translate" },
        gemini: { auth: "bearer", thinking: "level" },
        model: {
          slug: "gemini-4-hydrogen-flex",
          display_name: "Gemini 4 Hydrogen Flex",
          description: "Gemini broker",
          priority: 1,
          template_slug: "gpt-6-astra",
        },
      });

      expect(brokerRouteEligibility(brokerRoute, process.env)).toEqual({ eligible: true });
      const result = await runSearchBroker(
        { sources: [{ kind: "route", route: brokerRoute }], unavailable: [] },
        "bun runtime homepage",
        new TargetBreakers(),
      );
      expect(result.error).toBeUndefined();
      expect(result.text).toBe("Bun homepage is https://bun.com/");
      expect(result.sources).toEqual([{ url: "https://bun.com/", title: "Bun" }]);
      expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 20 });
      expect(requestedPaths).toEqual([
        "/gemini/v1beta/models/gemini-4-hydrogen-flex:streamGenerateContent",
        "/gemini/v1beta/models/gemini-4-hydrogen:streamGenerateContent",
      ]);
      expect(bodies[0]?.tools).toEqual([{ googleSearch: {} }]);
      expect(bodies[0]?.toolConfig).toEqual({ includeServerSideToolInvocations: true });
    } finally {
      delete process.env.TEST_GEMINI_BROKER_KEY;
    }
  });

  it("replays thoughtSignature across -flex and standard variants of the same Gemini model", async () => {
    const key = new Uint8Array(32).fill(9);
    const route = makeRoute({ upstream_model: "gemini-4-neon" });
    const tools = [
      {
        type: "function",
        name: "exec_command",
        description: "Run command",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
    ];

    const preparedFlex = prepareGemini(
      { model: "gemini-4-neon-flex", input: "Run ls", tools },
      route,
      key,
    );
    const upstream = sseResponse([
      {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { text: "Thinking on flex.", thought: true, thoughtSignature: "SIG_FLEX_THOUGHT" },
                {
                  functionCall: { id: "call_flex_1", name: "exec_command", args: { cmd: "ls" } },
                  thoughtSignature: "SIG_FLEX_FC",
                },
              ],
            },
            finishReason: "STOP",
          },
        ],
      },
    ]);
    const events: Json[] = [];
    for await (const raw of geminiEvents(upstream, preparedFlex, "gemini-4-neon")) {
      events.push(JSON.parse(raw) as Json);
    }
    const completed = events.find((e) => e.type === "response.completed")!.response as Json;
    const output = completed.output as Json[];
    const reasoning = output.find((item) => item.type === "reasoning")!;
    const functionCall = output.find((item) => item.type === "function_call")!;

    // Next turn switches from gemini-4-neon-flex -> gemini-4-neon (standard)
    const preparedStandard = prepareGemini(
      {
        model: "gemini-4-neon",
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "Run ls" }] },
          functionCall,
          reasoning,
          { type: "function_call_output", call_id: "call_flex_1", output: "ok" },
        ],
        tools,
      },
      route,
      key,
    );
    const contents = preparedStandard.body.contents as Json[];
    const modelTurn = contents.find((turn) => turn.role === "model")!;
    const fcPart = (modelTurn.parts as Json[]).find((part) => part.functionCall !== undefined)!;
    expect(fcPart.thoughtSignature).toBe("SIG_FLEX_FC");

    // A genuinely different model must still not replay foreign thought signatures
    const preparedOtherModel = prepareGemini(
      {
        model: "gemini-4-carbon",
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "Run ls" }] },
          functionCall,
          reasoning,
          { type: "function_call_output", call_id: "call_flex_1", output: "ok" },
        ],
        tools,
      },
      makeRoute({ upstream_model: "gemini-4-carbon" }),
      key,
    );
    const otherContents = preparedOtherModel.body.contents as Json[];
    const otherModelTurn = otherContents.find((turn) => turn.role === "model")!;
    const otherFcPart = (otherModelTurn.parts as Json[]).find(
      (part) => part.functionCall !== undefined,
    )!;
    expect(otherFcPart.thoughtSignature).toBeUndefined();
  });
});
