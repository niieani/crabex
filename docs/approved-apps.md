# Approved Apps for Shared Login

[Shared Login](shared-login.md) clients cannot reach the ChatGPT Apps of the host's account. You can
approve single Apps for them, such as OpenAI's Sound. The client's own Codex then loads the App's
real plugin through Crabex, including its instructions and later updates. The client still holds only
its Client Key.

The list is **empty by default**, and Crabex never adds to it.

> [!IMPORTANT]
> Every client uses an approved App **as you**. With Sound, clients spend your Sound allowance and can
> list and fetch clips you made earlier. An App such as a mail or file connector would give them that
> data, so approve only Apps whose whole content you would hand to every client.

## Approve an App

On the host, open **Connection → Shared Login → Approved Apps** and add the App's connector id. For
Sound, that is `connector_openai_audiogen`. The change applies to the next request, without a restart.

To find another App's id, look in its plugin on a machine where it is installed:

```sh
cat ~/.codex/plugins/cache/*/<plugin>/*/.app.json
```

The list is saved in the proxy config. There, or with `PUT /__crabex/api/shared-login`, an entry can
also name the tools to allow. Without `tools`, all of the App's tools are allowed, including ones
added later:

```json
{
  "shared_login": {
    "approved_apps": [
      {
        "id": "connector_openai_audiogen",
        "tools": ["sound.generate_audio", "sound.get_audio_result"]
      }
    ]
  }
}
```

## Set up a client

This was tested with Codex 0.180.0. First [set up the client](shared-login.md#set-up-a-client) for
models. Then save this as an executable script, for example `~/.local/bin/codex-apps`, and run it
instead of `codex`:

```sh
#!/bin/sh
key=$(cat ~/.config/crabex/client-key) || exit 1
export CODEX_AUTHAPI_BASE_URL="http://<host>:8766/authapi"
export CODEX_ACCESS_TOKEN="at-$key" CODEX_CONNECTORS_TOKEN="$key"
exec codex -c 'chatgpt_base_url="http://<host>:8766/backend-api"' "$@"
```

The UI shows it, filled in, when it issues a key while an App is approved. A program that starts
Codex itself, such as an editor, must be pointed at the script. If the client turned Apps off, turn
them on with `codex features enable apps`.

| Setting                  | Why Codex needs it                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------ |
| `CODEX_ACCESS_TOKEN`     | Codex offers Apps only with a ChatGPT login. It takes a token that starts with `at-` |
| `CODEX_AUTHAPI_BASE_URL` | Where Codex checks that token. Crabex answers with a made-up account                 |
| `chatgpt_base_url`       | Where Codex loads plugins and calls Apps                                             |
| `CODEX_CONNECTORS_TOKEN` | Codex withholds its login from Apps on localhost, where an SSH tunnel puts Crabex    |

**Keep all four in the script.** If the token is set without the two addresses, Codex sends it to
OpenAI's servers, which reject it. Nobody can use a Client Key without reaching your listener, but it
should not leave your machines. For the same reason, don't save it with `codex login`. Plain `codex`,
without the script, has no token to send: models work and Apps are absent.

The plugin is installed in the background the first time Codex starts, so its instructions are
available from the second session.

### Save Sound clips

Sound's instructions tell Codex not to put a clip's signed download link in a shell command. The
Codex desktop app has a tool for saving clips without that, but the CLI does not. To add one, copy
[`save-sound-file.py`](assets/save-sound-file.py) to the client and add this to its
`~/.codex/config.toml`. It needs Python 3:

```toml
[mcp_servers.sound_files]
command = "python3"
args = ["/path/to/save-sound-file.py"]
env_vars = ["CODEX_HOME"]
```

It passes the link to the plugin's own download script and does nothing else. The client downloads
clips straight from OpenAI's file storage, so it needs internet access.

## What clients can reach

| Client request                                       | What Crabex does                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| `GET /authapi/v1/user-auth-credential/whoami`        | Answers itself, with nothing about your account                    |
| `GET /backend-api/ps/plugins/installed`              | Lists only plugins that belong to an approved App and use no other |
| `GET /backend-api/ps/plugins/signing-keys`           | Passes on the public keys that Codex checks plugin downloads with  |
| `POST /backend-api/ps/mcp`                           | Lists and calls only approved tools. Lists no resources            |
| `POST /backend-api/files` and `/files/<id>/uploaded` | Uploads a file, only while an approved tool takes files            |

Everything else gets 403. Codex also asks for plugin suggestions, usage and settings and sends
analytics; it works without them. Listing all
Apps (`app/list`) fails.

- **Identity comes from ChatGPT, not from names.** An App is matched by its connector id, and a tool
  by the id and address ChatGPT lists for it. Display names are ignored.
- **Calls are rebuilt.** ChatGPT runs the tool that a call's metadata names, whatever the call's
  `name` says. Crabex therefore drops the client's metadata and attaches what ChatGPT listed for the
  approved tool. A tool that is not approved gets the same answer as one that does not exist.
- **Files must be the client's own.** A tool that takes files accepts only those uploaded with the
  same Client Key since Crabex started, never others in your account.
- **The usual rules apply.** Requests carry the client's [source](captures.md#sources) and follow the
  **Capture** switch. Captures include tool arguments, results and their temporary download links, and
  ChatGPT's unfiltered tool and plugin lists, but never the login or the Client Key. Revoking the key
  stops Apps too.

Crabex reads ChatGPT's tool list at most every 5 minutes, so a new tool can take that long to appear.
Removing an App stops new calls at once, and Codex removes its plugin the next time it starts.
