# Google Gemini routes

Crabex translates Codex's Responses protocol into native Google Gemini
`streamGenerateContent` requests and SSE streams. This works with Gemini API
gateways and direct Gemini endpoints using HTTP/SSE upstreams and either
HTTP/SSE or WebSocket Codex clients.

## Configure a route

Choose **Google Gemini** in Model routes, or add an entry to the local route
file. Keep actual infrastructure configuration in `.crabex/`; the following uses
a reserved example domain.

```json
{
  "version": 1,
  "routes": [
    {
      "api": "gemini",
      "transport": "http",
      "authorization_env": "GEMINI_GATEWAY_TOKEN",
      "upstream": "https://gateway.example/gemini",
      "upstream_model": "gemini-4-neon",
      "gemini": {
        "auth": "bearer",
        "thinking": "level",
        "include_thoughts": true,
        "max_tokens": 65536
      },
      "model": {
        "slug": "gemini-4-neon",
        "display_name": "Gemini 4 Neon",
        "description": "Gemini via native generateContent",
        "template_slug": "gpt-6-astra",
        "priority": 1,
        "overrides": { "context_window": 1000000 }
      }
    }
  ]
}
```

The upstream base may end in `/gemini`, `/v1beta`, or `/v1`; the final request
goes to `${basePath}${hasVersion ? "" : "/v1beta"}/models/<upstream_model>:streamGenerateContent?alt=sse`
without duplicating `/v1beta` or `/v1`. First-party Gemini API routes use
`auth: "api-key"`, which sends `x-goog-api-key` without an `Authorization`
header. Gateway routes usually use `auth: "bearer"` (the default). Codex
cookies, OAuth tokens, account IDs, and OpenAI-specific headers are never
forwarded.

The default output limit is 65536 tokens, including thinking. A caller's smaller
`max_output_tokens` is honored; larger values are capped at the route limit. The
advertised context window defaults to 1000000 and can be overridden via
`model.overrides.context_window`.

## Thinking, tools, and images

In `"level"` mode (the default), Codex reasoning efforts map to Gemini
`thinkingConfig.thinkingLevel`:

- `minimal` / `low` -> `"low"`
- `medium` -> `"medium"`
- `high` -> `"high"`
- `xhigh` -> `"xhigh"`
- `max` -> `"xhigh"` when `supported_reasoning_levels` includes `"xhigh"`, otherwise `"high"`
- `none` -> omits `thinkingConfig` (rejected when `thinking_required: true`)

Set `include_thoughts: true` (default) to request thought summaries in
`thinkingConfig.includeThoughts`. Models using token budgets can set
`thinking: "budget"` with optional `budget_tokens` (kept below `max_tokens`).
`thinking: "disabled"` omits `thinkingConfig` route-wide.

Function calls, parallel calls, namespaces, and custom/freeform tools
(`apply_patch`, code-mode `exec`) are translated in both directions using
`parametersJsonSchema` on `functionDeclarations`. Top-level JSON Schema unions
(`oneOf`, `anyOf`, `allOf`) are wrapped in a required `arguments` object and
unwrapped on response. Hosted tools follow the route policy: `web_search` and
`tool_search` default to `"reject"`, while `tool_search: "translate"`,
`web_search: "translate"` (native Google Search grounding), and
`web_search: "broker"` (using the Codex login, a configured broker route, or both) are
supported.

With `web_search: "translate"`, a declared `web_search` tool (unless
`external_web_access: false` or `tool_choice: "none"`) emits `{ googleSearch: {} }`
in Gemini's `tools` array alongside any `functionDeclarations`, setting
`toolConfig.includeServerSideToolInvocations: true` when combined with function
declarations. Returned `groundingMetadata` (`webSearchQueries` and
`groundingChunks`) is emitted as a single completed Codex `web_search_call`
output item without fabricating citation offsets into assistant text, and skips
the search broker loop. Use `web_search: "broker"` instead when you want to
delegate search to the Codex login or a broker route. See
[Codex tool compatibility](codex-tool-compatibility.md).

Base64 PNG, JPEG, GIF, and WebP images are translated to Gemini `inlineData`
parts in both user messages and tool results (such as `view_image`). OpenAI file
IDs and arbitrary remote image URLs are rejected with an actionable error.

## Resume, thought signatures, and compaction

Responses use an empty response ID, instructing Codex to replay full history
rather than relying on `previous_response_id`. Warmup `generate: false` requests
are answered locally without an upstream call.

Gemini `thoughtSignature` values (whether attached to thought parts, visible
text parts, or `functionCall` parts) are sealed inside an AES-256-GCM
authenticated envelope (`gema1:`) in Codex reasoning `encrypted_content`, bound
to the route slug, upstream URL, and upstream model. On subsequent turns, the
adapter decrypts the envelope and replays each `thoughtSignature` on its
corresponding model part.

The proxy reuses the persistent 32-byte replay key created beside the model
routes file (`<model-routes-file>.anthropic-key`). Back up this key alongside
the route file and Codex sessions.

Both `compaction_trigger` requests and legacy `POST /responses/compact` are
supported. Crabex asks Gemini for a continuation summary and emits a Codex
compaction item containing the encrypted summary. Legacy compaction preserves
the latest image-bearing user turn.

## Streaming and error handling

The adapter translates Gemini SSE chunks into Codex Responses lifecycle events
(`response.created`, `response.output_item.added/done`,
`response.output_text.delta/done`, `response.reasoning_summary_text.delta/done`,
`response.function_call_arguments.*`, `response.completed`) and maps
`usageMetadata` (`promptTokenCount`, `candidatesTokenCount`,
`thoughtsTokenCount`, `cachedContentTokenCount`, `totalTokenCount`).

Streams ending without a terminal signal, `MALFORMED_FUNCTION_CALL`, or
`MAX_TOKENS` mid tool call fail closed rather than completing silently.
`MAX_TOKENS` on text output or content-filter stops (`SAFETY`, `RECITATION`,
`BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`) emit `response.incomplete`.
Structured response formats (`text.format`) are currently rejected.
