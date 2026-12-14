# Build plan: local SQLite server, AI, statement import

Status: plan only, no code. Branch `feat/sqlite-ai`. Written 2026-12-13.

Citation rule: repo claims cite a file that was read. Unchecked items are marked **GUESS**.

## 0. Repo facts (read)

- `package.json`: Vite, Svelte 5, TypeScript, svelte-spa-router, idb, Chart.js, papaparse, Vitest. Scripts: `dev`, `build`, `preview`, `test`, `lint`, `typecheck` (`tsc --noEmit`), `format`. No `start`. Engine `24.x`. The dev box runs Node v26.8.1; CI and Docker use Node 24. This plan targets Node 24.
- Storage: IndexedDB `ynbb`, `DB_VERSION = 2`; stores for the 12 entities plus `settings`, `outbox`, `snapshots` (`src/lib/storage/indexeddb.ts`).
- Repository contract: `src/lib/storage/repository.ts` (`Repository<T>`, `Change`, `OutboxEntry`).
- Sync today: `src/lib/storage/sync.ts`. `SheetsClient` interface; `ENTITY_TO_TAB` (scheduled→RepeatRules, etc.); LWW by `updated_at` (`isNewer`, tie → local wins); local delete vs newer remote update → remote wins, recorded as a conflict. Imports `./google-sheets` and `$lib/sample/sample-data`.
- Google code: `src/lib/storage/google-sheets.ts` (299 lines), `src/lib/storage/auth.ts` (GIS, scope `drive.file`), `src/lib/stores/auth.svelte.ts`, `src/lib/services/connect.ts`, `src/lib/config/client-id.ts`.
- Google-dependent UI: `src/routes/SignInPage.svelte`, `src/routes/LandingPage.svelte`, `src/lib/components/public/StartButtons.svelte`, `src/lib/components/settings/DataSourceTab.svelte`, `src/lib/components/layout/OnboardingCard.svelte` (line 7 import, line 22 step), `src/lib/components/settings/DangerZoneTab.svelte` (copy), `src/lib/components/settings/SampleDataCard.svelte`, `src/routes/PrivacyPage.svelte`, `src/routes/CookiesPage.svelte`.
- Routing: `src/App.svelte`. Public: `/`, `/sign-in`, `/sign-up`, `/privacy`, `/cookies`. Landing shows when no local data, not connected, no sample. App routes: `/`, `/budget`, `/transactions`, `/calendar`, `/goals`, `/accounts/:id`, `/subscriptions`, `/reports` and `/net-worth` (lazy), `/settings`, `*`→Dashboard.
- Types: `src/lib/domain/types.ts`. `BaseEntity` = `id`, `created_at`, `updated_at`, `device_id`, `deleted_at`. Money = integer cents. `Transaction.import_id: string`.
- CSV: `src/lib/utils/csv.ts`. `CSV_HEADER` (15 columns), `transactionsToCsv`, `parseCsv` (required: Date, Amount, Description), `importId()` (FNV-1a 32-bit). Imports `$lib/domain/splits`, which Node cannot resolve (fixed in phase a).
- Import UI today: `src/lib/components/transactions/ImportPreview.svelte` (CSV only).
- Rules: `src/lib/stores/rules.svelte.ts`. `matchRule` = case-insensitive substring, longest pattern wins.
- Settings: `src/routes/SettingsPage.svelte` (8 tabs, first is "Google Sheets").
- Tests: `vitest.config.ts` includes `src/test/**/*.test.ts`, environment node. Grep finds about 84 `it(`/`test(` calls (brief says 80; **confirm with `npm test`**). Google-only tests: `src/test/storage/sheet-contract.test.ts`, `src/test/config/client-id.test.ts`. Sync tests with mock Sheets: `src/test/storage/sync.test.ts` (3 tests).
- Build: `vite.config.ts` (outDir `dist`, alias `$lib`). `tsconfig.json` (strict, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `types: ["vite/client"]`).
- CI: `.github/workflows/ci.yml` runs lint, typecheck, test, build on Node 24.
- Docker: `Dockerfile` builds with `node:24-alpine`, serves with `nginx:alpine` as user `nginx`, port 8080. Files: `docker/nginx.conf`, `docker/entrypoint.sh`, `docker/security-headers.conf`. `docker-compose.yml`: `8080:8080`, env `GOOGLE_CLIENT_ID`.
- Docs: `docs/self-hosting.md` (124 lines, Google-based), `docs/google-client-id.md`. Code comments cite `docs/plan.md`, which is not in this worktree.
- Not read: `README.md`, `SECURITY.md`, `.env.example`, `public/config.js`, `vercel.json`, `.github/workflows/docker.yml`, `docker/entrypoint.sh` body, `Shell.svelte` (grep hit only), design source `/home/chattes/Development/ynab-clone-craft/app`. **GUESS:** README and `.env.example` mention Google.

## 1. Goals and non-goals

Goals
- Replace Google Sheets with one SQLite file, `budget.db`, behind a small Node server.
- Keep local-first: IndexedDB cache and outbox in the browser; sync when the server answers.
- Keep the sync rule: last-write-wins by `updated_at`, soft deletes, integer cents.
- No login. The app opens to the Dashboard.
- Optional AI with the user's own key: chat, bulk statement import with AI categorisation, plain-English dashboard summary.
- UI text at about grade 6 reading level.

Non-goals
- No accounts, login UI, or sharing between users (login deferred, section 14).
- No bank connections (no Plaid, no open banking).
- No hosted service. The user runs the server.
- No Excel (.xlsx) import in v1 (section 8.1).
- No change to the 12 domain shapes in `src/lib/domain/types.ts`.
- No real keys, statements, or bank data in code, tests, or docs. Fixtures are synthetic.

## 2. Architecture

```
 Browser (Svelte 5, Vite)                     Node 24 server (Hono)                 Files
 ┌──────────────────────────┐  /api (JSON/SSE) ┌──────────────────────────────┐   ┌──────────────┐
 │ routes, stores           │ ───────────────▶ │ sync    pull / push          │──▶│ budget.db    │
 │ IndexedDB cache `ynbb`   │ ◀─────────────── │ settings                     │   │ (node:sqlite)│
 │ outbox                   │                  │ llm     config, test         │   ├──────────────┤
 │ HttpSyncClient           │                  │ import  batches, rows        │   │ app.key      │
 └──────────────────────────┘                  │ chat    threads, SSE         │   │ (0600, only  │
                                               │ summary cache, refresh       │   │ without      │
 Static app: dist/ served by server ◀──────────│ static  dist/ + SPA fallback │   │ APP_SECRET)  │
                                               └──────────────┬───────────────┘   └──────────────┘
                                                              │ HTTPS, only to the base URL the user set
                                                              ▼
                                               Anthropic API or OpenAI-compatible endpoint
```

