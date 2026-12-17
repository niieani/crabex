# Model catalog refresh and caching

Crabex uses the [official Codex model catalog](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json)
as a template source for model routes and for pinned model definitions. The proxy
does not read `~/.codex/models_cache.json` at runtime because that cache may
contain account-specific metadata and locally advertised proxy routes.

## Automatic upstream refresh and disk cache

At runtime, Crabex keeps the model catalog up to date automatically while
preserving offline reliability:

1. **Disk cache on startup**: Crabex loads `.crabex/models-catalog-cache.json`
   (stored beside `upstream-cache.json`, mode `0600`) immediately on boot. If no
   valid cache exists yet, it falls back to the bundled
   `packages/proxy/src/routing/models-fixture.json`.
2. **Background upstream fetch**: After startup, Crabex performs a non-blocking
   fetch (10-second timeout by default) of
   `https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json`
   and refreshes it periodically every 24 hours.
3. **Conditional requests and strict validation**: Requests include
   `If-None-Match` when an `ETag` was recorded, avoiding redundant downloads on
   `304 Not Modified`. New payloads are validated (`models` must be a non-empty
   array of objects with non-empty string `slug` fields) before being written
   atomically to disk and activated in memory.
4. **Resilient fallback**: Network errors, timeouts, non-200 responses, or
   malformed JSON never crash the proxy or clear a valid cache. Crabex continues
   serving the last valid cached catalog (or the bundled fallback) and records
   `last_error` and `last_attempt_at`.

### Local API

- `GET /__crabex/api/models-fixture` returns `{ "models": [...], "source": "cached" | "bundled", "fetched_at": ..., "last_attempt_at": ..., "last_error": ..., "refreshing": ... }`.
- `POST /__crabex/api/models-fixture/refresh` triggers an immediate upstream
  refresh and returns the updated payload and status.

The proxied `GET /backend-api/codex/models` endpoint continues to use the live
upstream response, applying routes, adjustments, and fixture pins from the
active catalog while preserving top-level upstream fields.

### Configuration

Upstream catalog refresh can be customized or disabled in `.crabex/config.json`
(file-only; not editable through `PUT /__crabex/api/proxy-config`):

```json
{
  "version": 1,
  "model_catalog": {
    "enabled": true,
    "url": "https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json",
    "refresh_interval_sec": 86400,
    "timeout_ms": 10000
  }
}
```

- Set `"enabled": false` for strictly offline environments (disables automatic
  and manual refreshes; serves disk cache if present or the bundled fallback).
- Set `"refresh_interval_sec": 0` to disable periodic polling while keeping
  startup and manual refreshes enabled.

## Refreshing the bundled offline fallback

The bundled offline fallback lives at
`packages/proxy/src/routing/models-fixture.json`. To update it in the repository,
run from the repository root:

1. Check the working tree, fetch remote changes, and rebase if the branch is behind. Run `vp install` after bringing in remote changes.
2. Fetch the official catalog and validate its shape:

   ```sh
   curl -fL https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json \
     -o packages/proxy/src/routing/models-fixture.json
   jq -e 'keys == ["models"] and (.models | type == "array") and (.models | all(.slug | type == "string"))' \
     packages/proxy/src/routing/models-fixture.json
   ```

3. Check the catalog and update the model-count and slug assertions in `packages/proxy/src/routing/models-fixture.test.ts` if the list changed:

   ```sh
   jq -r '.models[].slug' packages/proxy/src/routing/models-fixture.json
   ```

4. Review `git diff`, then run `vp check` and `vp run test`.

The official file is excluded from Oxfmt so that its bytes remain identical to
the published catalog.
