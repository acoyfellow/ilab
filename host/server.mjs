import { createServer } from "node:http";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { existsSync, watch } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join, extname, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { createAgent } from "./agent.mjs";
import { readJsonBody, safeResolveWithin } from "./http-safety.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_DIR = process.env.ILAB_DATA_DIR || join(homedir(), ".ilab");
const UI_DIR = process.env.ILAB_UI_DIR || join(REPO_ROOT, "client", "dist");
const SNAP_DIR = process.env.ILAB_SNAP_DIR || join(DATA_DIR, "snapshots");
const PORT = Number(process.env.ILAB_PORT || process.env.LAB_PORT || 8080);
const HOST = process.env.ILAB_HOST || process.env.LAB_HOST || "127.0.0.1";
const CAMERA = process.env.ILAB_CAMERA || process.env.LAB_CAMERA || "/dev/video0";
const LLM = process.env.ILAB_LLM_URL || process.env.LAB_LLM || "http://127.0.0.1:8081";
const LLM_API_KEY = process.env.ILAB_LLM_API_KEY || "";
const RELAY = process.env.ILAB_RELAY_LOCAL_URL || process.env.LAB_RELAY || "http://127.0.0.1:8082";
const DURABLE = process.env.ILAB_DURABLE_URL || process.env.LAB_DURABLE || "http://127.0.0.1:8787";
const PI_HOST = process.env.ILAB_PI_HOST_URL || process.env.LAB_PI_HOST || "http://127.0.0.1:8788";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".ico": "image/x-icon",
};

const llmHeaders = () => (LLM_API_KEY ? { authorization: `Bearer ${LLM_API_KEY}` } : {});

const state = {
  camera: false,
  startedAt: Date.now(),
  lastSnapshot: null,
  progress: {},
  mode: "chat",
  model: "qwen2.5-0.5b-instruct-q4_k_m",
  models: [],
};

let ffmpeg = null;
let latestFrame = null;
const frameWaiters = new Set();
const sockets = new Set();

const CLOUD_MODELS = [{ id: "@cf/deepseek-ai/deepseek-v4.1-flash-1017", status: "cloud", provider: "mesh" }];
const isCloud = (id) => CLOUD_MODELS.some((m) => m.id === id);
const chat = {
  history: [{ role: "system", content: "You are the ilab local assistant. Answer briefly and plainly." }],
  busy: false,
};

function handleAsk(text, from) {
  if (state.mode !== "pi") return askModel(text, from);
  if (!agent.running) return broadcast({ type: "log", text: "pi is not running yet" });
  broadcast({ type: "chat", role: "user", text, from });
  agent.prompt(text);
}

function handleReset() {
  chat.history.splice(1);
  if (state.mode === "pi") agent.reset();
  broadcast({ type: "chat-reset" });
}

const agent = createAgent({ broadcast: (m) => broadcast(m), log: (text) => broadcast({ type: "log", text }) });

async function refreshModels() {
  try {
    const res = await fetch(`${LLM}/models`, { headers: llmHeaders() });
    const body = await res.json();
    state.models = [...CLOUD_MODELS, ...(body.data || []).map((m) => ({ id: m.id, status: m.status?.value, provider: "local" }))];
  } catch {
    state.models = [...CLOUD_MODELS];
  }
  broadcast({ type: "state", state });
}

async function labModels() {
  const { models } = await (await fetch(`${DURABLE}/models`)).json();
  const loaded = await fetch(`${LLM}/models`, { headers: llmHeaders() })
    .then((r) => r.json())
    .then((b) => new Set((b.data || []).filter((m) => m.status?.value === "loaded").map((m) => m.id)))
    .catch(() => new Set());
  return { models: models.map((m) => ({ ...m, loaded: m.group === "remote" || loaded.has(m.id) })) };
}

async function ensureLoaded(id) {
  if (isCloud(id)) return;
  await refreshModels();
  if (state.models.find((m) => m.id === id)?.status === "loaded") return;
  broadcast({
    type: "progress",
    item: (state.progress.load = { id: "load", label: `loading ${id}`, stage: "load", percent: 30, detail: "reading model into memory", at: Date.now() }),
  });
  await fetch(`${LLM}/models/load`, {
    method: "POST",
    headers: { "content-type": "application/json", ...llmHeaders() },
    body: JSON.stringify({ model: id }),
  });
  for (let i = 0; i < 90; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    await refreshModels();
    if (state.models.find((m) => m.id === id)?.status === "loaded") break;
  }
  broadcast({
    type: "progress",
    item: (state.progress.load = { id: "load", label: `${id} loaded`, stage: "done", percent: 100, detail: "ready", at: Date.now() }),
  });
}