Rules
1. The browser never calls an AI provider. It calls only `/api/*`.
2. Only the server holds the AI key in plain form, and only for one provider request.
3. Sync keeps its shape (`syncNow` in `sync.ts`): pull, merge, push outbox. Only the transport changes from Sheets calls to `/api/sync/*`.
4. `DB_VERSION` stays 2 in phase a (stores and indexes unchanged). **GUESS** until the outbox shape is checked in phase a. If it changes, bump to 3 and reuse the reset-notice logic.

## 3. Folder layout (after all phases)

```
server/
  index.ts              entry: load config, open DB, start Hono on HOST:PORT
  app.ts                createApp(deps): Hono app, testable without a port
  config.ts             env: PORT, HOST, DATA_DIR, AUTH_REQUIRED, APP_SECRET, AI_DAILY_TOKEN_CAP
  db/open.ts            open budget.db (DatabaseSync), pragmas
  db/migrations.ts      ordered migrations; schema_migrations
  db/entities.ts        ENTITY_NAMES (12), get/put/since helpers
  sync/routes.ts        GET /api/sync/pull, POST /api/sync/push
  sync/lww.ts           pure decide(stored, incoming) → 'apply' | 'skip'
  settings/routes.ts    GET/PUT /api/settings/:key
  llm/config.ts         llm_config read/write
  llm/crypto.ts         AES-256-GCM seal/open, key-encryption-key
  llm/providers.ts      ChatProvider interface; anthropic, openai_compatible, mock
  llm/routes.ts         /api/llm/config, /api/llm/test
  import/*.ts           parse-csv, parse-ofx, parse-pdf, detect, normalise, dedupe, caps, pipeline, routes
  chat/tools.ts         tool schemas + handlers (read-only SQL)
  chat/stream.ts        tool loop + SSE
  chat/routes.ts        /api/chat/*
  summary/cache.ts      summary_cache, data hash
  summary/routes.ts     /api/summary
  static.ts             dist/ + SPA fallback + security headers
  middleware/auth.ts    AUTH_REQUIRED guard (section 14)
  test/*.test.ts        server tests (Vitest, node environment)
shared/                 pure modules used by browser and server (moved in phase a)
  types.ts, money.ts, splits.ts, csv.ts   (from src/lib/domain/ and src/lib/utils/)
src/lib/storage/
  http-sync.ts          HttpSyncClient (new): pull + push, same merge rules
  api.ts                fetch wrapper: JSON, ApiError
  sync.ts               edited: Sheets calls removed
src/lib/components/settings/
  ServerTab.svelte      replaces DataSourceTab.svelte
  AISection.svelte      provider, base URL, model, key field, test button (phase b)
src/lib/components/import/  ImportWizard, ReviewTable, RuleLearnDialog (phase c)
src/lib/components/chat/    ChatThread, MessageBubble (phase d)
src/routes/ImportPage.svelte, ChatPage.svelte (phases c, d)
```

Config changed in phase a: `package.json`, `tsconfig.json` (add `shared/**`), new `tsconfig.server.json`, `vite.config.ts` (alias `$shared`, dev proxy `/api` → `http://127.0.0.1:8787`), `vitest.config.ts` (include `server/test/**/*.test.ts`).

## 4. SQLite schema

File: `${DATA_DIR}/budget.db`. `DATA_DIR` = `./data` for `npm start`, `/data` in Docker.
Pragmas on open: `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`

### 4.1 Migration table

```sql
CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
```

### 4.2 The 12 entity tables (12/12)

Names match `EntityName` in `indexeddb.ts`: accounts, categories, groups, transactions, month_budgets, income_plan, goals, subscriptions, scheduled, rules, tags, payees. Layout follows the brief: `id`, `data` (full domain JSON), `updated_at` and `deleted_at` copied out for sync.

Migration 2 adds `rev INTEGER NOT NULL DEFAULT 0` to each table, with index `<table>_rev ON <table>(rev)`. `rev` is the server revision of the row's last applied write. Revs come from one counter, `sync_meta` (`key` `'rev'`), which moves only on applied writes. Pull uses `rev`, not `updated_at`.

```sql
CREATE TABLE accounts (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX accounts_updated ON accounts(updated_at);
CREATE TABLE categories (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX categories_updated ON categories(updated_at);
CREATE TABLE groups (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX groups_updated ON groups(updated_at);
CREATE TABLE transactions (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX transactions_updated ON transactions(updated_at);
CREATE TABLE month_budgets (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX month_budgets_updated ON month_budgets(updated_at);
CREATE TABLE income_plan (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX income_plan_updated ON income_plan(updated_at);
CREATE TABLE goals (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX goals_updated ON goals(updated_at);
CREATE TABLE subscriptions (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX subscriptions_updated ON subscriptions(updated_at);
CREATE TABLE scheduled (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX scheduled_updated ON scheduled(updated_at);
CREATE TABLE rules (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX rules_updated ON rules(updated_at);
CREATE TABLE tags (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX tags_updated ON tags(updated_at);
CREATE TABLE payees (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT NULL);
CREATE INDEX payees_updated ON payees(updated_at);
```

Rules
- `data` holds the same `id`, `updated_at`, `deleted_at` as the columns. The server writes both from one object.
- Money stays inside `data` as integer cents. Zod validation rejects non-integer money and non-ISO timestamps.
- Soft delete only: deleted rows stay and are returned by pull.

### 4.3 Auxiliary tables

