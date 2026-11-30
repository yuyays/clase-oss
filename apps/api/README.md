# Clase processing API

Stateless PDF/DOCX extraction and question generation. See the root [README](../../README.md) and [environment settings](../../docs/env.md) for setup, hosting, and credential requirements.

Build with `pnpm --filter @clase/shared build && pnpm --filter @clase/api build`. Run from this directory with `pnpm dev` or `pnpm start`. Postgres, Redis, Supabase, and a separate worker are not required.
