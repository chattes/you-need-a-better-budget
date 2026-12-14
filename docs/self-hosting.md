# Run YNBB on your own computer

YNBB has two parts:

- A web page (the app).
- A small server that saves your budget in one file, `budget.db`.

The server gives the page its data. Your budget stays in `budget.db` on your computer.

There is no login yet. Only run YNBB on your own computer. Do not share its port with your network.

## Run it with npm

You need Node.js 24.

```bash
npm ci
npm run build
npm start
```

Open http://127.0.0.1:8787 in your browser.

Stop the server with `Ctrl+C`.

## Run it with Docker Compose

You need Docker with Compose.

```bash
docker compose up -d
```

Open http://127.0.0.1:8080 in your browser.

Stop it with:

```bash
docker compose down
```

Your data stays when you stop it. It is in a Docker volume named `ynbb-data`.

## Where is my data?

- With npm: in `data/budget.db`, inside the project folder. The folder is made for you.
- With Docker Compose: inside the Docker volume `ynbb-data`. The file is `/data/budget.db` inside the container.

Use a different folder with the `DATA_DIR` setting (see the table below).

## Back up your data

Stop the server first. Then copy the file.

**npm:**

```bash
cp data/budget.db ~/backups/budget-$(date +%F).db
```

If you have the `sqlite3` tool, you can also make a copy while the server runs:

```bash
sqlite3 data/budget.db ".backup '$HOME/backups/budget-backup.db'"
```

**Docker Compose:**

```bash
docker compose down
docker run --rm -v ynbb-data:/data -v "$PWD":/backup alpine cp /data/budget.db /backup/budget-backup.db
docker compose up -d
```

Keep backups in a safe place. Anyone who has the file can read your budget.

## Settings

Put settings in a file named `.env` (copy `.env.example`). Never put a real secret in a file you share.

| Setting | Default (npm) | Default (Docker) | What it does |
|---------|---------------|------------------|--------------|
| `HOST` | `127.0.0.1` | `0.0.0.0` | The network address the server listens on. `127.0.0.1` means only your own computer. |
| `PORT` | `8787` | `8080` | The port the server listens on. |
| `DATA_DIR` | `./data` | `/data` | The folder that holds `budget.db`. |
| `AUTH_REQUIRED` | `false` | `false` | Login is not built yet. Keep it `false`. If you set `true`, the server will not start. |
| `APP_SECRET` | empty | empty | Reserved for a future login. Leave it empty. |

## Security

- Keep the address at `127.0.0.1`. That address works only on your own computer.
- Do not change the Docker port to `8080:8080`. That would open the server to your whole network, and anyone could read or change your budget.
- If you want to use YNBB from another device, put a login in front of it first. That is not built yet.
- Keep Docker, Node.js and your computer updated.
