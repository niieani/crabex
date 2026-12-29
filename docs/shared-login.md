# Shared Login

Shared Login lets other Codex instances use the ChatGPT login of one Crabex host. Each instance
gets a **Client Key**, which works as its API key. Those machines hold no ChatGPT credential, so
an agent running there cannot read the login or use the rest of the ChatGPT backend. It reaches none
of your ChatGPT Apps and connectors, except any you [approve](approved-apps.md).

For example, use it for personal sandboxing: your own sandboxed machines, such as VMs or containers,
use Codex without holding your ChatGPT login.

Shared Login is off by default. It runs on its own listener, separate from the UI and local API, and
that listener never serves them. Requests that pass its checks are handled like those from Codex on
the host.

> [!IMPORTANT]
> With Shared Login on, these are on by default:
>
> - **The host stores client prompts.** To stop that, turn **Capture** off for Shared Login.
> - **Clients can use the host's model routes, which spend its configured API keys.** Clients never
>   see the keys. To stop that, turn **Routes** off for Shared Login.
>
> Both switches are on the **Connection** page. Before version 1.3.0, Shared Login traffic was
> neither stored nor routed: see [Upgrading](upgrading.md#130-shared-login-traffic-is-stored-and-routed).

## Set up the host

1. Sign in to Codex on the host. By default Crabex reads the login from the `--codex-config`
   directory (`$CODEX_HOME` or `~/.codex`). To share a dedicated login, use
   `--shared-login-codex-home <dir>` and sign in there with
   `CODEX_HOME=<dir> codex login --device-auth`.
2. On the **Connection** page, under **Shared Login**:
   1. Turn it on.
   2. Choose where it listens. **This machine only** is the default, at `127.0.0.1:8766`.
   3. Turn off [**Capture**, **Transform** or **Routes**](switches.md) if you don't want them for
      clients.
   4. Generate a key for each client.
3. The UI shows each key once, with the client setup. Only a hash is kept, in
   `.crabex/client-keys.json`.

Changes apply without a restart. Revoking a key stops it at once and closes its open WebSockets.

## Login renewal

ChatGPT access tokens last about 10 days. Codex on the host renews the login only when you use it
within 5 minutes of its expiry or later. While Shared Login is on, Crabex renews it earlier, so
clients don't meet an expired login: every 5 minutes it reads `auth.json`, and in the login's last
day before expiry it runs
`codex app-server` on the same Codex home and asks it to refresh the token. Codex performs the
exchange and saves the result, so Crabex never handles the refresh token.

Refresh tokens are single-use. Crabex rereads the login right before asking, so it does nothing
once another Codex process has renewed it. Two processes could still refresh at the same moment
while app-server starts, which is the same risk as two Codex windows sharing one login.

OpenAI can also revoke an access token before it expires (an account's plan change did once).
When the upstream answers a client's request with `401` and `token_expired` (or
`token_invalidated`, `token_revoked`, `invalid_token`), Crabex renews the login at once under the
same rules: it skips the renewal if another Codex already did it, and concurrent rejections share
one renewal. The refused request is then sent again with the new login; a 401 means upstream did
not act on it. A refused WebSocket upgrade reaches the client with the upstream's status and
error, not as a 502. When the host has model routes, the client's WebSocket is accepted before
Crabex knows which upstream it needs, so the refusal arrives as an error event with that status. Until the login changes, `GET /__crabex/api/shared-login` reports
`login.state: "rejected"` and `renewal.rejected` with the time and the upstream's code. If the
renewed login is refused too, Crabex waits 10 minutes before renewing again.

Renewal is on by default. Turn it off under **Renew the login** if something else keeps the
login fresh; rejections are then only reported. A failed attempt is retried after an hour and
shown in the UI.

## Set up a client

Save the Client Key on the client, readable only by you:

```sh
(umask 077 && mkdir -p ~/.config/crabex && printf %s '<client key>' > ~/.config/crabex/client-key)
```

Then add this to the client's `~/.codex/config.toml`:

```toml
model_provider = "crabex"

[model_providers.crabex]
name = "Crabex Shared Login"
base_url = "http://<host>:8766/v1"
model_catalog_url = "http://<host>:8766/v1/models"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = true
http_headers = { "x-openai-actor-authorization" = "crabex-shared-login" }

[model_providers.crabex.auth]
command = "sh"
args = ["-c", "cat ~/.config/crabex/client-key"]
```

The UI shows both, filled in, when it issues a key.

The client has no ChatGPT login, so Codex offers it no Apps or connectors. To let clients use some,
see [Approved Apps](approved-apps.md). It still gets Codex's own tools, web search and image generation:

- `model_catalog_url` makes Codex load the model list through Shared Login, as the built-in
  provider does.
- `x-openai-actor-authorization` is how Codex decides that a custom provider can generate images.
  Codex only checks that the header is set. Crabex never forwards it upstream.
- Generated images are saved on the client, under `$CODEX_HOME/generated_images/`. Edits send
  the client's local image files inline.

## What a key can reach

| Client request                                     | Upstream                                |
| -------------------------------------------------- | --------------------------------------- |
| `POST /v1/responses` and WebSocket `/v1/responses` | `/backend-api/codex/responses`          |
| `POST /v1/alpha/search` (web search)               | `/backend-api/codex/alpha/search`       |
| `GET /v1/models`                                   | `/backend-api/codex/models`             |
| `POST /v1/images/generations` (image tool)         | `/backend-api/codex/images/generations` |
| `POST /v1/images/edits` (image tool)               | `/backend-api/codex/images/edits`       |

[Approved Apps](approved-apps.md#what-clients-can-reach) add a few more, which are filtered. Everything
else gets 403. Crabex also checks each request body and WebSocket frame:

- Request fields, tool types and tool fields must be ones Codex sends. Tool types are `function`,
  `namespace`, `tool_search`, `web_search` and `custom`. Hosted MCP and connector tools are
  refused, as are MCP input items.
- Image requests may carry only the fields Codex's image tool sends. Edits take 1 to 5 inline
  image data URLs. File references are refused, because they name files in the host's ChatGPT
  account.
- WebSocket frames must be `response.create`. Binary frames are refused.
- Bodies must be uncompressed, valid UTF-8 JSON. Crabex forwards its checked parse, so upstream
  never reads a different version of the body.

Only headers that Codex sends are forwarded. The key and any cookies never reach upstream, and
upstream cookies and redirects never reach the client.

## What happens to a request

A checked request goes through the same pipeline as one from Codex on the host. Only the way in and
the login differ:

|                              | Localhost                          | Shared Login                             |
| ---------------------------- | ---------------------------------- | ---------------------------------------- |
| Who can send requests        | Anything that reaches the listener | Holders of a Client Key                  |
| What is accepted             | Every request                      | The [allowlist](#what-a-key-can-reach)   |
| Login for ChatGPT            | The one Codex sent                 | The host's, attached only for ChatGPT    |
| ChatGPT Apps                 | Available                          | Only [approved](approved-apps.md) ones   |
| UI and local API             | Available                          | Out of reach                             |
| Source in captures and stats | `local`                            | The [Client Key](#telling-clients-apart) |

In the pipeline:

- **Transformations** apply to it.
- **[Model routes](route-sources.md)** serve it, and routed models appear in the client's model
  list. Clients can therefore spend the API keys configured on the host, but never see them: when
  a route is unavailable, the client gets a general message and the cause goes to the host's log.
- **Web search through the broker** can use the host's login, like a search from the host.
- **Captures, stats and live requests** record it. Client prompts are stored on the host under
  the same rules as its own: see [what is stored](captures.md#what-is-stored) and for
  [how long](captures.md#retention). Neither the Client Key nor the login is recorded.

### Turning parts off

Three [switches](switches.md) on the **Connection** page control this for Shared Login, without
changing what happens to Codex on the host. All are on by default:

| To stop                                                            | Turn off      |
| ------------------------------------------------------------------ | ------------- |
| Storing client prompts and responses on the host                   | **Capture**   |
| Running your transformations on client requests                    | **Transform** |
| Clients using model routes, the host's API keys, and routed search | **Routes**    |

With all three off, Shared Login only checks and relays requests. Token and request counts and live
requests continue, because they hold no prompts. The switches cover every Client Key; there is no
per-key switch. A transformation can also
[apply to some keys only](switches.md#transformations-for-some-sources).

Codex on the client needs nothing extra. The [Apps relay](apps-auth-relay.md), UI and local API
stay out of reach.

### Telling clients apart

Everything recorded carries a **source**: `local` for the host's own listener, or the Client Key's
name and id. The UI shows it, and stats group by the name. Names are unique among active keys, so
revoking a key and issuing a new one with the same name continues the same history. Captures keep
the id too, which tells the two keys apart. To start a separate history, use a new name.

State kept between requests (stored responses, loaded tools, routed agents, continuation sessions)
is separated by key id instead. A client that sends another machine's session id, or a reissued
key, starts fresh. All clients share one ChatGPT account, so a client can only continue a response
(`previous_response_id`) that it received on the same WebSocket. Any other gets
`previous_response_not_found`, after which Codex sends the full request.

## Command line

| Option                                | Effect                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `--shared-login`, `--no-shared-login` | Turn it on or off for this run; locks the UI switch                                            |
| `--shared-login-listen <host:port>`   | Listener address; locks the UI field                                                           |
| `--shared-login-codex-home <dir>`     | Codex home holding the login to share                                                          |
| `--client-keys <file>`                | Client Key hashes (default `.crabex/client-keys.json`)                                         |
| `--codex-bin <path>`                  | Codex that renews the login (default `codex` on PATH; `service install` pins the one it finds) |

Settings saved from the UI live in the proxy config as
`"shared_login": { "enabled": false, "listen": "127.0.0.1:8766", "refresh": true, "capture": true, "transform": true, "routes": true, "approved_apps": [] }`.

## Limitations

- **Unrenewable login:** if a renewal fails, typically because the refresh token is no longer
  valid, clients get a 503 for ChatGPT models once the access token expires. Routed
  models keep working. The UI shows the failure; sign in to
  Codex again in the shared Codex home.
- **Plain HTTP:** the listener speaks plain HTTP unless Crabex has `--tls-dir`, and that
  certificate only covers `localhost`. Away from the host, use a private network or an SSH
  tunnel.
- **Local admin only:** the Shared Login settings and key endpoints answer only to this machine.
  Requests must come from a loopback address and a loopback hostname, with no foreign `Origin`.
  To manage a remote host, tunnel the UI port with `ssh -L`.
- **One account:** all clients share the host's account and its usage limits.
