# Security Model

`ilab` runs an AI coding agent with local shell and file tools on a dedicated host. Treat the host as a **single-owner, isolated lab machine**, never as a multi-tenant server or a corporate workstation.

## Defense-in-Depth Layers

1. **Edge Identity (`workers/gate`)**
   - Every external request must pass Cloudflare Access and carry a valid `cf-access-jwt-assertion` header.
   - `verifyAccessJwt()` enforces `alg === "RS256"`, valid JWKS RSA signature, exact `iss` (`https://<ACCESS_TEAM>.cloudflareaccess.com`), `aud`, `exp`, `nbf`, and exact `email === OWNER_EMAIL`.
   - The Worker strips `cf-access-jwt-assertion` and `cookie` before forwarding and injects a shared `x-lab-gate` secret header over the private Mesh link.
2. **Origin Mesh Gate (`host/mesh-gate.mjs`)**
   - Listens only on `ILAB_MESH_HOST` (defaults to `127.0.0.1` so accidental launches never bind `0.0.0.0`).
   - Refuses to boot if the gate secret is shorter than 32 characters and validates `x-lab-gate` with `crypto.timingSafeEqual`.
3. **One-Time Relay Tickets (`host/relay-client.mjs` + `workers/relay`)**
   - Outbound calls to Workers AI attach a single-use, 30-second random ticket (`x-lab-ticket`).
   - The Relay Worker confirms that ticket directly against the origin host over Mesh before spending from its daily `Budget` Durable Object.
4. **Host Loopback Hygiene**
   - `server.mjs`, `pi-host.mjs`, `durable/`, and `llama-server` all bind strictly to `127.0.0.1`.
   - `deploy/llm.service` passes `--api-key-file` and `--no-webui` so local browser tabs cannot invoke `llama-server` unauthenticated.
   - `host/http-safety.mjs` enforces `path.resolve` prefix containment (`safeResolveWithin`) on all file/snapshot routes and a 2 MB cap (`readBoundedBuffer`) on request bodies.

## Important Boundaries

- **Do not run `ilab` on a corporate laptop or share corporate API credentials over tunnels.** Keep `ilab` on a dedicated personal host with least-privilege, scoped tokens.
- **Keep sessions and secrets out of Git.** `.gitignore` blocks `sessions/`, `durable-state/`, `snapshots/`, `*.secret`, `*.key`, `.dev.vars`, and real `wrangler.jsonc` files in `workers/`.
- **Agent CLI credentials:** Never store global/unscoped cloud tokens in plaintext readable by the agent. Prefer short-lived, account-scoped tokens or an edge/local credential proxy (`varlock proxy` or an Access-gated lease proxy).

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on this repository instead of opening a public issue.