```sql
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE llm_config (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  provider       TEXT NOT NULL CHECK (provider IN ('anthropic', 'openai_compatible')),
  base_url       TEXT NOT NULL,
  model          TEXT NOT NULL,
  key_last4      TEXT NOT NULL,
  key_iv         BLOB NOT NULL,
  key_tag        BLOB NOT NULL,
  key_ciphertext BLOB NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE chat_threads (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT NULL
);

CREATE TABLE chat_messages (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content    TEXT NOT NULL,
  tool_json  TEXT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX chat_messages_thread ON chat_messages(thread_id, created_at);

CREATE TABLE import_batches (
  id                 TEXT PRIMARY KEY,
  status             TEXT NOT NULL CHECK (status IN ('uploaded', 'parsed', 'categorizing', 'ready', 'committed', 'cancelled')),
  default_account_id TEXT NULL,
  file_count         INTEGER NOT NULL,
  row_count          INTEGER NOT NULL DEFAULT 0,
  ai_input_tokens    INTEGER NOT NULL DEFAULT 0,
  ai_output_tokens   INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE TABLE import_rows (
  id              TEXT PRIMARY KEY,
  batch_id        TEXT NOT NULL REFERENCES import_batches(id) ON DELETE CASCADE,
  source_file     TEXT NOT NULL,
  row_no          INTEGER NOT NULL,
  date            TEXT NOT NULL,            -- YYYY-MM-DD
  amount_cents    INTEGER NOT NULL,         -- signed, expense negative
  description_raw TEXT NOT NULL,
  payee_clean     TEXT NOT NULL,
  fitid           TEXT NULL,                -- OFX FITID when present
  dedupe_key      TEXT NOT NULL,
  is_duplicate    INTEGER NOT NULL DEFAULT 0 CHECK (is_duplicate IN (0, 1)),
  decided_by      TEXT NOT NULL DEFAULT 'none' CHECK (decided_by IN ('none', 'rule', 'ai', 'user')),
  proposal_json   TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'skipped'))
);
CREATE INDEX import_rows_batch ON import_rows(batch_id, row_no);
CREATE INDEX import_rows_dedupe ON import_rows(dedupe_key);

CREATE TABLE summary_cache (
  cache_key  TEXT PRIMARY KEY,   -- 'dashboard'
  data_hash  TEXT NOT NULL,      -- sha256 of input + provider + model
  model      TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
```

Count: 12 entity tables + 8 auxiliary (`schema_migrations`, `settings`, `llm_config`, `chat_threads`, `chat_messages`, `import_batches`, `import_rows`, `summary_cache`) = 20 tables.

Notes
- `llm_config` holds one row (`id = 1`). Deleting it deletes the key.
- `proposal_json` = `{type, category_id, tags, flags[], confidence}`.
- Commit writes approved rows into `transactions` (and missing accounts, categories, groups, rules) with `device_id = 'server'`, then deletes the batch's staging rows.

## 5. HTTP API (complete)

All paths under `/api`. JSON unless marked SSE or multipart. Error shape: `{ "error": { "code": "...", "message": "plain English" } }`. Money = integer cents. Dates `YYYY-MM-DD`. Timestamps ISO-8601 UTC.

Auth: none in v1. With `AUTH_REQUIRED=true` the server refuses to start (section 14).

### 5.1 Health and state

| Method | Path | Body | Response 200 | Notes |
|---|---|---|---|---|
| GET | `/api/health` | none | `{ "ok": true, "schema_version": 1, "server_time": "ISO" }` | Docker HEALTHCHECK, Settings status. |
| GET | `/api/state` | none | `{ "auth_required": false, "llm": { "configured", "provider", "model", "key_last4" }, "sample_active": bool }` | Never returns the key. |

### 5.2 Sync

| Method | Path | Body | Response 200 | Notes |
|---|---|---|---|---|
| GET | `/api/sync/pull?since_rev=0&limit=500&cursor=` | none | `{ "changes": [Change + "rev"], "next_cursor": "string\|null", "server_rev": int }` | Rows from all 12 tables with `rev > since_rev`, ordered by `rev` (unique across tables). `server_rev` is the counter read at the start of the request; it is the same on every page of one pull. `cursor` (from `next_cursor`) replaces `since_rev` for later pages. `limit` max 1000. |
| POST | `/api/sync/push` | `{ "device_id", "changes": [Change] }` (max 500) | `{ "results": [{ "entity", "id", "status": "applied\|skipped\|invalid", "reason?" }], "server_time" }` | Applies LWW (section 6). Idempotent. |

`Change` = `{ "entity": one of the 12 names, "id": uuid, "operation": "upsert"\|"delete", "data": {domain object}, "updated_at": ISO }`. Delete: `data.deleted_at` non-null.

### 5.3 Settings (key-value)

| Method | Path | Body | Response 200 | Notes |
|---|---|---|---|---|
| GET | `/api/settings/:key` | none | `{ "key", "value": "string\|null", "updated_at": "ISO\|null" }` | Allow-list: `last_synced_at`, `ui_prefs`, `first_run_done`. Other → 404 `unknown_setting`. |
| PUT | `/api/settings/:key` | `{ "value": "string" }` (max 4 KB) | same | Same allow-list. |

### 5.4 AI configuration

| Method | Path | Body | Response 200 | Notes |
|---|---|---|---|---|
| GET | `/api/llm/config` | none | `{ "configured", "provider", "base_url", "model", "key_last4" }` | Never returns the key. |
| PUT | `/api/llm/config` | `{ "provider": "anthropic\|openai_compatible", "base_url", "model", "api_key" }` | same | `api_key: ""` keeps the stored key. `base_url` must be `https://`, or `http://` only for `localhost` / `127.0.0.1`. |
| DELETE | `/api/llm/config` | none | `{ "configured": false }` | Deletes the row. |
| POST | `/api/llm/test` | `{}` | `{ "ok": true, "model", "latency_ms" }` or 502 `provider_error` | Fixed prompt "Reply with the word OK.", `max_tokens` 8. |

### 5.5 Bulk import

| Method | Path | Body | Response | Notes |
|---|---|---|---|---|
| POST | `/api/import/batches` | multipart: `files[]` (max 20 files, 10 MB each, 25 MB total), optional `default_account_id` | 201 `{ "id", "status": "parsed", "files": [{ "name", "kind": "csv\|ofx\|qfx\|pdf", "rows", "account_guess", "period": {start,end}\|null, "warnings": [] }] }` | Parse, detect, normalise, dedupe. No AI, no rules. Body limit via Hono `bodyLimit`. |
| GET | `/api/import/batches/:id` | none | `{ "id", "status", "row_count", "duplicate_count", "ai": { "input_tokens", "output_tokens", "cap_tokens", "cap_reached" } }` | Poll target. |
| POST | `/api/import/batches/:id/categorize` | `{}` | SSE (5.8) | Rules, then AI batches (8.6). No key → rules only, `batch_done` with `ai: false` (changed from 409 in phase c). Daily cap reached → 429 `cap_reached` before any AI call. |
| GET | `/api/import/batches/:id/rows?status=&duplicates=hide\|show&limit=200&offset=0` | none | `{ "rows": [ImportRow], "total" }` | `ImportRow` = `{ id, source_file, row_no, date, amount_cents, description_raw, payee_clean, is_duplicate, decided_by, proposal, status }`. |
| PATCH | `/api/import/rows/:rowId` | `{ "status?", "payee_clean?", "category_id?": uuid\|null, "type?", "tags?": [uuid] }` | `ImportRow` | `category_id` sets `decided_by = 'user'`. |
| POST | `/api/import/batches/:id/approve` | `{ "all_pending": true }` or `{ "row_ids": [] }` | `{ "approved": n }` | Never approves duplicates. |
| POST | `/api/import/batches/:id/commit` | `{ "create_missing": { "accounts": [{name,type}], "categories": [{name,group,type}] } }` | `{ "committed", "created": {accounts, categories, groups, rules}, "transactions": [id] }` | One DB transaction. 409 if any non-duplicate row is `pending`. Learns rules (8.7). |
| DELETE | `/api/import/batches/:id` | none | `{ "cancelled": true }` | Cascade delete of staging rows. |

