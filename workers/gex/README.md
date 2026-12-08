# deltoro-gex Worker

Small API layer for the Hyperliquid Order Flow Lab Gamma tab.

## Deploy

From the repository root:

```powershell
npx wrangler login
npx wrangler deploy --config workers/gex/wrangler.toml
```

Custom domain: `api.deltoro.dev`.

## Verify

```powershell
curl.exe https://api.deltoro.dev/health
```

Expected:

```json
{"ok":true,"service":"deltoro-gex",...}
```

## Secrets

Do not put provider keys in this repository.

```powershell
npx wrangler secret put POLYGON_API_KEY --config workers/gex/wrangler.toml
```

or:

```powershell
npx wrangler secret put TRADIER_TOKEN --config workers/gex/wrangler.toml
```

The secret prompt runs locally. The Worker reads `env.POLYGON_API_KEY` or
`env.TRADIER_TOKEN` server-side.

## Local development

```powershell
npx wrangler dev --config workers/gex/wrangler.toml
```

For local secrets, create `workers/gex/.dev.vars`:

```text
POLYGON_API_KEY=...
```

`.dev.vars` must never be committed.

## Current state

- `/health` reports provider configuration.
- `/gex` is a placeholder until a provider adapter is added.
- CORS is restricted to Hyperliquid app origins.
