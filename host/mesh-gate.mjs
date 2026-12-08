import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const MESH_HOST = process.env.ILAB_MESH_HOST || process.env.MESH_HOST || "127.0.0.1";
const PORT = Number(process.env.ILAB_GATE_PORT || process.env.GATE_PORT || 8093);
const TARGET_PORT = Number(process.env.ILAB_PORT || process.env.LAB_PORT || 8080);
const SECRET_FILE = process.env.ILAB_GATE_SECRET_FILE || process.env.GATE_SECRET_FILE || join(homedir(), ".config", "ilab", "gate.secret");
const SECRET_TEXT = readFileSync(SECRET_FILE, "utf8").trim();
if (SECRET_TEXT.length < 32) {
  throw new Error(`gate secret in ${SECRET_FILE} must be at least 32 characters`);
}
const SECRET = Buffer.from(SECRET_TEXT);
const HEADER = "x-lab-gate";

const allowed = (headers) => {
  const given = Buffer.from(String(headers[HEADER] || ""));
  return given.length === SECRET.length && timingSafeEqual(given, SECRET);
};

const forwardHeaders = (headers) => {
  const out = { ...headers, host: `127.0.0.1:${TARGET_PORT}` };
  delete out[HEADER];
  return out;
};

const server = createServer((req, res) => {
  if (!allowed(req.headers)) {
    res.writeHead(403, { "content-type": "text/plain" }).end("forbidden");
    return;
  }
  const upstream = httpRequest(
    { host: "127.0.0.1", port: TARGET_PORT, method: req.method, path: req.url, headers: forwardHeaders(req.headers) },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end("upstream down")));
  req.pipe(upstream);
});

server.on("upgrade", (req, socket, head) => {
  if (!allowed(req.headers)) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const upstream = connect(TARGET_PORT, "127.0.0.1", () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [key, value] of Object.entries(forwardHeaders(req.headers))) lines.push(`${key}: ${value}`);
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.on("error", close);
  socket.on("error", close);
});

server.listen(PORT, MESH_HOST, () => console.log(`ilab mesh gate on ${MESH_HOST}:${PORT} -> 127.0.0.1:${TARGET_PORT}`));
