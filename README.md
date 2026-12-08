# ilab

**ilab** is a durable, self-hosted coding lab designed to run on spare Linux hardware (such as a repurposed iMac or mini PC). It combines local `llama.cpp` inference, crash-resilient Pi coding-agent sessions, a Foldkit + Effect web client, and zero-trust ingress through Cloudflare Access and Cloudflare Mesh.

![ilab web UI showing durable coding chats, live tool execution, and context gauge](docs/screenshot.png)

## Architecture

```
Browser (HTTPS + Cloudflare Access)
  -> workers/gate (verifies RS256 Access JWT + email, injects x-lab-gate secret)
    -> Cloudflare Mesh (private overlay)
      -> host/mesh-gate.mjs (constant-time x-lab-gate check -> 127.0.0.1:8080)
        -> host/server.mjs (serves client/dist, REST API, WebSocket bridges)
          ├── host/pi-host.mjs   (:8788, durable Pi RPC sessions as .jsonl + auto-resume)
          ├── durable/           (:8787, local workerd Durable Objects: PiAgent + ScreenDO)
          ├── llama-server       (:8081, local GGUF router with --api-key-file)
          └── host/relay-client.mjs (:8082 -> workers/relay -> Cloudflare Workers AI)
                └── :8090/verify (one-time 30s ticket confirmed back over Mesh)
```

## Repository Layout

| Path | Role |
| --- | --- |
| `host/` | Loopback Node.js daemons (`server.mjs`, `pi-host.mjs`, `mesh-gate.mjs`, `relay-client.mjs`, `agent.mjs`, `http-safety.mjs`). |
| `client/` | Foldkit + Effect + Vite responsive web UI (desktop, mobile PWA, and synced kiosk screen). |
| `durable/` | Local `workerd` Durable Objects (`PiAgent` SQLite-backed sessions + `ScreenDO` live viewport sync). |
| `shared/` | Effect `Schema` definitions shared between `client/` and `durable/`. |
| `workers/gate/` | Cloudflare Worker enforcing Cloudflare Access RS256 JWT + `OWNER_EMAIL` before proxying over Mesh. |
| `workers/relay/` | Cloudflare Worker relaying OpenAI-compatible requests to Workers AI with a daily `Budget` Durable Object and Mesh ticket verification. |
| `deploy/` | Systemd unit templates and Linux host hardening script (`harden.sh`). |
| `scripts/oss-audit.mjs` | Automated zero-leak scanner checking for secrets, internal hostnames, emails, account IDs, and private IPs. |
| `test/security.test.mjs` | Security regression tests covering path containment, request body limits, and Access JWT verification. |

## Quick Start

### 1. Install dependencies & build the client

```bash
npm install
npm --prefix client install
npm --prefix client run build
npm --prefix durable install
```

### 2. Configure host environment

Create `/etc/ilab/ilab.env` (never commit secrets):

```bash
ILAB_DATA_DIR=/var/lib/ilab
ILAB_HOST=127.0.0.1
ILAB_PORT=8080
ILAB_MESH_HOST=<your-mesh-ip>
ILAB_GATE_SECRET_FILE=/etc/ilab/gate.secret
ILAB_RELAY_URL=https://ilab-relay.example.com
ILAB_LLM_URL=http://127.0.0.1:8081
ILAB_LLM_API_KEY=<matches /etc/ilab/llm.key>
```

Generate high-entropy secrets:

```bash
openssl rand -hex 32 | sudo tee /etc/ilab/gate.secret >/dev/null
openssl rand -hex 32 | sudo tee /etc/ilab/llm.key >/dev/null
sudo chmod 600 /etc/ilab/gate.secret /etc/ilab/llm.key
```

### 3. Deploy the Cloudflare Workers (optional remote access & Workers AI relay)

1. Copy `workers/gate/wrangler.example.jsonc` to `workers/gate/wrangler.jsonc` (gitignored) and fill in your account ID, Access team, `ACCESS_AUD`, `OWNER_EMAIL`, and Mesh `ORIGIN_GATE`.
2. Set the shared gate secret on the Worker:
   ```bash
   wrangler secret put GATE_SECRET -c workers/gate/wrangler.jsonc
   ```
3. Copy `workers/relay/wrangler.example.jsonc` to `workers/relay/wrangler.jsonc` (gitignored) and configure `ORIGIN_VERIFY_URL`, `ALLOWED_MODELS`, and `DAILY_REQUEST_CAP`.

### 4. Run checks & security audit

```bash
npm run check
```

## Security

See [SECURITY.md](./SECURITY.md) for the full threat model, loopback authentication rules, and safe practices for giving coding agents CLI credentials.

## License

MIT — see [LICENSE](./LICENSE).
