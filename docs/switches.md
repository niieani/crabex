# Capture, Transform and Routes switches

Crabex has two entrances: **localhost**, for Codex on the same machine, and
[Shared Login](shared-login.md), for Codex on other machines. Each has three switches on the
**Connection** page. Requests from both go through the same pipeline, so a switch means the same for
each. All are on by default, and changes apply at once, also to open WebSockets.
A request already in progress finishes under the old setting.

| Switch    | When it is off for an entrance                                                                                                                      |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Capture   | Requests and responses are not stored. Token, request and route counts continue, and so do live requests. Existing captures stay until they expire. |
| Transform | None of your transformations run.                                                                                                                   |
| Routes    | Model routes are neither used nor listed. Model adjustments, fixture models and routed agents are off too. Every request goes to ChatGPT.           |

![The Shared Login switches on the Connection page](assets/switches/connection.png)

With all three off, Crabex relays requests as they came. Two things still change a request:

- `routing_only_fast_mode`, if you set it in the proxy config, still removes Fast from requests to
  ChatGPT.
- Encrypted reasoning that a model route produced is still removed from a conversation that moves to
  ChatGPT, which could not read it.

For Shared Login, the checks on what a key can reach always apply. While its switches are on, the
host stores client prompts (Capture), and clients can spend the API keys configured on the host
through model routes, without seeing them (Routes).

![The Captures page for a Client Key without captures](assets/switches/capture-off.png)

While Capture is off, Crabex keeps the tool definitions and agent names it needs between requests in
memory only. It still saves the last model list and Codex config bundle, which hold no conversation
content. A conversation that started while Capture was off is stored as metadata only after you turn
it on again, because later requests repeat the earlier turns.

## Proxy config

The switches are saved in the proxy config. Missing ones are on, so older files keep working:

```json
{
  "version": 1,
  "localhost": { "capture": true, "transform": true, "routes": true },
  "shared_login": { "enabled": true, "capture": false, "transform": true, "routes": true }
}
```

Through the local API, change them with `PUT /__crabex/api/proxy-config`
(`{"localhost":{"capture":false}}`) and `PUT /__crabex/api/shared-login` (`{"capture":false}`).
Only the fields you send change.

## Transformations for some sources

A transformation applies to all traffic unless you choose a **Source** for it, in the editor or
later on the Transformations page. In `transformations.json` this is `scope.sources`, a list with
any of:

| Value               | Applies to                         |
| ------------------- | ---------------------------------- |
| `local`             | Codex on this machine              |
| `shared-login`      | Every Client Key                   |
| `client-key:<name>` | The Client Key with that name only |

![Choosing the sources of a transformation](assets/switches/transformation-source.png)

For example, with this scope a transformation runs only for Shared Login clients, such as your
sandboxed machines:

```json
"scope": { "sources": ["shared-login"] }
```

A source is combined with the rest of the scope, such as the model or project: all of them must
match. Turning **Transform** off for an entrance stops every transformation there, whatever its
target.

Transformations change messages and tools only in requests sent over WebSocket, which Codex normally
uses. For requests over HTTP, they only change the model list.

Previews and match counts follow the target. A key is matched by name, so a key you revoke and issue
again under the same name keeps its transformations. A target whose key is revoked stays in the list
as "no active key", and you can change it.
