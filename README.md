# PM2 Web UI

Self-hosted web dashboard and multi-node manager for PM2. Monitor processes, inspect logs, track errors/crashes, and deploy Git apps across servers from one UI.

## Features

- **Multi-node control:** Master server manages local PM2 plus remote workers connected over an outbound, encrypted WebSocket relay (Ed25519 auth + X25519/AES-256-GCM).
- **Process management:** Start, stop, restart, reload, scale, batch actions, masked env var inspection (audit-logged), and allow-listed PM2 plugins.
- **Monitoring & logs:** Host/process telemetry, Prometheus export (`/metrics`), multi-resolution log summaries, live log drawer, error traces, and crash history stored in SQLite (`node:sqlite`, WAL mode).
- **Git deployments:** Atomic release directories with symlinks, manual/webhook deploys, rollbacks, and multi-node deploys.
- **Security:** `scrypt` password hashing, `HttpOnly` refresh cookies with rotation, optional TOTP 2FA, scoped PATs, RBAC (`admin`, `operator`, `viewer`), account lockout, and audit logs.

## Requirements

- **Node.js `>=22.13.0`** (uses built-in `node:sqlite`)
- **PM2** installed on each managed host (`npm i -g pm2`)

## Quick Start

### Install from Release Tarball (lightweight — only installs `pm2`)

Pure-JS backend dependencies are bundled into `dist/`, so installing the release tarball skips dev/frontend/Fastify/Zod packages.

```bash
npm i -g https://github.com/ImDarkShadow/pm2-webui/releases/download/v1.2.0/pm2-webui-1.2.0.tgz
```

### Run Master

```bash
pm2-webui
# or via npx:
npx pm2-webui
```

Open `http://localhost:3005`.

- Default username: `admin`
- Default password: `adminpassword123` (change on first login, or set `ADMIN_PASSWORD`)

### Run a Worker Agent

On a remote machine (run as the same OS user that owns PM2):

```bash
MASTER_WS_URL=http://<master-ip>:3005 \
AGENT_HOSTNAME=worker-01 \
JOIN_TOKEN=<optional-cluster-token> \
pm2-webui agent
```

Approve new workers under **Nodes** in the dashboard, or pass a matching `JOIN_TOKEN` / `CLUSTER_JOIN_TOKEN` for auto-enrollment.

### Reverse Proxy Note

Forward WebSocket headers (`Upgrade` / `Connection`) to port `3005`, disable proxy buffering for SSE (`/api/v1/stream`), and set `TRUST_PROXY=true` on the master.

## Environment Variables

See [`.env.master.example`](./.env.master.example) and [`.env.agent.example`](./.env.agent.example) for full templates.

**Master**

| Variable             | Default               | Description                                |
| :------------------- | :-------------------- | :----------------------------------------- |
| `PORT`               | `3005`                | HTTP/WebSocket listen port                 |
| `MASTER_DATA_DIR`    | `~/.pm2-webui/master` | Data directory (`master.db`, secrets)      |
| `JWT_SECRET`         | _(auto-generated)_    | Secret for JWTs and 2FA encryption         |
| `ADMIN_USER`         | `admin`               | Initial admin username                     |
| `ADMIN_PASSWORD`     | `adminpassword123`    | Initial admin password                     |
| `CLUSTER_JOIN_TOKEN` | _(none)_              | Shared token for automatic worker approval |
| `TRUST_PROXY`        | `false`               | Enable when behind Nginx/Caddy             |
| `CORS_ORIGIN`        | _(same-origin)_       | Comma-separated allowed origins            |
| `COOKIE_SECURE`      | _(auto)_              | Override `Secure` flag on refresh cookie   |

**Worker Agent**

| Variable                 | Default              | Description                            |
| :----------------------- | :------------------- | :------------------------------------- |
| `MASTER_WS_URL`          | _(none)_             | Master URL (`http://` or `https://`)   |
| `JOIN_TOKEN`             | _(none)_             | Must match master `CLUSTER_JOIN_TOKEN` |
| `AGENT_HOSTNAME`         | `os.hostname()`      | Display name in the dashboard          |
| `AGENT_DATA_DIR`         | `~/.pm2-webui/agent` | Local DB, logs, and Git app releases   |
| `METRICS_INTERVAL_MS`    | `5000`               | Sampling interval in ms                |
| `LOG_RETENTION_DAYS`     | `7`                  | Log summary retention                  |
| `METRICS_RETENTION_DAYS` | `30`                 | Historical metrics retention           |

## Development

Requires `pnpm@10+`.

```bash
git clone https://github.com/ImDarkShadow/pm2-webui.git
cd pm2-webui
pnpm install
pnpm build       # Build workspaces, web UI, and esbuild bundles
pnpm test        # Run Vitest suite
pnpm run typecheck
pnpm run lint
```

Run locally from the repo:

```bash
node bin/pm2-webui.js          # Master
node bin/pm2-webui.js agent    # Worker agent
```

Layout:

```text
packages/
├── shared/       # Types, Zod schemas, crypto, protocol, RBAC
├── agent-core/   # PM2 queue, metrics, logs, Git deploys, WS client
├── master/       # Fastify API, auth, registry, relay proxy, SQLite
└── web/          # React + Vite dashboard
```

## License

[AGPL-3.0](LICENSE)
