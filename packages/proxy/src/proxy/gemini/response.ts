import { randomUUID } from "node:crypto";
import { parseSseEvents } from "../responses-bridge.ts";
import { normalizeToolCallId, type MappedTool } from "../tool-codec.ts";
import { record, text, type Json } from "./envelope.ts";
import type { PreparedGemini } from "./request.ts";

const MAX_STREAM_BYTES = 32 * 1024 * 1024;
const CONTENT_FILTER_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
]);

interface OutputEntry {
  kind: "reasoning" | "message" | "tool" | "web_search";
  item: Json;
  outputIndex: number;
  tool?: MappedTool;
}

export interface GeminiBrokerUse {
  itemId: string;
  id: string;
  name: string;
  input: Json;
  query: string;
  thoughtSignature?: string;
}

function partThoughtSignature(part: Json): string | undefined {
  const direct = part.thoughtSignature ?? part.thought_signature;
  return typeof direct === "string" && direct.length > 0 ? direct : undefined;
}

/** Incremental Gemini SSE/JSON translator into Codex Responses lifecycle events. */
export class GeminiResponse {
  readonly output: Json[] = [];
  readonly brokerUses: GeminiBrokerUse[] = [];
  private readonly entries: OutputEntry[] = [];
  private readonly rawModelParts: Json[] = [];
  private readonly thoughts: { text: string; thoughtSignature?: string }[] = [];
  private readonly callSignatures: Record<string, string> = {};
  private readonly groundingQueries: string[] = [];
  private readonly groundingSources: { type: "url"; url: string; title?: string }[] = [];
  private readonly seenGroundingUrls = new Set<string>();
  private textSignature: string | undefined;
  private reasoningEntry: OutputEntry | undefined;
  private reasoningText = "";
  private activeMessage: { entry: OutputEntry; text: string; rawPart: Json } | undefined;
  private usageMeta: Json = {};
  private sequence = 0;
  private started = false;
  private ended = false;
  private finishReason: string | undefined;
  private sawAnyFrame = false;
  private sawTerminalSignal = false;
  private toolCallsStarted = 0;
  private bytes = 0;
  private readonly createdAt = Math.floor(Date.now() / 1000);
  private readonly prepared: PreparedGemini;
  private readonly slug: string;

  constructor(prepared: PreparedGemini, slug: string) {
    this.prepared = prepared;
    this.slug = slug;
  }

  modelParts(): Json[] {
    return structuredClone(this.rawModelParts);
  }

  private event(type: string, fields: Json = {}): string {
    return JSON.stringify({ type, sequence_number: this.sequence++, ...fields });
  }

  private response(status: string): Json {
    const prompt = Number(this.usageMeta.promptTokenCount ?? 0);
    const cached = Number(this.usageMeta.cachedContentTokenCount ?? 0);
    const candidates = Number(this.usageMeta.candidatesTokenCount ?? 0);
    const thoughts = Number(this.usageMeta.thoughtsTokenCount ?? 0);
    const output = candidates + thoughts;
    const total = Number(this.usageMeta.totalTokenCount ?? prompt + output);
    return {
      id: "",
      object: "response",
      created_at: this.createdAt,
      model: this.slug,
      status,
      output: this.output,
      usage: {
        input_tokens: prompt,
        output_tokens: output,
        total_tokens: total,
        input_tokens_details: { cached_tokens: cached },
        output_tokens_details: { reasoning_tokens: thoughts },
      },
    };
  }

  private ensureReasoningItem(events: string[]): OutputEntry {
    if (this.reasoningEntry) return this.reasoningEntry;
    const outputIndex = this.output.length;
    const itemId = `rs_${randomUUID()}`;
    const item: Json = { type: "reasoning", id: itemId, summary: [] };
    this.output.push(item);
    this.reasoningEntry = { kind: "reasoning", item, outputIndex };
    this.entries.push(this.reasoningEntry);
    if (!this.prepared.compact) {
      events.push(
        this.event("response.output_item.added", {
          output_index: outputIndex,
          item: structuredClone(item),
        }),
        this.event("response.reasoning_summary_part.added", {
          output_index: outputIndex,
          item_id: itemId,
          summary_index: 0,
          part: { type: "summary_text", text: "" },
        }),
      );
    }
    return this.reasoningEntry;
  }

