# Clase

Open a PDF or DOCX, extract questions with AI, edit them, and print or save as PDF. Projects, original documents, and question images are stored in the current browser using IndexedDB. Editing and printing saved projects need no backend connection.

[Try the hosted demo](https://web-production-176df.up.railway.app/).

## Development

Use the Node and pnpm versions pinned in `package.json` (`engines.node` and `packageManager`).

```bash
pnpm install --frozen-lockfile
cp apps/api/.env.example apps/api/.env
pnpm dev:all
```

Set an AI provider key in `apps/api/.env`. The editor runs at http://localhost:5173 and processing at http://localhost:3001. Configure `VITE_API_BASE_URL` if the API is elsewhere. Start a blank assessment to work without AI or API credentials.

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm exec playwright install chromium
pnpm test
```

Tests mock AI responses; they do not spend provider credits. Browser tests cover autosave/reload, project backup and restore with images, printing, offline editing, and extraction failures.

## Saving work

Edits autosave in this browser. The home page lists its saved projects. Download a `.clase.json` project from the editor to back up or move your work; open it from the home page to create a new local copy. Project files include questions, attached images, the original document, and print settings. Use Print and your browser's Save as PDF for the final worksheet.

Browser storage is not a backup: clearing site data, switching browser profiles, private browsing, or browser storage eviction can remove projects. Unsaved changes display a pending state; keep the page open until saved. An AI request interrupted by navigation must be retried; jobs do not run in the background.

## Hosting

Deploy two processes from the repository root. For `@clase/api`, build with `pnpm --filter @clase/shared build && pnpm --filter @clase/api build` and start with `pnpm --filter @clase/api start`. For `web`, use `apps/web/Dockerfile`, which serves the app and proxies API requests through Caddy. On Railway, set `RAILWAY_DOCKERFILE_PATH=apps/web/Dockerfile` on the web service. Keep the web origin stable so existing browser storage remains accessible.

The only backend features are `POST /process-document`, `POST /generate-question`, and `GET /healthz`. Documents are handled in memory and sent to the configured AI provider for extraction. The API keeps no document files, assessment records, or job results. OpenAI requests disable response storage; temporary uploaded provider files are deleted after processing. Provider retention policies still apply. Processing requires the page to remain open, and is subject to host HTTP timeouts. Limits are per API instance (two concurrent AI requests, twenty attempts per IP per minute).

Production requires `BETA_ACCESS_KEY` and an explicit `CORS_ORIGIN`; keep provider keys in the API environment. Set `API_UPSTREAM` and the same `BETA_ACCESS_KEY` on the web host: its `/api` proxy injects `x-beta-key` on the server. Use `VITE_API_BASE_URL=/api`. Never put a provider key in `VITE_*` variables. See [environment settings](docs/env.md).

## Transition from the server-backed version

This change does not migrate or delete existing server-saved assessments. Before switching, export anything still needed using the old deployment. Old server URLs cannot load server records in the local editor; re-upload the source document or open a local project backup.

After deploying and verifying the new API and web builds, retire the old worker and Redis service, remove database/Supabase/Redis variables from the remaining deployments, and revoke their old credentials at the issuing providers. Deleting configuration alone does not revoke a credential. Existing database data and storage buckets are untouched by this repository change. The `drizzle/` directory contains historical migrations only.