async function selectModel(id) {
  if (!state.models.some((m) => m.id === id)) await refreshModels();
  if (!state.models.some((m) => m.id === id)) return broadcast({ type: "log", text: `unknown model ${id}` });
  state.model = id;
  broadcast({ type: "state", state });
  await ensureLoaded(id);
  if (state.mode === "pi") await agent.start(id, isCloud(id) ? "mesh" : "local");
}

async function selectMode(mode) {
  if (mode !== "chat" && mode !== "pi") return;
  state.mode = mode;
  broadcast({ type: "state", state });
  if (mode === "pi") {
    await ensureLoaded(state.model);
    await agent.start(state.model, isCloud(state.model) ? "mesh" : "local");
  } else {
    agent.stop();
  }
}

async function askModel(text, from) {
  if (chat.busy) return broadcast({ type: "log", text: "model is busy, wait a moment" });
  chat.busy = true;
  await ensureLoaded(state.model);
  chat.history.push({ role: "user", content: text });
  if (chat.history.length > 13) chat.history.splice(1, 2);
  broadcast({ type: "chat", role: "user", text, from });
  broadcast({ type: "chat-start" });
  const started = Date.now();
  let reply = "";
  let tokens = 0;
  try {
    const res = await fetch(`${isCloud(state.model) ? RELAY : LLM}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(isCloud(state.model) ? {} : llmHeaders()) },
      body: JSON.stringify({ model: state.model, messages: chat.history, stream: true, max_tokens: 400, temperature: 0.7 }),
    });
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of res.body) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
        const delta = JSON.parse(line.slice(6)).choices?.[0]?.delta?.content;
        if (!delta) continue;
        reply += delta;
        tokens += 1;
        broadcast({ type: "chat-token", text: delta });
      }
    }
  } catch (e) {
    broadcast({ type: "log", text: `model error: ${e.message}` });
  }
  const seconds = (Date.now() - started) / 1000;
  chat.history.push({ role: "assistant", content: reply });
  broadcast({ type: "chat-end", tokens, seconds, perSecond: tokens / Math.max(seconds, 0.01) });
  chat.busy = false;
  return reply;
}

function broadcast(message) {
  const text = JSON.stringify(message);
  for (const socket of sockets) if (socket.readyState === 1) socket.send(text);
}

function publishState() {
  broadcast({ type: "state", state });
}

function startCamera(source = "unknown") {
  console.log(`camera on requested by ${source}`);
  if (ffmpeg) return;
  ffmpeg = spawn(
    "ffmpeg",
    ["-loglevel", "error", "-f", "v4l2", "-input_format", "mjpeg", "-video_size", "640x480", "-framerate", "15", "-i", CAMERA, "-f", "mjpeg", "-q:v", "6", "pipe:1"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let buffer = Buffer.alloc(0);
  ffmpeg.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const start = buffer.indexOf(Buffer.from([0xff, 0xd8]));
      const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (start < 0 || end < 0) break;
      latestFrame = buffer.subarray(start, end + 2);
      buffer = buffer.subarray(end + 2);
      for (const waiter of frameWaiters) waiter(latestFrame);
    }
    if (buffer.length > 4_000_000) buffer = Buffer.alloc(0);
  });
  ffmpeg.stderr.on("data", (d) => broadcast({ type: "log", text: `camera: ${d}`.trim() }));
  ffmpeg.on("exit", (code) => {
    ffmpeg = null;
    latestFrame = null;
    if (state.camera) {
      state.camera = false;
      broadcast({ type: "log", text: `camera stopped (exit ${code})` });
      publishState();
    }
  });
  state.camera = true;
  publishState();
}

function stopCamera(source = "unknown") {
  console.log(`camera off requested by ${source}`);
  state.camera = false;
  if (ffmpeg) ffmpeg.kill("SIGTERM");
  ffmpeg = null;
  latestFrame = null;
  publishState();
}

function nextFrame(timeoutMs = 5000) {
  return new Promise((resolveFrame, reject) => {
    const timer = setTimeout(() => {
      frameWaiters.delete(done);
      reject(new Error("no frame"));
    }, timeoutMs);
    const done = (frame) => {
      clearTimeout(timer);
      frameWaiters.delete(done);
      resolveFrame(frame);
    };
    frameWaiters.add(done);
  });
}

async function takeSnapshot() {
  if (!state.camera) throw new Error("camera is off");
  const frame = await nextFrame();
  await mkdir(SNAP_DIR, { recursive: true });
  const name = `snap-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;
  await writeFile(join(SNAP_DIR, name), frame);
  state.lastSnapshot = name;
  broadcast({ type: "snapshot", name, bytes: frame.length });
  publishState();
  return { name, bytes: frame.length };
}

async function listSnapshots() {
  await mkdir(SNAP_DIR, { recursive: true });
  const names = (await readdir(SNAP_DIR)).filter((n) => n.endsWith(".jpg")).sort().reverse();
  return Promise.all(names.slice(0, 50).map(async (name) => ({ name, bytes: (await stat(join(SNAP_DIR, name))).size })));
}

function sendJson(res, code, body) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function streamMjpeg(req, res) {
  if (!state.camera) return sendJson(res, 409, { error: "camera is off" });
  res.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame", "cache-control": "no-store" });
  const write = (frame) => {
    res.write(`--frame\r\ncontent-type: image/jpeg\r\ncontent-length: ${frame.length}\r\n\r\n`);
    res.write(frame);
    res.write("\r\n");
  };
  frameWaiters.add(write);
  const stopWhenOff = setInterval(() => {
    if (!state.camera) res.end();
  }, 500);
  req.on("close", () => {
    frameWaiters.delete(write);
    clearInterval(stopWhenOff);
  });
}

async function handleApi(req, res, path) {
  if (path === "/api/state") return sendJson(res, 200, state);
  if (path === "/api/models") return sendJson(res, 200, await labModels());
  if (path === "/api/crash" && req.method === "POST") {
    const report = await readJsonBody(req).catch(() => ({}));
    console.error(`[ui-crash] ${JSON.stringify(report).slice(0, 4000)}`);
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/api/chats" && req.method === "GET") return sendJson(res, 200, await (await fetch(`${PI_HOST}/sessions`)).json());
  if (path === "/api/chats" && req.method === "POST") {
    const payload = await readJsonBody(req);
    const created = await (
      await fetch(`${PI_HOST}/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) })
    ).json();
    broadcast({ type: "chats" });
    return sendJson(res, 200, created);
  }
  const chatTarget = new RegExp("^/api/chats/([0-9a-f-]{8,40})$").exec(path);
  if (chatTarget && req.method === "DELETE") {
    const reply = await fetch(`${PI_HOST}/sessions/${chatTarget[1]}`, { method: "DELETE" });
    if (reply.ok) broadcast({ type: "chats" });
    return sendJson(res, reply.status, await reply.json());
  }
  if (path === "/api/camera" && req.method === "POST") {
    const { on } = await readJsonBody(req);
    on ? startCamera(`api ${req.socket.remoteAddress}`) : stopCamera(`api ${req.socket.remoteAddress}`);
    return sendJson(res, 200, state);
  }
  if (path === "/api/snapshot" && req.method === "POST") {
    try {
      return sendJson(res, 200, await takeSnapshot());
    } catch (e) {
      return sendJson(res, 409, { error: e.message });
    }
  }
  if (path === "/api/snapshots") return sendJson(res, 200, await listSnapshots());
  if (path === "/api/progress" && req.method === "POST") {
    const item = await readJsonBody(req);
    if (!item.id) return sendJson(res, 400, { error: "id required" });
    state.progress[item.id] = { ...item, at: Date.now() };
    broadcast({ type: "progress", item: state.progress[item.id] });
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/api/ask" && req.method === "POST") {
    const { text } = await readJsonBody(req);
    if (!text) return sendJson(res, 400, { error: "text required" });
    if (state.mode === "pi") {
      handleAsk(String(text).slice(0, 4000), "api");
      return sendJson(res, 200, { queued: true, mode: "pi" });
    }
    return sendJson(res, 200, { reply: await askModel(String(text).slice(0, 4000), "api") });
  }
  if (path === "/api/mode" && req.method === "POST") {
    await selectMode((await readJsonBody(req)).mode);
    return sendJson(res, 200, { mode: state.mode });
  }
  if (path === "/api/model" && req.method === "POST") {
    await selectModel((await readJsonBody(req)).model);
    return sendJson(res, 200, { model: state.model });
  }
  if (path === "/api/abort" && req.method === "POST") {
    agent.abort();
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/api/reset" && req.method === "POST") {
    handleReset();
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/api/say" && req.method === "POST") {
    const message = await readJsonBody(req);
    broadcast({ type: "say", ...message });
    return sendJson(res, 200, { ok: true });
  }
  if (path === "/camera.mjpg") return streamMjpeg(req, res);
  if (path.startsWith("/snapshots/")) {
    const target = safeResolveWithin(SNAP_DIR, path.slice("/snapshots/".length));
    if (!target || !target.endsWith(".jpg")) return sendJson(res, 400, { error: "invalid snapshot path" });
    try {
      const data = await readFile(target);
      res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
      return res.end(data);
    } catch {
      return sendJson(res, 404, { error: "not found" });
    }
  }
  return null;
}

const server = createServer(async (req, res) => {
  let path;
  try {
    path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  } catch {
    return sendJson(res, 400, { error: "malformed path" });
  }
  try {
    if (path.startsWith("/api/") || path === "/camera.mjpg" || path.startsWith("/snapshots/")) {
      const handled = await handleApi(req, res, path);
      if (handled !== null) return;
      return sendJson(res, 404, { error: "no such api" });
    }
    const route = path === "/" || path === "/app" || path === "/app/" ? "index.html" : path.startsWith("/app/") ? path.slice("/app/".length) : path;
    const file = safeResolveWithin(UI_DIR, route);
    if (!file) return sendJson(res, 400, { error: "invalid path" });
    const data = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(data);
  } catch (err) {
    if (err?.statusCode) return sendJson(res, err.statusCode, { error: err.message });
    return sendJson(res, 404, { error: "not found" });
  }
});

const wss = new WebSocketServer({ noServer: true });
const turnProxy = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/live") return wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  const name = url.searchParams.get("name") ?? "";
  if (url.pathname === "/turn" && /^[\w-]{1,64}$/.test(name)) return turnProxy.handleUpgrade(req, socket, head, (ws) => bridgeTurn(ws, name));
  if (url.pathname === "/screen") return turnProxy.handleUpgrade(req, socket, head, (ws) => bridgeSocket(ws, "/screen"));
  socket.destroy();
});

function bridgeTurn(client, name) {
  bridgeSocket(client, `/chat?id=${name}`, PI_HOST);
}

function bridgeSocket(client, path, base = DURABLE) {
  const upstream = new WebSocket(`${base.replace(/^http/, "ws")}${path}`);
  const queued = [];
  upstream.on("open", () => {
    for (const data of queued.splice(0)) upstream.send(data);
  });
  upstream.on("message", (data) => client.readyState === 1 && client.send(String(data)));
  upstream.on("close", () => client.close());
  upstream.on("error", () => client.close());
  client.on("message", (data) => (upstream.readyState === 1 ? upstream.send(String(data)) : queued.push(String(data))));
  client.on("close", () => upstream.close());
}

wss.on("connection", (socket, req) => {
  const remote = req.socket.remoteAddress;
  sockets.add(socket);
  socket.send(JSON.stringify({ type: "state", state }));
  socket.on("close", () => sockets.delete(socket));
  socket.on("message", async (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === "camera") msg.on ? startCamera(`screen button ${remote}`) : stopCamera(`screen button ${remote}`);
      if (msg.type === "snapshot") await takeSnapshot().catch((e) => socket.send(JSON.stringify({ type: "log", text: e.message })));
      if (msg.type === "say") broadcast({ type: "say", ...msg });
      if (msg.type === "ask" && msg.text) handleAsk(String(msg.text).slice(0, 4000), "screen");
      if (msg.type === "reset") handleReset();
      if (msg.type === "abort") agent.abort();
      if (msg.type === "mode") await selectMode(msg.mode);
      if (msg.type === "model") await selectModel(msg.model);
    } catch (e) {
      socket.send(JSON.stringify({ type: "log", text: `bad message: ${e.message}` }));
    }
  });
});

let reloadTimer = null;
if (existsSync(UI_DIR)) {
  watch(UI_DIR, () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => broadcast({ type: "reload" }), 150);
  });
}

process.on("SIGTERM", () => {
  stopCamera("shutdown");
  process.exit(0);
});
refreshModels();
server.listen(PORT, HOST, () => console.log(`ilab server on ${HOST}:${PORT}, ui=${UI_DIR}`));
