# External Route Sources

Crabex can load and refresh model routes from external commands configured via `route_sources` in `.crabex/config.json`. This lets external catalog sync tools continuously supply and update routes without overwriting user-local edits in `model-routes.json` or restarting Crabex.

## Configuration

Add a `route_sources` array to `.crabex/config.json`:

```json
{
  "version": 1,
  "route_sources": [
    {
      "id": "catalog-gateway",
      "command": ["my-catalog-sync", "--format", "crabex"],
      "enabled": true,
      "refresh_interval_sec": 3600,
      "timeout_ms": 30000
    }
  ]
}
```

### Fields

| Field                  | Required | Default | Description                                                                                                             |
| ---------------------- | -------- | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `id`                   | Yes      | —       | Unique identifier matching `[a-zA-Z0-9._-]+`. Shown as a source badge in the API and UI.                                |
| `command`              | Yes      | —       | Non-empty argv array (`string[]`) executed directly without a shell.                                                    |
| `enabled`              | No       | `true`  | Set to `false` to skip execution and exclude the source from effective routes.                                          |
| `refresh_interval_sec` | No       | `3600`  | Periodic refresh interval in seconds. Set to `0` to disable periodic polling (runs only on startup and manual refresh). |
| `timeout_ms`           | No       | `30000` | Command execution timeout in milliseconds.                                                                              |

## Command Output Contract

Each command must exit with status `0` and print a version 1 model route set JSON object to `stdout`:

```json
{
  "version": 1,
  "routes": [
    {
      "authorization_env": "GATEWAY_TOKEN",
      "upstream": "https://gateway.example/v1",
      "upstream_model": "model-a",
      "model": {
        "slug": "model-a",
        "template_slug": "gpt-6-astra",
        "display_name": "Model A",
        "description": "Synced model route",
        "priority": 1
      }
    }
  ],
  "adjustments": [],
  "fixture_pins": []
}
```

- `routes` is required and validated with the same schema as `model-routes.json` (duplicate slugs within a single source are rejected).
- `adjustments` and `fixture_pins` are optional.
- Commands inherit Crabex's process environment (`process.env`).

## Caching and Resilience

- Crabex persists the last successful snapshot per source in `route-sources-cache.json` beside `model-routes.json` (mode `0600`).
- On startup, Crabex loads the disk cache immediately so cached routes are available even if the machine is offline or the command is slow, then triggers a non-blocking refresh of enabled sources.
- A non-zero exit code, timeout, oversized `stdout` (capped at 4 MiB), or invalid JSON never crashes Crabex and never clears the cached snapshot. Crabex records `last_error` and `last_attempt_at` while preserving `last_success_at` and the previously cached routes.

## Merge and Override Semantics

User-local configuration in `model-routes.json` always stays separate from synced source routes. Effective routes are resolved with this precedence:

1. **Local route** in `model-routes.json` (highest precedence): if a local route has the same `model.slug` as a synced route, the local route completely shadows the synced route.
2. **Local `source_overrides`** in `model-routes.json`: per-slug `{ "enabled"?: boolean, "priority"?: number }` overrides applied to synced routes so enabling, disabling, or reordering synced models in the UI persists across refreshes.
3. **Source route** from `route_sources`: when multiple enabled sources emit the same slug, the earlier source in `config.json` wins.

### Ordering

Effective routes are sorted by `model.priority` ascending (stable sort), respecting opinionated ordering from route sources (such as placing preferred models within Codex's first five native spawn slots) while honoring local `priority` overrides.

### Non-destructive `PUT /__crabex/api/model-routes`

When the UI or an API client saves changes via `PUT /__crabex/api/model-routes`, synced routes (tagged with `source`) are never copied into `model-routes.json`. Instead, changes to a synced route's `enabled` state or `model.priority` are stored under `source_overrides` in `model-routes.json`.

Example `model-routes.json` with a local override for a synced route:

```json
{
  "version": 1,
  "routes": [],
  "adjustments": [],
  "fixture_pins": [],
  "source_overrides": {
    "model-a": {
      "enabled": false,
      "priority": 10
    }
  }
}
```

## Local API Endpoints

- `GET /__crabex/api/route-sources` — returns `{ "sources": [...] }` with each configured source's `id`, `enabled`, `refresh_interval_sec`, `route_count`, `last_success_at`, `last_attempt_at`, `last_error`, and `refreshing`.
- `POST /__crabex/api/route-sources/refresh` — immediately refreshes all enabled sources and returns `{ "sources": [...] }`.
- `POST /__crabex/api/route-sources/:id/refresh` — immediately refreshes a single enabled source and returns `{ "source": ..., "sources": [...] }` (`404` for unknown IDs, `400` for disabled sources).
- `GET /__crabex/api/model-routes` — returns effective routes with `"source": "<id>"` on synced routes.

## Security Model

- `route_sources` can **only** be configured by editing `.crabex/config.json` directly on disk (the same trust boundary as `local_policy_override`).
- `PUT /__crabex/api/proxy-config` rejects any request attempting to set or modify `route_sources`.
- Commands are spawned directly via argv (`Bun.spawn`) with no shell interpolation, bounded `stdout`, and a strict timeout.
