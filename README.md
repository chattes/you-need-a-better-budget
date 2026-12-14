# You Need a Better Budget (YNBB)

A free, open-source budgeting app. You can run it on your own computer with a small Node server and one SQLite file.

- **Free and open source** under the MIT license.
- **Local-first.** The app keeps a local copy in your browser and syncs with your own server.
- **Your data, one file.** The server saves everything in `budget.db`, on a disk you control.

## Screenshots

_Screenshot placeholder: Dashboard_

_Screenshot placeholder: Budget (assign money to categories)_

_Screenshot placeholder: Activity (transactions and CSV import/export)_

_Screenshot placeholder: Reports and Net Worth_

## Features

- **Budget:** plan a monthly income, set a target for each category, and see what is left to assign.
- **Activity:** add income, expenses, refunds and transfers. Split one transaction across categories. Import and export CSV files.
- **Accounts:** track cash, bank and credit accounts, with a register page for each one.
- **Credit cards:** each card has a payment category, so you can see whether the card bill is covered.
- **Goals:** savings and debt goals with a projected completion month.
- **Calendar and subscriptions:** see scheduled and recurring payments.
- **Reports:** spending by group, cash flow over time, and trouble spots.
- **Net worth:** assets, liabilities, and a trend chart. Save snapshots over time.
- **Sample data:** try the app with example data, then clear it with one click.
- **Light and dark themes.**

## Privacy

- **Your data stays with you.** The server saves data only in the `budget.db` file on your computer (or in your Docker volume).
- **No analytics, no ads, no tracking cookies.**
- **No login yet.** Run YNBB only on your own computer. Do not expose it to your network.

## Quick start

Full steps are in [docs/self-hosting.md](docs/self-hosting.md).

### Option 1: run with npm

Requires Node.js 24.

```bash
npm ci
npm run build
npm start
```

Open http://127.0.0.1:8787.

### Option 2: run with Docker Compose

```bash
docker compose up -d
```

Open http://127.0.0.1:8080.

### Option 3: develop

```bash
npm ci
npm run dev
```

Open http://localhost:5173. The dev page talks to the server on port 8787, so start it too with `npm run dev:server`.

### Static demo (Vercel)

The Vercel deploy serves only the static app. It has no server, so it cannot save data. Full features need the Node server above.

## Scripts

```bash
npm run dev        # Vite dev server
npm run dev:server # Node server with auto-restart
npm run build      # Production build into dist/
npm start          # Run the Node server (serves dist/ and /api)
npm test           # Unit tests (Vitest)
npm run lint       # ESLint
npm run typecheck  # TypeScript checks (app and server)
npm run format     # Prettier
```

## Project layout

- `src/lib/domain/`: the budget engine. Pure TypeScript with no UI and no I/O. Money is stored as integer cents.
- `src/lib/storage/`: local cache and sync with the server.
- `src/lib/components/` and `src/routes/`: the Svelte 5 user interface.
- `server/`: the Hono server with `node:sqlite`. It serves `dist/` and `/api/*`.
- `shared/`: types and utilities shared between the app and the server.
- `Dockerfile`, `docker-compose.yml`: the Docker image and compose file.

## Contributing

Bug reports, feature ideas and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first.

## Security

Please report security problems privately. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