### 5.6 Chat

| Method | Path | Body | Response | Notes |
|---|---|---|---|---|
| GET | `/api/chat/threads` | none | `{ "threads": [{ id, title, updated_at }] }` | Newest first. |
| POST | `/api/chat/threads` | `{ "title?" }` | 201 `{ id, title, created_at }` | |
| GET | `/api/chat/threads/:id` | none | `{ id, title, messages: [{ id, role: "user\|assistant", content, created_at }] }` | Tool rows stay server-side. |
| DELETE | `/api/chat/threads/:id` | none | `{ "deleted": true }` | Soft delete. |
| POST | `/api/chat/threads/:id/messages` | `{ "content", "client_date?" }` (content max 2000 chars; client_date = browser's local YYYY-MM-DD) | SSE (5.8) | Saves both messages. Max 8 tool calls per reply. "Today" = `client_date` if it is a real date within ±1 day of the server's UTC date, else the server's UTC date; it sets the prompt date and every tool's today. |

### 5.7 Dashboard summary

| Method | Path | Body | Response | Notes |
|---|---|---|---|---|
| GET | `/api/summary` | none | `{ "text\|null", "data_hash", "model\|null", "created_at\|null", "stale": bool }` | Cache only. Never calls AI. |
| POST | `/api/summary/refresh` | `{}` | SSE (5.8): `text_delta`, then `done` | One AI call. 409 `ai_not_configured` without key. |

### 5.8 SSE events

Content type `text/event-stream`. Each event: `event:` line plus JSON `data:` line.

| Stream | Events in order |
|---|---|
| chat reply | `message_start` `{message_id}` → `text_delta` `{text}`* → per tool: `tool_call` `{id,name,input}`, `tool_result` `{id,summary}` (max 500 chars) → `message_done` `{message_id,input_tokens,output_tokens}`; or `error` `{code,message}` |
| import categorize | `progress` `{stage: "rules\|ai", done, total, tokens_used}`* → `batch_done` `{ready, needs_review}`; or `error` |
| summary refresh | `text_delta` `{text}`* → `done` `{data_hash, created_at}`; or `error` |

Error codes: `ai_not_configured`, `provider_error` (no key, no body text), `provider_timeout` (60 s), `cap_reached`, `invalid_input`, `not_found`, `conflict`, `unknown_setting`, `auth_required`.

## 6. Sync protocol

Pull
1. Read `last_server_rev` (`LAST_REV_KEY`, `settings` store, integer as text). First run: `0`.
2. `GET /api/sync/pull?since_rev=<last>&limit=500`. Repeat with `next_cursor` until null.
3. Merge each change with the current `syncNow` logic (`isNewer`; tie → local wins; a newer local soft delete keeps the delete). Record conflicts as today.
4. After the last page succeeds, save the FIRST page's `server_rev` as the new `last_server_rev`. If any page fails, keep the old value; the next pull repeats the same rows (merge is idempotent).
5. Save the time of the sync (client clock) as `last_synced_at`. It is for display only and is not a cursor.

Push
1. Read the outbox in order (`getOutbox()`).
2. `POST /api/sync/push` in batches of 500 with `device_id`.
3. `applied` or `skipped` → mark outbox entry synced. `invalid` → keep it, `incrementOutboxRetries`, show the reason. After 5 retries, drop and warn (**GUESS** threshold).

Server merge (`server/sync/lww.ts`, pure)
- Row missing → apply.
- Incoming `updated_at` strictly greater → apply (deletes included).
- Equal or older → skip. (Equal: first write wins on the server. The browser keeps "local wins" on tie.)
- Undelete: an upsert with `deleted_at = null` and a newer `updated_at` applies.
- SQL form: `INSERT ... ON CONFLICT(id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at WHERE excluded.updated_at > <table>.updated_at`. The WHERE makes LWW atomic, so two concurrent pushes cannot overwrite a newer row.

Deletes: soft delete only. The browser removes a row from IndexedDB only after the server confirms the delete (same as today).

Delivery: the pull follows `rev`, so a write reaches every device even when its `updated_at` is old (an offline device pushing an old edit). Own pushes echo back on the next pull; the tie rule makes that a no-op.

Clock caveat: the LWW winner is still decided by `updated_at` from the client (`nowIso()`, `src/lib/utils/date.ts`). A slow device clock still loses a conflict, but the losing-side devices now receive the winner. Risk R3.

## 7. LLM key: security and privacy

Design
- The browser sends the key once, in `PUT /api/llm/config`. It gets back only `key_last4`.
- AES-256-GCM, random 12-byte IV per write, 16-byte tag, stored in `llm_config`.
- Key-encryption key (KEK), 32 bytes, in this order:
  1. Env `APP_SECRET` (32+ characters): KEK = `scrypt(APP_SECRET, "ynbb-kek-v1", 32)`. Preferred in Docker: keep it in an env file, not in the data volume.
  2. Else `${DATA_DIR}/app.key`, 32 random bytes, created on first run, mode `0600`. Warn on start if wider.
- Limit to state in the docs: if `budget.db` and `app.key` are copied together, the key can be decrypted. With `APP_SECRET` kept apart, copying the data volume alone is not enough.
- Logs: `/api/llm/*` bodies are never logged. A test asserts the key never appears in captured logs, including provider error text.
- Egress: only to the configured `base_url`. `fetch(..., { redirect: "error" })`. No retry on 401/403. Timeout 60 s.

Settings copy (grade 6)

> **Your AI key**
> If you add a key, the AI features send your budget data to the AI company you picked. That happens only when you use chat, import, or the summary, and only the text each feature needs is sent. Your key is saved on this computer, in your budget server's database, scrambled so it cannot be read without the secret. The app never shows your full key again. You can delete it at any time, and the AI features turn off.
> Without a key, the budget, CSV import, and rules still work. Nothing is sent to an AI company.

Privacy page (phase a): add one paragraph with the same facts. Remove Google wording.

## 8. Bulk statement import

### 8.1 Inputs
- CSV: `CSV_HEADER` format from `shared/csv.ts`, case-insensitive headers. Bank CSVs without a header row: not in v1 (warning shown).
- OFX/QFX: OFX 1.x (SGML, unclosed tags) and 2.x (XML). Read `STMTTRN`: `DTPOSTED`, `TRNAMT`, `FITID`, `NAME`, `MEMO`. Account from `ACCTID`/`BANKID`. Period from `DTSTART`/`DTEND`.
- PDF: text layer only, no OCR. `pdfjs-dist` legacy build (Node-safe). AI extracts rows (8.5). No text layer → `pdf_no_text`, file listed as skipped.
- Excel: out of v1. The npm `xlsx` package has known advisories, so it is not a cheap, safe add. Users export CSV instead.

### 8.2 Stages
1. Upload: multipart to `POST /api/import/batches`. Files stay in memory. Nothing written to disk.
2. Parse: file → `ParsedRow[]` (date, amount_cents, description_raw, account hint, fitid).
3. Detect: account from hint (name, or last 4 digits), else `default_account_id`, else "unknown". Period = min/max date. Warn if it overlaps an earlier batch for the same account.
   Decision (2026-12-13, final): when `default_account_id` is given, EVERY row of EVERY file goes to it. The name / last-4 / OFX ACCTID guess is kept only as `account_guess` and `accounts_found` (information). Without `default_account_id` (API users) the guess decides, as before.
   Legacy: dedupe also checks the key of the file's guessed account (old per-file rule), so earlier per-file imports still dedupe. Other accounts never match.
4. Normalise payee (`payee_clean`): lowercase; remove `#digits`, `*code`, trailing `xxxx` digits; drop digit runs longer than 3; collapse spaces; trim. `description_raw` untouched.
5. Dedupe (8.3).
6. Rules, no AI: longest substring match on `payee_clean`, same as `rules.svelte.ts`. Sets `decided_by = 'rule'`.
7. AI categorise (only rows without a category, only with a key): batches (8.6). Output per row: `type`, `category_id` (existing id or null), `tags`, `flags` (`transfer`, `credit_card_payment`, `refund`, `subscription`, `income`), `payee_clean`, `confidence` 0–1.
8. Flags are suggestions: transfer or credit-card payment → type `transfer`, paired on Review (same absolute amount, opposite sign, different accounts, within 3 days); refund → `refund`; income → `income`; subscription → suggest a `subscriptions` row (created only on commit with consent).
   Decision (2026-12-13, final): the whole import goes into ONE household account, so a bank debit and its card credit land in the same account. A same-account pair (same absolute amount, opposite sign, different `source_file`, within 3 days, a transfer flag or a payee keyword on one row) is left out: both rows `skipped`, proposal `internal_pair: true`, `pair_id`, `skip_reason`. They are not written, not duplicates, and not blocking. Keywords are in `TRANSFER_KEYWORDS` (server/import/transfers.ts).
   Re-import of the same files comes back as `skipped` again (the pair forms again). Review shows a "Left out (N)" section with "Include anyway" (PATCH `status: pending`, sets `kept_by_user`, so the row is never paired again).
   Known limit: pairing runs inside one batch. A bank file and a card file uploaded in separate batches are not paired.
9. Review (`ImportPage.svelte`): filters (needs review, duplicates, flagged). Approve all pending, approve one, skip, change category or payee. "Remember this" creates a rule (8.7).
10. Commit: list missing accounts, categories, groups; user confirms; then write.

### 8.3 Dedupe
- Key: `dedupe_key = sha256(date + "|" + amount_cents + "|" + payee_clean + "|" + account_id)`, first 32 hex chars, `node:crypto`.
- OFX with `FITID`: also `sha256("fitid|" + account_id + "|" + fitid)`. A row is a duplicate if either key matches.
- Existing transactions match on `transactions.import_id`. Legacy 8-hex ids from `importId()` also match, so old CSV imports are not doubled.
- `is_duplicate = 1` when a key matches an existing transaction or an earlier row in the same batch. Duplicates are greyed and never bulk-approved.
- A truncated SHA-256 has no practical collision risk at this size. The legacy 32-bit key is used only as a secondary check together with date and amount.

### 8.4 Parser choices
- CSV: reuse `parseCsv` (`shared/csv.ts`, tested in `src/test/utils/csv.test.ts`).
- OFX: own parser, about 150 lines, no dependency. **GUESS** that existing OFX npm packages are stale; not checked.
- PDF: `pdfjs-dist` over `pdf-parse`. It is actively released and has a Node legacy build. **GUESS** on size; measure in phase c. Scrambled table order is possible, so when the statement shows a total, compare it with the row sum.

### 8.5 PDF row extraction
- Send at most 12,000 characters per call, up to 3 pages per call, max 15 calls per file.
- Output (zod-validated): `{ "rows": [{ "date": "YYYY-MM-DD", "amount": int_cents, "description": string }], "statement_total_cents": int|null }`.
- Rows with missing or non-integer amounts are dropped and counted in `warnings`.

### 8.6 AI categorisation: batching and caps
- 40 rows per call. Each row sent as `{i, date, amount, payee_clean (max 80), account, type_hint}`. No full descriptions.
- Input ≤ 6,000 tokens per call (prompt plus category list, max 150 categories). Output `max_tokens` 1,500.
- Caps (proposed defaults, env-set):
  - Per batch: `IMPORT_AI_MAX_INPUT_TOKENS = 400000`, `IMPORT_AI_MAX_OUTPUT_TOKENS = 60000`. Reached → rest stays `decided_by = 'none'`, UI says "AI limit reached".
  - Per day, all AI routes: `AI_DAILY_TOKEN_CAP = 1000000`. Reached → 429 `cap_reached`.
  - Tokens from the provider's `usage`. If missing, estimate `chars / 4` and set `estimated = true`.
- SSE `progress` after each batch. One categorise job per batch at a time (409 otherwise). Batches run sequentially.
- UI shows tokens used and the cap, not money (no price table in v1).

### 8.7 Learn rules
- Trigger: user changes a category and ticks "Remember this", or after commit, when the same payee got the same category in 2+ approved rows.
- Writes a `rules` row: `merchant_pattern` = payee_clean lowercase, `category_id`, `source` = `user` or `learned`. Same pattern with a new category → update, no duplicate.
- Synced as the `rules` entity.

### 8.8 With no AI key
- Stages 1–6, 8 (rule-based flags only), 9, 10 still run. Phase c: categorise with no key returns `batch_done` `ai: false` (no 409).
- Phase c: PDF rows are read by AI at upload (not at categorise), because dedupe needs the rows. No key → PDF listed as skipped with "PDF needs an AI key".
- Import page text: "AI is off. Rules and matching still work. Add a key in Settings to categorise the rest with AI."

## 9. Chat

Behaviour
- Plain words, grade 6. Short answers. Says when it does not know. Amounts as `$1,234.56`. Names the date range it used.
- Prompt: short system prompt (under 1,500 tokens) with today's date, currency (`Account.currency`, default CAD), and tool list. No database dump.
- Tool results capped at 50 rows or 4,000 characters; longer results set `truncated: true`.
- Max 8 tool calls per user message. Reply `max_tokens` 1,024.
- Read-only. No tool writes data.

Tools (inputs as JSON Schema; one line per tool)

```json
{"name":"get_summary","description":"Income, spending and savings for one month.","input_schema":{"type":"object","properties":{"month":{"type":"string","pattern":"^\\d{4}-\\d{2}$"}},"required":["month"],"additionalProperties":false}}
{"name":"spending_by_category","description":"Total spent per category in a date range. Excludes transfers and income.","input_schema":{"type":"object","properties":{"start":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"end":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"limit":{"type":"integer","minimum":1,"maximum":30,"default":10}},"required":["start","end"],"additionalProperties":false}}
{"name":"list_transactions","description":"Transactions in a date range, newest first, optionally filtered.","input_schema":{"type":"object","properties":{"start":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"end":{"type":"string","pattern":"^\\d{4}-\\d{2}-\\d{2}$"},"category_name":{"type":"string","maxLength":80},"payee_contains":{"type":"string","maxLength":80},"min_cents":{"type":"integer"},"max_cents":{"type":"integer"},"limit":{"type":"integer","minimum":1,"maximum":50,"default":20}},"required":["start","end"],"additionalProperties":false}}
{"name":"budget_status","description":"For one month: budgeted, spent and left per category, or one category.","input_schema":{"type":"object","properties":{"month":{"type":"string","pattern":"^\\d{4}-\\d{2}$"},"category_name":{"type":"string","maxLength":80}},"required":["month"],"additionalProperties":false}}
{"name":"goals_progress","description":"Each goal: target, saved, percent done, months left at the monthly contribution.","input_schema":{"type":"object","properties":{},"additionalProperties":false}}
{"name":"net_worth","description":"Assets, liabilities and net worth now, or months back.","input_schema":{"type":"object","properties":{"months_back":{"type":"integer","minimum":0,"maximum":36,"default":0}},"additionalProperties":false}}
{"name":"can_i_afford","description":"Checks a purchase against the category's left and the total left this month.","input_schema":{"type":"object","properties":{"amount_cents":{"type":"integer","minimum":1},"category_name":{"type":"string","maxLength":80}},"required":["amount_cents"],"additionalProperties":false}}
{"name":"explain_remaining","description":"Plain-words reason for the left-to-assign or one category's left number.","input_schema":{"type":"object","properties":{"month":{"type":"string","pattern":"^\\d{4}-\\d{2}$"},"category_name":{"type":"string","maxLength":80}},"required":["month"],"additionalProperties":false}}
```

Handler rules
- Each handler validates input with zod. The same schema is the source for the JSON above (one file: `server/chat/tools.ts`).
- Prepared statements with bound parameters only. No SQL string building from input.
- Money formatting via `formatCents` (`src/lib/domain/money.ts`, moved to `shared/money.ts`).
- `get_summary` and `spending_by_category` reuse `src/lib/domain/budget.ts` and `reports.ts` where possible. Move them to `shared/` only if the server import needs it (phase d).

## 10. Dashboard summary and first-run flow

Summary
- AI input: fixed JSON, max 2,000 characters: this month's income, spending, left-to-assign, top 5 over-budget categories, goals (name, percent), net worth change over 1 month. No transaction descriptions.
- `data_hash = sha256(canonical JSON of input + provider + model)`.
- `GET /api/summary` returns cached text, "Updated <date>", and `stale`. If stale: "Your numbers changed. Refresh for a new summary."
- Refresh only on click (no background AI calls).
- Decision (phase e, user): when the Dashboard opens, AI regenerates once if the text is stale or missing, at most every 30 minutes, never in sample mode. The last run time is a local setting (`summary_last_auto`). Refresh on click is unchanged.
- No key: card reads "Add an AI key in Settings to get a plain summary."

First-run guide (Dashboard empty state, `OnboardingCard.svelte`)
1. Add your accounts (`AccountsSection`).
2. Import statements (`/import`, works without AI).
3. Review.
4. See your summary (needs key).
- Remove the Google Sheet step. Keep "Try with sample data" in Settings and on the empty Dashboard.
- Jargon tooltips for "left to assign", "rollover", "cadence", "transfer", "reimbursement", "FITID". Wording is a phase e copy task.

## 11. Phases

Gates for every phase; all must pass before the supervisor commits:

```
npm run lint
npm run typecheck      # now runs tsc for src/shared AND tsc -p tsconfig.server.json
npm test
npm run build
```

### Phase a: server, SQLite, sync client, remove Google and login

Create
- `server/index.ts`, `app.ts`, `config.ts`, `db/open.ts`, `db/migrations.ts`, `db/entities.ts`, `sync/routes.ts`, `sync/lww.ts`, `settings/routes.ts`, `static.ts`, `middleware/auth.ts`
- `server/test/sync-lww.test.ts`, `sync-routes.test.ts`, `schema.test.ts`, `settings.test.ts`, `static.test.ts`
- `src/lib/storage/http-sync.ts`, `src/lib/storage/api.ts`, `src/lib/components/settings/ServerTab.svelte`
- `src/test/storage/http-sync.test.ts`
- `tsconfig.server.json` (`types: ["node"]`, `erasableSyntaxOnly`, `allowImportingTsExtensions`, `module: NodeNext`, `noEmit`)
- `shared/types.ts`, `shared/money.ts`, `shared/splits.ts`, `shared/csv.ts` (moved; `$lib/` imports become relative)

Edit
- `package.json`: add `start` (`node server/index.ts`; Node 24 strips types; **GUESS** whether the flag is needed). `dev` = two terminals: `vite` and `node server/index.ts` (no new dep). Deps: `hono`, `@hono/node-server`, `zod`; dev: `@types/node`.
- `tsconfig.json` (include `shared/**`), `vite.config.ts` (alias `$shared`, proxy `/api`), `vitest.config.ts` (include server tests).
- `src/lib/storage/sync.ts`: `SheetsClient` → `SyncClient` (`pull`, `push`). Remove `ENTITY_TO_TAB`, `connectSpreadsheet`, `pushAllLocal`, `SHEET_ID_KEY`, `getSpreadsheetId`. Keep `syncNow` merge and outbox steps.
- `OnboardingCard.svelte` (remove line 7 import and line 22 step). `DataSourceTab.svelte` → delete, replaced by `ServerTab.svelte`. `DangerZoneTab.svelte` (copy). `SampleDataCard.svelte` (remove Connect block). `SettingsPage.svelte` (tab "Server").
- `App.svelte`: remove `LandingPage`, `SignInPage`, `authStore`, `hasData`/`landing`, routes `/`, `/sign-in`, `/sign-up`. `/` → Dashboard. Keep `/privacy`, `/cookies`, `?demo=1`.
- `PrivacyPage.svelte`, `CookiesPage.svelte`: remove Google wording; add section 7 paragraph.
- `src/test/storage/sync.test.ts`: rewrite the 3 tests against a mock `SyncClient`, same assertions.
- Delete: `src/lib/storage/google-sheets.ts`, `src/lib/storage/auth.ts`, `src/lib/stores/auth.svelte.ts`, `src/lib/services/connect.ts`, `src/lib/config/client-id.ts`, `src/routes/SignInPage.svelte`, `src/routes/LandingPage.svelte`, `src/lib/components/public/StartButtons.svelte`, `src/test/storage/sheet-contract.test.ts` (replaced by `server/test/schema.test.ts`), `src/test/config/client-id.test.ts`, `docs/google-client-id.md`. Keep `PublicLayout.svelte` (privacy pages use it).
- `docs/self-hosting.md`: rewrite for `npm start` and Docker.
- `README.md`, `.env.example`, `SECURITY.md`, `public/config.js`, `vercel.json`, `.github/workflows/docker.yml`: check and remove Google setup (**GUESS** lines; not read yet).
- `Dockerfile`: stage 1 `node:24-alpine` builds `dist/`. Stage 2 `node:24-alpine`: copy `dist`, `server`, `shared`, `package*.json`; `npm ci --omit=dev`; `ENV HOST=0.0.0.0 PORT=8080 DATA_DIR=/data`; `mkdir /data && chown node:node /data`; `USER node`; `VOLUME ["/data"]`; HEALTHCHECK `wget -q -O /dev/null http://127.0.0.1:8080/api/health`; `CMD ["node", "server/index.ts"]`. **GUESS** that the image runs without extra flags; test it.
- Delete `docker/nginx.conf`, `docker/entrypoint.sh`, `docker/security-headers.conf`. Security headers move to `server/static.ts`: CSP `default-src 'self'`, `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
- `docker-compose.yml`: remove `GOOGLE_CLIENT_ID`; `ports: ["127.0.0.1:8080:8080"]`; `volumes: ["ynbb-data:/data"]`; env `APP_SECRET: ${APP_SECRET:-}`.
- `.dockerignore`: add `data`, `*.db`, `*.key`.

Behaviour
- `HOST` default `127.0.0.1`. `PORT` default `8787` for `npm start`, `8080` in Docker.
- Non-loopback `HOST` with `AUTH_REQUIRED=false` → startup warning: "Server is open to your network with no login."
- `AUTH_REQUIRED=true` → exit code 1: "Login is not built yet. See docs/plan-sqlite-ai.md section 14."
- `DATA_DIR` created if missing. Migrations run on start.

Done when
- `npm start` serves the app at `http://127.0.0.1:8787`. Dashboard opens with no sign-in. No `googleapis` or `accounts.google.com` in `src/` or `server/` (grep empty).
- `GET /api/health` ok. Adding an account in the browser shows in `budget.db` after sync.
- `server/test/schema.test.ts` passes: 12 entity tables with indexes.
- Same push twice → second result `skipped`, row unchanged.
- Tests for deleted Google code are removed and listed in the phase report. All others pass.

Tests
1. LWW: newer applies; equal skips; older skips; delete applies; undelete applies.
2. Push idempotency.
3. Invalid payload (money `12.5`, bad `updated_at`) → `invalid` with reason; valid changes in the same batch still apply.
4. Pull pagination: 1,200 rows, `limit=500` → 3 pages, no duplicates or gaps.
5. Settings allow-list: unknown key → 404.
6. Static: `/` serves `index.html`; `/budget` falls back to `index.html`; `/api/unknown` → JSON 404.
7. Schema: 12 entity tables and indexes after migrate.
8. HttpSyncClient: first run pushes all local rows once; next run pushes only the outbox.

### Phase b: settings, AI key, provider layer

Create: `server/llm/config.ts`, `crypto.ts`, `providers.ts`, `routes.ts`; `src/lib/components/settings/AISection.svelte`; tests `server/test/llm-crypto.test.ts`, `llm-config.test.ts`, `llm-providers.test.ts`, `llm-logging.test.ts`.

Edit: `server/db/migrations.ts` (version 2: `llm_config`), `server/app.ts`, `SettingsPage.svelte` (AI tab), `PrivacyPage.svelte` (AI paragraph).

Provider interface

```ts
export interface ChatMessage { role: 'user' | 'assistant' | 'tool'; content: string; toolCallId?: string; toolName?: string; }
export interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown>; }
export type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'done'; inputTokens: number; outputTokens: number; estimated: boolean };
export interface ChatProvider {
  readonly name: 'anthropic' | 'openai_compatible' | 'mock';
  chat(req: { system: string; messages: ChatMessage[]; tools: ToolDef[]; stream: boolean; maxTokens: number; signal: AbortSignal }): AsyncIterable<ProviderEvent>;
}
```

- `anthropic`: `POST {base_url}/v1/messages` (default `https://api.anthropic.com`), headers `x-api-key`, `anthropic-version: 2023-06-01`. Model examples: `claude-haiku-5-5`, `claude-sonnet-5-5` (confirm on the account in phase b).
- `openai_compatible`: `POST {base_url}/chat/completions`, `Authorization: Bearer`, `stream: true`, function tools. Works with OpenRouter (`https://openrouter.ai/api/v1`) and local servers (`http://localhost:11434/v1`).
- `mock`: test only. Never shown in the UI.
- Tests inject a fake `fetch`. Fake key: `test-key-0000`.

Done when
- PUT key → GET shows `key_last4` only. Reading the raw `budget.db` bytes does not contain the key.
- Provider error containing the key → logged text has no key.
- `http://example.com` base URL → 400 `invalid_input`.
- `POST /api/llm/test` with mock → ok.

### Phase c: import pipeline and review

Create: `server/import/*.ts` (parse-csv, parse-ofx, parse-pdf, detect, normalise, dedupe, caps, pipeline, routes); tests `server/test/import-*.test.ts` (csv, ofx, pdf, dedupe, normalise, caps, pipeline without AI, pipeline with mock AI); fixtures `src/test/fixtures/import/` (synthetic CSV and OFX; PDF text-layer fixture generated in test, **GUESS**); `src/lib/components/import/ImportWizard.svelte`, `ReviewTable.svelte`, `RuleLearnDialog.svelte`; `src/routes/ImportPage.svelte`; `src/lib/stores/import.svelte.ts`; `src/lib/api/import-client.ts`.

Edit: `src/App.svelte` (route `/import`), `nav.ts` (Import under Overview), `ImportPreview.svelte` (delete; Transactions page links to `/import`).

Done when
- CSV batch, no key: parse → dedupe → rules → review → commit → rows in `budget.db`. Same file again → all `is_duplicate`.
- OFX synthetic sample: same result.
- PDF with text layer + mock AI → rows. PDF without text → `pdf_no_text`.
- Cap reached → rest `decided_by = 'none'`, cap shown.
- Commit refused while a non-duplicate row is `pending`.
- Learn: "Remember this" creates a rule; next import of that payee gets `decided_by = 'rule'`.

### Phase d: chat with read-only tools

Create: `server/chat/tools.ts`, `stream.ts`, `routes.ts`; tests `server/test/chat-tools.test.ts` (one per tool, seeded synthetic DB), `chat-loop.test.ts` (mock: tool call → result → text; 8-call cap; no write tool exists); `src/routes/ChatPage.svelte`; `src/lib/components/chat/ChatThread.svelte`, `MessageBubble.svelte`; `src/lib/stores/chat.svelte.ts`; `src/lib/api/sse.ts` (uses `fetch` + `ReadableStream`, because `EventSource` cannot POST).

Edit: `server/db/migrations.ts` (version 3: `chat_threads`, `chat_messages`), `App.svelte` (route `/chat`), `nav.ts` (Chat under Overview).

Loop (`stream.ts`)
1. Save user message. Load the last 20 messages.
2. Call `provider.chat`. Forward `text_delta`.
3. On `tool_call`: unknown name → tool error text to model (no crash). Validate with zod, run handler, save a `tool` row, send `tool_call` and `tool_result` (summary ≤ 500 chars).
4. Repeat until `done` or 8 tool calls. Save assistant message, send `message_done`.
5. Browser disconnect → abort provider via `AbortSignal`, save partial text with `[stopped]`.

Done when
- "How much did I spend on groceries in March?" (mock) → `spending_by_category` runs; numbers match seeded fixtures.
- Each tool has a test. Bad input → error returned to model.
- Test: no tool name starts with `create_`, `update_`, `delete_`, `set_`.
- 30-chunk reply reaches the reader in order.

### Phase e: dashboard summary and first-run flow

Create: `server/summary/cache.ts`, `input.ts`, `routes.ts`; test `server/test/summary-cache.test.ts` (hash changes on transaction change; GET never calls AI; stale flag); `src/lib/components/dashboard/SummaryCard.svelte`; `src/lib/components/layout/FirstRunGuide.svelte`.

Edit: `DashboardPage.svelte`, `OnboardingCard.svelte`, tooltips in `src/lib/components/ui/`. Copy pass to grade 6 across Dashboard, Import, Chat, AI settings (`design:ux-copy` skill; no AI call to write copy).

Done when
- With key: Refresh streams text; reload shows cached text and date; changing a transaction shows "Your numbers changed."
- Without key: no AI call, plain "Add an AI key" line.
- Empty DB: guide shows four steps; sample button works.
- Grade-6 check: manual review list in the phase report (**GUESS**: no readability tool in this plan).

## 12. Risks (ranked)

R1. Dedupe or merge errors double or drop money. Mitigation: two keys (8.3), commit refuses pending non-duplicates, overlap tests, counts shown before commit.

R2. PDF quality. Scanned PDFs fail; table order can scramble; `pdfjs-dist` size **GUESS**. Mitigation: text layer only, total check, clear error. Measure in phase c before keeping it.

R3. Sync clock skew: client `updated_at` decides LWW, so a slow clock loses writes. Same risk as Sheets today. Mitigation: show clock offset from `server_time` in Settings (Q2).

R4. AI cost and key leakage. Mitigation: caps (8.6); key encrypted; `/api/llm/*` never logged; tests check DB bytes and logs.

R5. SSE buffering behind a proxy (nginx buffers by default). Mitigation: send `X-Accel-Buffering: no` and `Cache-Control: no-cache`; document for users with a proxy.

Other: `node:sqlite` is marked experimental in Node docs (**GUESS** current status; check Node 24 docs in phase a). Dev box is Node 26; gates must run on Node 24 (Docker or `nvm`).

## 13. Open questions (max 5)

Q1. Run TypeScript directly with Node type stripping, or compile `server/` with `tsc`?
- Pick: type stripping, with `tsc` for typecheck only. Switch only if Node 24 rejects a file in phase a.

Q2. Sync winner: which clock decides a conflict? (Delivery is settled: the pull follows server `rev`, plan 5.2 and 6.)
- Pick: client `updated_at` decides the winner (same as today). Show clock offset from `/api/health` `server_time` in Settings. Revisit with a second device.

Q3. Excel import in v1?
- Pick: no. Ask users to export CSV. Revisit on request.

Q4. Daily AI cap default (1,000,000 tokens)?
- Pick: keep it, show usage in Settings, user changes it by env var.

Q5. Existing Google Sheet data on users' machines?
- Pick: no automatic delete. One-line first-run notice, following the v1→v2 notice pattern in `indexeddb.ts`.

## 14. Deferred: login/auth

Status: not built. Only the flag and its guard exist.

Plan for later
- Env `AUTH_REQUIRED` (default `false`). When `true`, every `/api/*` route except `/api/health` needs `Authorization: Bearer <token>`.
- Token: env `APP_TOKEN` is never kept in plain form. Store `scrypt(token, salt, 64)` plus salt in `settings` (`auth_token_hash`). Compare with `timingSafeEqual`.
- Browser asks for the token once and keeps it in `sessionStorage`, not `localStorage`. UI is a later task.
- Phase a: `AUTH_REQUIRED=true` refuses to start.

Security note (applies now)
- With `AUTH_REQUIRED=false`, anyone who can reach the server can read and change all budget data, and can use the AI key through chat and import routes.
- Default `HOST` is `127.0.0.1`: only this computer can connect.
- Compose publishes `127.0.0.1:8080:8080`. Changing it to `8080:8080` opens the server to your network. Do not do that without auth.
- Do not expose this server to the internet. No login, no rate limit.