  private ensureMessageItem(events: string[]): { entry: OutputEntry; text: string; rawPart: Json } {
    if (this.activeMessage) return this.activeMessage;
    const outputIndex = this.output.length;
    const itemId = `msg_${randomUUID()}`;
    const item: Json = {
      type: "message",
      id: itemId,
      role: "assistant",
      status: "in_progress",
      content: [{ type: "output_text", text: "", annotations: [] }],
    };
    this.output.push(item);
    const entry: OutputEntry = { kind: "message", item, outputIndex };
    this.entries.push(entry);
    const rawPart: Json = { text: "" };
    this.rawModelParts.push(rawPart);
    this.activeMessage = { entry, text: "", rawPart };
    if (!this.prepared.compact) {
      events.push(
        this.event("response.output_item.added", {
          output_index: outputIndex,
          item: structuredClone(item),
        }),
        this.event("response.content_part.added", {
          output_index: outputIndex,
          item_id: itemId,
          content_index: 0,
          part: { type: "output_text", text: "", annotations: [] },
        }),
      );
    }
    return this.activeMessage;
  }

  private collectGrounding(raw: unknown): void {
    if (!record(raw)) return;
    if (Array.isArray(raw.webSearchQueries)) {
      for (const query of raw.webSearchQueries) {
        if (typeof query !== "string") continue;
        const trimmed = query.trim();
        if (trimmed && !this.groundingQueries.includes(trimmed)) {
          this.groundingQueries.push(trimmed);
        }
      }
    }
    if (Array.isArray(raw.groundingChunks)) {
      for (const chunk of raw.groundingChunks) {
        if (!record(chunk) || !record(chunk.web)) continue;
        const uri = typeof chunk.web.uri === "string" ? chunk.web.uri.trim() : "";
        if (!/^https?:\/\//.test(uri) || this.seenGroundingUrls.has(uri)) continue;
        this.seenGroundingUrls.add(uri);
        const title = typeof chunk.web.title === "string" ? chunk.web.title.trim() : "";
        this.groundingSources.push({
          type: "url",
          url: uri,
          ...(title ? { title } : {}),
        });
      }
    }
  }

  accept(chunk: Json): string[] {
    if (this.ended) throw new Error("Event received after Gemini stream ended");
    this.bytes += Buffer.byteLength(JSON.stringify(chunk));
    if (this.bytes > MAX_STREAM_BYTES) throw new Error("Gemini response exceeds 32 MiB");
    this.sawAnyFrame = true;

    if (chunk.error !== undefined) {
      this.ended = true;
      const err = record(chunk.error) ? chunk.error : {};
      const status = typeof err.status === "string" ? err.status : "";
      const httpCode = typeof err.code === "number" ? err.code : 0;
      const code =
        status === "RESOURCE_EXHAUSTED" || httpCode === 429
          ? "rate_limit_exceeded"
          : status === "UNAVAILABLE" || httpCode === 503
            ? "upstream_overloaded"
            : "upstream_error";
      return [
        this.event("response.failed", {
          response: {
            ...this.response("failed"),
            error: { code, message: text(err.message, "Gemini stream failed") },
          },
        }),
      ];
    }

    const events: string[] = [];
    if (!this.started) {
      this.started = true;
      events.push(this.event("response.created", { response: this.response("in_progress") }));
    }

    if (record(chunk.usageMetadata)) {
      this.usageMeta = { ...this.usageMeta, ...chunk.usageMetadata };
      this.sawTerminalSignal = true;
    }

    const rawCandidates = chunk.candidates;
    if (rawCandidates === undefined || rawCandidates === null) return events;
    if (!Array.isArray(rawCandidates)) throw new Error("Invalid Gemini candidates field");
    if (rawCandidates.length === 0) return events;

    const candidate = rawCandidates[0];
    if (!record(candidate)) throw new Error("Invalid Gemini candidate");

    if (typeof candidate.finishReason === "string" && candidate.finishReason.length > 0) {
      this.finishReason = candidate.finishReason;
      this.sawTerminalSignal = true;
    }

    this.collectGrounding(candidate.groundingMetadata);

    const rawContent = candidate.content;
    if (rawContent === undefined || rawContent === null) return events;
    if (!record(rawContent)) {
      if (Array.isArray(rawContent) && rawContent.length === 0) return events;
      throw new Error("Invalid Gemini candidate content");
    }

    const rawParts = rawContent.parts;
    if (rawParts === undefined || rawParts === null) return events;
    if (!Array.isArray(rawParts)) throw new Error("Invalid Gemini content parts");

    for (const rawPart of rawParts) {
      if (!record(rawPart)) throw new Error("Invalid Gemini content part");
      const sig = partThoughtSignature(rawPart);

      if (rawPart.thought === true) {
        const piece = typeof rawPart.text === "string" ? rawPart.text : "";
        if (piece || sig) {
          this.thoughts.push({ text: piece, ...(sig ? { thoughtSignature: sig } : {}) });
          this.rawModelParts.push({
            text: piece,
            thought: true,
            ...(sig ? { thoughtSignature: sig } : {}),
          });
        }
        if (piece) {
          const entry = this.ensureReasoningItem(events);
          this.reasoningText += piece;
          if (!this.prepared.compact) {
            events.push(
              this.event("response.reasoning_summary_text.delta", {
                item_id: entry.item.id,
                output_index: entry.outputIndex,
                summary_index: 0,
                delta: piece,
              }),
            );
          }
        }
        continue;
      }

      if (rawPart.functionCall !== undefined && rawPart.functionCall !== null) {
        if (!record(rawPart.functionCall)) throw new Error("Invalid Gemini functionCall part");
        const fc = rawPart.functionCall;
        if (typeof fc.name !== "string" || fc.name.trim().length === 0)
          throw new Error("Gemini functionCall lacks a valid name");
        const tool = this.prepared.codec.byWire(fc.name);
        if (!tool) throw new Error(`Gemini returned unknown tool: ${fc.name}`);
        const args = fc.args === undefined ? {} : fc.args;
        if (!record(args)) throw new Error("Gemini functionCall arguments are not a JSON object");

        this.activeMessage = undefined;
        this.toolCallsStarted++;
        const rawId =
          typeof fc.id === "string" && fc.id.trim().length > 0
            ? fc.id
            : `call_${randomUUID().slice(0, 8)}`;
        const callId = normalizeToolCallId(rawId);

        if (sig) this.callSignatures[callId] = sig;

        this.rawModelParts.push({
          functionCall: { id: callId, name: tool.wire, args },
          ...(sig ? { thoughtSignature: sig } : {}),
        });

        const addedItem: Json = {
          ...this.prepared.codec.decode({ name: tool.wire, callId }),
          id: tool.broker ? `ws_${randomUUID()}` : `fc_${randomUUID()}`,
          status: "in_progress",
          ...(tool.plaintextMessage ? { encrypted_function_args: [] } : {}),
        };
        const decoded = this.prepared.codec.decode({ name: tool.wire, callId, input: args });
        const outputIndex = this.output.length;
        this.output.push(addedItem);
        const entry: OutputEntry = { kind: "tool", item: addedItem, outputIndex, tool };
        this.entries.push(entry);

        if (!this.prepared.compact) {
          events.push(
            this.event("response.output_item.added", {
              output_index: outputIndex,
              item: structuredClone(addedItem),
            }),
          );
        }

        if (tool.broker) {
          addedItem.action = decoded.action;
          const query = args.query;
          if (typeof query !== "string" || !query.trim())
            throw new Error("Gemini web_search requires a non-empty query");
          this.brokerUses.push({
            itemId: String(addedItem.id),
            id: callId,
            name: tool.wire,
            input: args,
            query,
            ...(sig ? { thoughtSignature: sig } : {}),
          });
        } else if (tool.custom) {
          addedItem.input = decoded.input;
        } else {
          addedItem.arguments = decoded.arguments;
        }
        addedItem.status = "completed";
        continue;
      }

      if (typeof rawPart.text === "string") {
        if (sig) this.textSignature = sig;
        if (rawPart.text.length > 0) {
          const msg = this.ensureMessageItem(events);
          msg.text += rawPart.text;
          msg.rawPart.text = msg.text;
          if (sig) msg.rawPart.thoughtSignature = sig;
          msg.entry.item.content = [{ type: "output_text", text: msg.text, annotations: [] }];
          if (!this.prepared.compact) {
            events.push(
              this.event("response.output_text.delta", {
                item_id: msg.entry.item.id,
                output_index: msg.entry.outputIndex,
                content_index: 0,
                delta: rawPart.text,
              }),
            );
          }
        } else if (sig && this.activeMessage) {
          this.activeMessage.rawPart.thoughtSignature = sig;
        }
      }
    }

    return events;
  }

  complete(): string[] {
    if (this.ended) return [];
    this.ended = true;
    if (!this.sawAnyFrame || !this.sawTerminalSignal) {
      throw new Error("Gemini stream ended without a terminal signal");
    }
    if (
      this.finishReason === "MALFORMED_FUNCTION_CALL" ||
      this.finishReason === "UNEXPECTED_TOOL_CALL"
    ) {
      throw new Error(`Gemini terminated with ${this.finishReason}`);
    }
    if (this.finishReason === "MAX_TOKENS" && this.toolCallsStarted > 0) {
      throw new Error("Gemini response truncated mid tool call (MAX_TOKENS)");
    }
    if (this.finishReason === "MAX_TOKENS") {
      return [
        this.event("response.incomplete", {
          response: {
            ...this.response("incomplete"),
            incomplete_details: { reason: "max_output_tokens" },
          },
        }),
      ];
    }
    if (this.finishReason && CONTENT_FILTER_REASONS.has(this.finishReason)) {
      return [
        this.event("response.incomplete", {
          response: {
            ...this.response("incomplete"),
            incomplete_details: { reason: "content_filter" },
          },
        }),
      ];
    }
    if (this.finishReason && this.finishReason !== "STOP") {
      throw new Error(`Unsupported Gemini finishReason: ${this.finishReason}`);
    }

    if (this.prepared.compact) {
      const summary = this.entries
        .filter((entry) => entry.kind === "message")
        .map((entry) => {
          const parts = Array.isArray(entry.item.content) ? (entry.item.content as Json[]) : [];
          return parts.map((part) => text(part.text)).join("");
        })
        .join("\n");
      if (!summary.trim()) throw new Error("Gemini returned an empty compaction summary");
      this.output.splice(0, this.output.length, {
        id: `cmp_${randomUUID()}`,
        type: "compaction",
        encrypted_content: this.prepared.envelope.seal({ kind: "compaction", summary }),
      });
      return [
        this.event("response.output_item.added", { output_index: 0, item: this.output[0] }),
        this.event("response.output_item.done", { output_index: 0, item: this.output[0] }),
        this.event("response.completed", { response: this.response("completed") }),
      ];
    }

    const events: string[] = [];
    const hasThoughtState =
      this.thoughts.length > 0 ||
      this.textSignature !== undefined ||
      Object.keys(this.callSignatures).length > 0;
    if (hasThoughtState) {
      if (!this.reasoningEntry) {
        const outputIndex = this.output.length;
        const item: Json = { type: "reasoning", id: `rs_${randomUUID()}`, summary: [] };
        this.output.push(item);
        this.reasoningEntry = { kind: "reasoning", item, outputIndex };
        this.entries.push(this.reasoningEntry);
        events.push(
          this.event("response.output_item.added", {
            output_index: outputIndex,
            item: structuredClone(item),
          }),
        );
      }
      this.reasoningEntry.item.summary = this.reasoningText
        ? [{ type: "summary_text", text: this.reasoningText }]
        : [];
      this.reasoningEntry.item.encrypted_content = this.prepared.envelope.seal({
        kind: "thought",
        model: this.prepared.model,
        ...(this.thoughts.length > 0 ? { thoughts: this.thoughts } : {}),
        ...(this.textSignature ? { textSignature: this.textSignature } : {}),
        ...(Object.keys(this.callSignatures).length > 0
          ? { callSignatures: this.callSignatures }
          : {}),
      });
    }

    if (this.groundingQueries.length > 0 || this.groundingSources.length > 0) {
      const action: Json = {
        type: "search",
        ...(this.groundingQueries.length > 0
          ? {
              query: this.groundingQueries[0],
              queries: [...this.groundingQueries],
            }
          : {}),
        ...(this.groundingSources.length > 0
          ? { sources: this.groundingSources.map((source) => ({ ...source })) }
          : {}),
      };
      const outputIndex = this.output.length;
      const item: Json = {
        type: "web_search_call",
        id: `ws_${randomUUID()}`,
        status: "completed",
        action,
      };
      this.output.push(item);
      const entry: OutputEntry = { kind: "web_search", item, outputIndex };
      this.entries.push(entry);
      events.push(
        this.event("response.output_item.added", {
          output_index: outputIndex,
          item: structuredClone(item),
        }),
      );
    }

    for (const entry of this.entries) {
      const fields = { output_index: entry.outputIndex, item_id: entry.item.id };
      if (entry.kind === "message") {
        entry.item.status = "completed";
        const part = (entry.item.content as Json[])[0]!;
        events.push(
          this.event("response.output_text.done", {
            ...fields,
            content_index: 0,
            text: part.text,
          }),
          this.event("response.content_part.done", { ...fields, content_index: 0, part }),
        );
      } else if (entry.kind === "tool") {
        if (entry.tool?.custom) {
          events.push(
            this.event("response.custom_tool_call_input.delta", {
              ...fields,
              delta: entry.item.input,
            }),
            this.event("response.custom_tool_call_input.done", {
              ...fields,
              input: entry.item.input,
            }),
          );
        } else if (entry.tool && !entry.tool.search && !entry.tool.broker) {
          events.push(
            this.event("response.function_call_arguments.delta", {
              ...fields,
              delta: entry.item.arguments,
            }),
            this.event("response.function_call_arguments.done", {
              ...fields,
              arguments: entry.item.arguments,
            }),
          );
        }
      } else if (entry.kind === "reasoning" && this.reasoningText) {
        events.push(
          this.event("response.reasoning_summary_text.done", {
            ...fields,
            summary_index: 0,
            text: this.reasoningText,
          }),
        );
      }
      events.push(
        this.event("response.output_item.done", {
          output_index: entry.outputIndex,
          item: entry.item,
        }),
      );
    }

    events.push(this.event("response.completed", { response: this.response("completed") }));
    return events;
  }

  failure(error: unknown): string {
    return this.event("response.failed", {
      response: {
        ...this.response("failed"),
        error: {
          code: "upstream_error",
          message: error instanceof Error ? error.message : String(error),
        },
      },
    });
  }
}

export async function* geminiEvents(
  response: Response,
  prepared: PreparedGemini,
  slug: string,
  state = new GeminiResponse(prepared, slug),
): AsyncGenerator<string> {
  try {
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      if (!response.body) throw new Error("Missing Gemini response body");
      for await (const data of parseSseEvents(response.body)) {
        const chunk: unknown = JSON.parse(data);
        if (!record(chunk)) throw new Error("Invalid Gemini SSE chunk");
        yield* state.accept(chunk);
        if (chunk.error !== undefined) return;
      }
    } else {
      const parsed: unknown = await response.json();
      const chunks = Array.isArray(parsed) ? parsed : [parsed];
      for (const chunk of chunks) {
        if (!record(chunk)) throw new Error("Invalid Gemini JSON response");
        yield* state.accept(chunk);
        if (chunk.error !== undefined) return;
      }
    }
    yield* state.complete();
  } catch (error) {
    yield state.failure(error);
  }
}

export function eventsResponse(events: AsyncGenerator<string>): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await events.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(`data: ${next.value}\n\n`));
      },
      async cancel() {
        await events.return(undefined);
      },
    }),
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } },
  );
}
