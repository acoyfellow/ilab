import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { randomBytes } from "node:crypto";
import { readBoundedBuffer } from "./http-safety.mjs";

const RELAY_RAW = process.env.ILAB_RELAY_URL || process.env.LAB_RELAY_URL;
if (!RELAY_RAW) {
  throw new Error("ILAB_RELAY_URL is required (e.g. https://ilab-relay.example.com)");
}
const RELAY = new URL(RELAY_RAW);
const LOCAL_PORT = Number(process.env.ILAB_RELAY_LOCAL_PORT || process.env.LAB_RELAY_LOCAL_PORT || 8082);
const MESH_HOST = process.env.ILAB_MESH_HOST || process.env.LAB_MESH_HOST || "127.0.0.1";
const VERIFY_PORT = Number(process.env.ILAB_VERIFY_PORT || process.env.LAB_VERIFY_PORT || 8090);
const TICKET_TTL_MS = 30_000;
const MAX_BODY_BYTES = 2_000_000;

const tickets = new Map();
const stats = { sent: 0, verified: 0, rejected: 0 };

function issueTicket() {
  const ticket = randomBytes(24).toString("base64url");
  tickets.set(ticket, Date.now() + TICKET_TTL_MS);
  return ticket;
}

function redeemTicket(ticket) {
  const expiresAt = tickets.get(ticket);
  tickets.delete(ticket);
  return Boolean(expiresAt && expiresAt > Date.now());
}

setInterval(() => {
  const now = Date.now();
  for (const [ticket, expiresAt] of tickets) if (expiresAt <= now) tickets.delete(ticket);
}, 10_000).unref();

createServer((req, res) => {
  const url = new URL(req.url, "http://verify");
  const ok = url.pathname === "/verify" && redeemTicket(url.searchParams.get("ticket") || "");
  ok ? stats.verified++ : stats.rejected++;
  res.writeHead(ok ? 200 : 403, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok }));
}).listen(VERIFY_PORT, MESH_HOST, () => console.log(`ilab verify on ${MESH_HOST}:${VERIFY_PORT}`));

const VERIFY_RETRIES = 2;
const VERIFY_RETRY_MS = 1500;
const UNCONFIRMED = "ticket not confirmed";

const sendUpstream = (req, body) =>
  new Promise((resolve, reject) => {
    const headers = { ...req.headers, host: RELAY.host, "x-lab-ticket": issueTicket(), "content-length": String(body.length) };
    delete headers.authorization;
    const upstream = httpsRequest({ hostname: RELAY.hostname, port: 443, path: req.url, method: req.method, headers }, resolve);
    upstream.on("error", reject);
    upstream.end(body);
  });

const isUnconfirmed = async (upstreamRes) => {
  if (upstreamRes.statusCode !== 403) return { retry: false };
  const text = (await readBoundedBuffer(upstreamRes, MAX_BODY_BYTES)).toString("utf8");
  return { retry: text.includes(UNCONFIRMED), text };
};

createServer(async (req, res) => {
  if (req.url === "/stats") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ...stats, pending: tickets.size }));
  }
  stats.sent++;
  try {
    const body = await readBoundedBuffer(req, MAX_BODY_BYTES);
    for (let attempt = 0; ; attempt++) {
      const upstreamRes = await sendUpstream(req, body);
      const { retry, text } = await isUnconfirmed(upstreamRes);
      if (retry && attempt < VERIFY_RETRIES) {
        stats.retried = (stats.retried ?? 0) + 1;
        console.error(`verify not confirmed, retry ${attempt + 1}/${VERIFY_RETRIES}`);
        await new Promise((done) => setTimeout(done, VERIFY_RETRY_MS * (attempt + 1)));
        continue;
      }
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      if (text !== undefined) return res.end(text);
      return upstreamRes.pipe(res);
    }
  } catch (e) {
    const code = e?.statusCode || 502;
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `relay error: ${e.message}` } }));
  }
}).listen(LOCAL_PORT, "127.0.0.1", () => console.log(`ilab relay client on 127.0.0.1:${LOCAL_PORT} -> ${RELAY.origin}`));
