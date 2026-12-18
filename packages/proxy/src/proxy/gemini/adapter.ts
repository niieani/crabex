import type { ModelRoute } from "../../routing/model-routes.ts";
import { GeminiRequestError, record } from "./envelope.ts";
import { prepareGemini } from "./request.ts";
import { eventsResponse, geminiEvents } from "./response.ts";
import { brokeredGeminiEvents, type BrokerContext } from "./broker.ts";

/** Fetch-compatible seam: upstream attempts return Responses, before retry/commit inspection. */
export function geminiFetch(
  route: ModelRoute,
  key: Uint8Array,
  signal?: AbortSignal,
  legacyCompact = false,
  broker?: BrokerContext,
) {
  return async (url: URL, init: RequestInit): Promise<Response> => {
    try {
      if (typeof init.body !== "string")
        throw new GeminiRequestError("Expected serialized Responses request");
      const payload: unknown = JSON.parse(init.body);
      if (!record(payload)) throw new GeminiRequestError("Invalid Responses request");
      const prepared = prepareGemini(payload, route, key, legacyCompact);
      const incoming = new Headers(init.headers);
      const headers = new Headers({
        "content-type": "application/json",
        accept: "text/event-stream",
      });
      const authorization = incoming.get("authorization") ?? "";
      if (route.gemini?.auth === "api-key") {
        headers.set("x-goog-api-key", authorization.replace(/^Bearer /, ""));
      } else {
        headers.set("authorization", authorization);
      }
      const requestSignal = init.signal ?? signal;
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(prepared.body),
        signal: requestSignal,
        redirect: "manual",
      });
      if (!response.ok) {
        const rawText = await response.text();
        let message = rawText;
        try {
          const parsed: unknown = JSON.parse(rawText);
          const root = Array.isArray(parsed) ? parsed[0] : parsed;
          if (record(root) && record(root.error) && typeof root.error.message === "string")
            message = root.error.message;
        } catch {
          /* retain upstream error */
        }
        return Response.json(
          {
            error: {
              code: response.status === 429 ? "rate_limit_exceeded" : "upstream_error",
              message,
            },
          },
          { status: response.status },
        );
      }
      const events =
        broker && prepared.codec.tools.some((tool) => tool.broker) && !legacyCompact
          ? brokeredGeminiEvents(response, url, headers, prepared, route.model.slug, broker, signal)
          : geminiEvents(response, prepared, route.model.slug);
      if (payload.stream === true && !legacyCompact) return eventsResponse(events);
      for await (const data of events) {
        const event = JSON.parse(data);
        if (event.type === "response.completed") {
          const result = event.response;
          if (legacyCompact) {
            // Legacy compaction replaces all history; preserve the latest image-bearing user turn.
            const retained = Array.isArray(payload.input)
              ? payload.input
                  .filter(
                    (item) =>
                      record(item) &&
                      item.role === "user" &&
                      Array.isArray(item.content) &&
                      item.content.some((part) => record(part) && part.type === "input_image"),
                  )
                  .slice(-1)
              : [];
            return Response.json({
              id: "",
              object: "response.compaction",
              created_at: result.created_at,
              output: [...retained, ...result.output],
              usage: result.usage,
            });
          }
          return Response.json(result);
        }
        if (event.type === "response.failed" || event.type === "response.incomplete")
          return Response.json(event.response, { status: 502 });
      }
      throw new Error("Gemini stream ended without completion");
    } catch (error) {
      if (error instanceof GeminiRequestError)
        return Response.json(
          { error: { code: "invalid_request_error", message: error.message } },
          { status: error.status },
        );
      throw error;
    }
  };
}
