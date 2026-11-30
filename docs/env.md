# Environment settings

## API (`apps/api/.env`)

- `PORT`: listener port (default `3001`).
- `NODE_ENV=production`: enables the production access checks.
- `CORS_ORIGIN`: comma-separated web origins. Required in production; use explicit origins, not `*`.
- `BETA_ACCESS_KEY`: shared access gate, required in production. A trusted web reverse proxy can inject it as `x-beta-key`.
- `LLM_PROVIDER`: `openai` or `anthropic` (default `openai`).
- `LLM_MODEL`: provider model identifier. Set a model compatible with the selected provider; the existing default is `gpt-5-nano-2025-08-07`.
- `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`: set the key for the selected provider.
- `LLM_MODE`: `chunk` (default) or `truncate` (legacy name for a single text request; no text is silently truncated).
- `LLM_CHUNK_SIZE`: positive text chunk size (default `10000`).
- `LOG_PRETTY=true`: local readable logs (optional).

Postgres, Supabase, Redis, and a separate worker are not required. The API accepts uploads up to 20 MB and holds them only for the request. Enforce suitable request timeouts and body limits in any reverse proxy too.

## Web (`apps/web/.env`)

- `VITE_API_BASE_URL`: public processing endpoint (default `/api`). This is a public URL, not a secret.
- `API_UPSTREAM`: API origin used by the web proxy (default `http://127.0.0.1:3001`).
- `BETA_ACCESS_KEY`: same access key as the API; the web proxy injects it server-side.
- `PORT`: needed by the production preview start command.

Keep AI provider keys and access-gate secrets on the server. Project files, source documents, and images are saved under the web origin in the user's browser. Changing the origin does not move this storage; download project files first.
