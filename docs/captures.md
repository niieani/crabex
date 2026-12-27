# Captures and Probes

Crabex records each request chain it proxies so you can see exactly what Codex
sent to the model: instructions, tools, history, and how your transformations
changed them. Open the UI (`http://127.0.0.1:8765` by default) to browse them.

## What is stored

Captures are append-only NDJSON files under `.crabex/captures` with mode `0600`. The snapshot
cache built from them, `.crabex/snapshot-cache.json`, has the same mode. Request headers are never recorded.

This covers Codex on this machine and, by default, every [Shared Login](shared-login.md) client. If
your sandboxed machines use Shared Login, **their prompts are stored on this host**. To stop that,
turn **Capture** off for Shared Login on the **Connection** page. Capture is
[switched separately](switches.md) for localhost. When it is off for either, the Captures page says
so. Captures made earlier stay until they [expire](#retention).

![The Captures page with Capture off for localhost](assets/switches/captures.png)

New captures retain full payloads only through the first ordinary user message
in a Probe. Later client and upstream events retain metadata—protocol fields,
message roles and stable harness classifications, payload size, usage, and
transformation executions—but no raw payload or effective payload.
Harness-injected messages such as `<environment_context>` do not end the
full-capture window. Existing capture files are not rewritten. To inspect
captures from another directory, start the proxy with an explicit
`--captures <dir>`.

This limit follows Codex conversations over WebSocket, which Codex normally uses. Plain HTTP
requests, such as image generation, are not tied to a conversation: they are stored in full until
the first ordinary user message from the same source over WebSocket since Crabex started.

## Sources

Each event names its **source**: `local` for this machine, or the Client Key it came through.
Captures from before sources were recorded load as local.

The Captures, Live traffic and Usage & cost pages show the source and can be filtered by it: all sources,
Local, All Shared Login, or one Client Key. Data is grouped by the key's name, so a key reissued
under the same name continues its history. A revoked key stays in the filter while it still has data.

Transformations can be limited to the same sources: see
[Transformations for some sources](switches.md#transformations-for-some-sources).

The Captures page uses a lightweight live index and fetches full content only
when opened. Search by model, project, session, or source; filter by source or harness; pause live
updates; or step between captures. **Preview rules** applies the current
transformation set on demand. The retained catalog keeps the newest three
snapshots per source/model/project/harness combination, up to 50 overall; raw captures
are unaffected.

## Retention

The proxy starts a new capture file every UTC day and whenever the current one
reaches 256 MiB. On startup and at each rotation it deletes capture files last
written more than 7 days ago, then the oldest remaining files while the
directory exceeds 2 GiB. The file being written is never deleted. Adjust with
`--capture-retention-days <n>` and `--capture-max-mb <n>`.

Snapshots already in the catalog outlive their capture file, though **Preview
rules** needs the raw capture. Stats are recorded as traffic happens and are
kept in `stats.json` indefinitely, including a daily per-model token ledger
(responses, input, cached, output, and reasoning tokens) served at
`GET /__crabex/api/usage`. Tokens are counted per source, and route and transformation counters
carry a count per source. **Reset counters** on the Model routes page clears
route counters but keeps that ledger. The Usage page filters by source and splits each model's
responses by it.

![Usage per model, split by source](assets/switches/usage.png)

## Run a smoke Probe

A Probe is a trivial one-turn request whose purpose is to reveal the initial
context supplied by the harness. With Codex pointed at Crabex:

```sh
codex exec \
  --ephemeral \
  --model gpt-5.6-luna \
  -c 'model_reasoning_effort="low"' \
  'Reply with exactly: audit-ok'
```

Expected model output: `audit-ok`. The UI then shows the linked prewarm and
inference requests, context parts, tools, token estimates, and
original/effective transformation results.

Codex subprocesses launched from inside Codex Desktop can inherit Desktop
originator identity. Trust the harness shown in the capture; run the Probe from
an independent terminal when specifically testing TUI-scoped transformations.

For the inspector's design and vocabulary, see
[context-inspector.md](context-inspector.md) and [CONTEXT.md](../CONTEXT.md).
