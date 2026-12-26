# Crabex

Crabex routes Codex model traffic and observes and transforms the effective context supplied by a Codex harness for an inference request. This glossary covers the context inspector.

## Language

**Probe**:
A deliberately small Codex invocation used to reveal the context supplied under a known model, harness, and project configuration.
_Avoid_: Test session, audit run

**Snapshot**:
The complete effective inference context reconstructed from the linked requests in one Probe.
_Avoid_: Session, capture file

**Context Part**:
A structurally identified message or tool-definition leaf present in a Snapshot. Known harness wrappers may give it a stable identifier; unknown content remains opaque.
_Avoid_: Prompt fragment

**Context Section**:
A recognized Markdown heading subtree, skill entry, or generated tool declaration inside a Context Part. Its identifier is mechanical; its prose is not interpreted.
_Avoid_: Semantic topic

**Tool Registry**:
The deduplicated set of code-mode tool names observed across the linked requests of a Snapshot. Names are grouped mechanically by their double-underscore namespace segments.
_Avoid_: Tool request, MCP session

**Tool Group**:
A Tool Registry namespace prefix whose members share complete double-underscore-delimited name segments. Disabling a Tool Group disables every current member matching that prefix.
_Avoid_: Tool category

**Variant**:
One exact observed value of a Context Part, identified by its content digest and observation conditions.
_Avoid_: Version

**Observation Conditions**:
The model, harness, harness version, and project configuration under which a Variant was captured.
_Avoid_: Environment

**Context Catalog**:
The union of Context Parts and Variants found in all available Snapshots.
_Avoid_: Global prompt

**Transformation**:
An ordered, best-effort mechanical operation that deletes a Context Part or replaces text in selected fields. A Transformation never blocks the proxied request.
_Avoid_: Semantic rewrite, optimizer

**Transformation Execution**:
The observed outcome of one eligible Transformation against one request: hit, miss, or error, with its match count.
_Avoid_: Validation, assertion

**Transformation Scope**:
The Sources, observation conditions and optional stable Codex segment or structured tool definition in which a Transformation is eligible to run. Scope limits where matching occurs; it does not identify the text being changed.
_Avoid_: Filter

**Effective Payload**:
The outbound payload produced after all applicable Transformations have run against an original payload.
_Avoid_: Edited capture

**Drift**:
A structurally familiar Context Part whose exact content is not a known Variant for a strict Transformation.
_Avoid_: Parse failure

**Harness**:
The Codex client that constructs the request context, currently Codex Desktop or Codex TUI.
_Avoid_: Originator, frontend

**Flex Route**:
A model route that prefers OpenAI flex-tier pricing (Batch rates, about half of standard) and may fail over to the regular model. Prompt cache does not survive that switch. See `docs/flex-routes.md`.
_Avoid_: cheap model, batch job

**Error Summary**:
The compact diagnostic kept on a captured upstream failure after retention latches: event type, status, code, message, and model. The full failed payload is not retained.
_Avoid_: error body, failed response

**Upstream Origin**:
The concrete peer that produced an upstream-to-client event: a routed gateway HTTP/WebSocket URL, or the ChatGPT HTTP/WebSocket URL the request would otherwise have used.
_Avoid_: upstream, destination

**Shared Login**:
An optional mode in which this Crabex lends its ChatGPT login to other Codex instances through a separate, allowlisted listener. See `docs/shared-login.md`.
_Avoid_: gateway (that names routed upstreams), relay

**Entrance**:
Where a request enters Crabex: localhost or Shared Login. Capture, Transform and Routes are switched per Entrance. See `docs/switches.md`.
_Avoid_: listener (the socket), Source

**Source**:
Who sent a request: this machine (`local`) or one Client Key. Recorded with every capture and count.
_Avoid_: client, origin

**Client Key**:
A secret issued by Shared Login that a client Codex uses as its API key. Only its hash is stored.
_Avoid_: token, API key (ambiguous with OpenAI keys)
