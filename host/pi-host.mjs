import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { readJsonBody } from "./http-safety.mjs";

const HOME = process.env.HOME || homedir();
const DATA_DIR = process.env.ILAB_DATA_DIR || join(HOME, ".ilab");
const PI = process.env.ILAB_PI || process.env.LAB_PI || "pi";
const SESSIONS = process.env.ILAB_SESSIONS || process.env.LAB_SESSIONS || join(DATA_DIR, "sessions");
const WORKDIR = process.env.ILAB_WORKDIR || process.env.LAB_WORKDIR || join(DATA_DIR, "work");
const PORT = Number(process.env.ILAB_PI_HOST_PORT || process.env.PI_HOST_PORT || 8788);
const DEFAULT_MODEL = process.env.ILAB_DEFAULT_MODEL || "mesh/@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const IDLE_MS = 10 * 60 * 1000;
const RESUME_PROMPT = "The previous turn was interrupted by a restart. Continue exactly where you left off.";
const ID = /^[0-9a-f-]{8,40}$/;

const hosts = new Map();

const sessionFileFor = async (id) => {
  const files = await readdir(SESSIONS).catch(() => []);
  const file = files.find((name) => name.endsWith(".jsonl") && !name.endsWith(".events.jsonl") && name.includes(id));
  return file ? join(SESSIONS, file) : null;
};

const readEntries = async (file) =>
  (await readFile(file, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");

const summarize = async (file) => {
  const entries = await readEntries(file);
  const head = entries.find((entry) => entry.type === "session");
  const named = [...entries].reverse().find((entry) => entry.type === "session_info" && entry.name);
  const firstUser = entries.find((entry) => entry.type === "message" && entry.message?.role === "user");
  const lastModel = [...entries].reverse().find((entry) => entry.type === "model_change");
  const info = await stat(file);
  const title = named?.name ?? textOf(firstUser?.message?.content).replace(/\s+/g, " ").trim().slice(0, 80);
  const host = hosts.get(head?.id);

  return {
    name: head?.id ?? file,
    title: title || "New chat",
    modelId: lastModel?.modelId ?? DEFAULT_MODEL.split("/").slice(1).join("/"),
    status: host?.busy ? "working" : host?.failed ? "failed" : "idle",
    updatedAt: info.mtimeMs,
  };
};

const listSessions = async () => {
  const files = (await readdir(SESSIONS).catch(() => [])).filter((name) => name.endsWith(".jsonl") && !name.endsWith(".events.jsonl"));
  const saved = await Promise.all(files.map((name) => summarize(join(SESSIONS, name))));
  const known = new Set(saved.map((chat) => chat.name));
  for (const [id, host] of hosts)
    if (host.file && !known.has(id)) {
      host.stop();
      hosts.delete(id);
    }
  const unsaved = [...hosts.values()].filter((host) => !host.file).map((host) => host.id);
  const pending = [...fresh.keys(), ...unsaved]
    .filter((id, index, all) => all.indexOf(id) === index && !known.has(id))
    .map((id) => ({
      name: id,
      title: "New chat",
      modelId: (fresh.get(id) ?? hosts.get(id)?.model ?? DEFAULT_MODEL).split("/").slice(1).join("/"),
      status: hosts.get(id)?.busy ? "working" : "idle",
      updatedAt: Date.now(),
    }));
  const chats = [...pending, ...saved];
  return chats.sort((a, b) => b.updatedAt - a.updatedAt);
};

const needsResume = (entries) => {
  const messages = entries.filter((entry) => entry.type === "message").map((entry) => entry.message);
  const last = messages.at(-1);
  if (!last) return false;
  const lastUser = messages.findLast((message) => message.role === "user");
  if (textOf(lastUser?.content) === RESUME_PROMPT && last.role === "assistant") return false;
  if (last.role === "user" || last.role === "toolResult") return true;
  return last.role === "assistant" && last.stopReason === "toolUse";
};

const compactionMessage = (entry) => ({
  role: "compaction",
  content: entry.summary ?? "",
  tokensBefore: entry.tokensBefore ?? 0,
});

const historyFrame = (entries) => ({
  type: "history",
  entries: entries
    .filter((entry) => (entry.type === "message" && entry.message?.role !== "system") || entry.type === "compaction")
    .map((entry, index) =>
      entry.type === "compaction"
        ? { id: index + 1, kind: "compaction", model: compactionMessage(entry) }
        : { id: index + 1, kind: "message", model: entry.message },
    ),
});

const SETTINGS = join(HOME, ".pi", "agent", "settings.json");
const DEFAULT_RESERVE_TOKENS = 16384;

const reserveTokensFor = async (modelKey) => {
  const settings = JSON.parse(await readFile(SETTINGS, "utf8").catch(() => "{}"));
  const compaction = settings.compaction ?? {};
  if (compaction.enabled === false) return null;
  return compaction.modelOverrides?.[modelKey]?.reserveTokens ?? compaction.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
};

const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;
const CONTEXT_EVENTS = new Set(["message_end", "agent_settled", "compaction_end", "host_exit"]);

class Host {
  constructor(id, file, model) {
    this.id = id;
    this.file = file;
    this.model = model;
    this.events = join(SESSIONS, `${id}.events.jsonl`);
    this.viewers = new Set();
    this.seq = 0;
    this.busy = false;
    this.failed = false;
    this.child = null;
    this.buffer = "";
    this.pending = new Map();
    this.nextId = 1;
    this.lastUsed = Date.now();
    this.restarts = 0;
  }

  async boot() {
    const log = await readEntries(this.events);
    this.seq = log.at(-1)?.seq ?? 0;
    const interrupted =
      log.some((record) => record.event?.type === "agent_start") &&
      !log.some((record, index) => index > log.findLastIndex((r) => r.event?.type === "agent_start") && record.event?.type === "agent_settled");
    this.spawn();
    if (interrupted || (this.file && needsResume(await readEntries(this.file)))) {
      await this.record({ type: "host_resume", reason: interrupted ? "interrupted turn" : "unanswered message" });
      this.command({ type: "prompt", message: RESUME_PROMPT });
    }
  }

  spawn() {
    const target = this.file ? ["--session", this.file] : ["--session-id", this.id, ...(this.model ? ["--model", this.model] : [])];
    const child = spawn(PI, ["--mode", "rpc", "--session-dir", SESSIONS, ...target], {
      cwd: WORKDIR,
      env: { ...process.env, PATH: `${HOME}/.local/node/bin:${process.env.PATH}`, PI_SKIP_VERSION_CHECK: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdout.on("data", (chunk) => this.onStdout(chunk));
    child.stderr.on("data", (chunk) => console.error(`[pi ${this.id.slice(0, 8)}] ${String(chunk).trim().slice(0, 300)}`));
    child.on("exit", (code, signal) => this.onExit(child, code, signal));
  }

  async onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    for (const { reject } of this.pending.values()) reject(new Error("pi exited"));
    this.pending.clear();
    const wasBusy = this.busy;
    this.busy = false;
    await this.record({ type: "host_exit", code, signal, wasBusy });
    if (this.stopping) return;
    this.restarts += 1;
    if (this.restarts > 5) {
      this.failed = true;
      await this.record({ type: "host_failed", reason: "pi kept exiting" });
      return;
    }
    setTimeout(() => this.boot(), Math.min(8000, 500 * 2 ** this.restarts));
  }

  onStdout(chunk) {
    this.buffer += chunk.toString("utf8");
    let newline;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      if (record.type === "response" && record.id && this.pending.has(record.id)) {
        const { resolve } = this.pending.get(record.id);
        this.pending.delete(record.id);
        resolve(record);
        continue;
      }
      if (record.type === "response") continue;
      if (record.type === "agent_start") this.busy = true;
      if (record.type === "agent_settled" || record.type === "message_end") sessionFileFor(this.id).then((file) => (this.file ??= file));
      if (record.type === "agent_settled") {
        this.busy = false;
        this.restarts = 0;
      }
      this.record(record);
    }
  }

  async record(event) {
    this.seq += 1;
    const entry = { seq: this.seq, at: Date.now(), event };
    if (event.type === "agent_start") await writeFile(this.events, "");
    await appendFile(this.events, `${JSON.stringify(entry)}\n`);
    this.broadcast({ type: "agent", seq: entry.seq, events: [event] });
    if (event.type === "message_end" || event.type === "agent_settled" || event.type === "host_exit") await this.sendHistory();
    if (event.type === "agent_start" || event.type === "agent_settled" || event.type === "host_failed") this.broadcast({ type: "meta", meta: await this.meta() });
    if (CONTEXT_EVENTS.has(event.type)) this.sendContext();
  }

  async contextFrame() {
    if (!this.child) return null;
    const stats = await this.command({ type: "get_session_stats" }).catch(() => null);
    const usage = stats?.data?.contextUsage;
    if (!usage?.contextWindow) return null;
    const state = await this.command({ type: "get_state" }).catch(() => null);
    const current = state?.data?.model;
    const reserve = current ? await reserveTokensFor(`${current.provider}/${current.id}`) : null;
    const compactAt = reserve === null ? null : Math.max(0, usage.contextWindow - reserve);
    return { type: "context", tokens: usage.tokens ?? null, contextWindow: usage.contextWindow, percent: usage.percent ?? null, compactAt };
  }

  async sendContext(viewer) {
    const frame = await this.contextFrame();
    if (!frame) return;
    if (viewer) viewer.readyState === 1 && viewer.send(JSON.stringify(frame));
    else this.broadcast(frame);
  }

  broadcast(body) {
    const frame = JSON.stringify(body);
    for (const viewer of this.viewers) if (viewer.readyState === 1) viewer.send(frame);
  }

  async sendHistory(viewer) {
    this.file ??= await sessionFileFor(this.id);
    const frame = historyFrame(this.file ? await readEntries(this.file) : []);
    if (viewer) viewer.send(JSON.stringify({ ...frame, meta: await this.meta() }));
    else this.broadcast(frame);
  }

  async meta() {
    this.file ??= await sessionFileFor(this.id);
    const base = this.file
      ? await summarize(this.file)
      : { name: this.id, title: "New chat", modelId: (this.model ?? DEFAULT_MODEL).split("/").slice(1).join("/"), updatedAt: Date.now() };
    return { ...base, status: this.busy ? "working" : this.failed ? "failed" : "idle" };
  }

  command(body, timeoutMs = 30000) {
    if (!this.child) return Promise.reject(new Error("pi is not running"));
    const id = `h${this.nextId++}`;
    this.lastUsed = Date.now();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ ...body, id })}\n`);
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${body.type} timed out`));
      }, timeoutMs);
    });
  }

  async attach(viewer, since) {
    this.viewers.add(viewer);
    this.lastUsed = Date.now();
    const log = await readEntries(this.events);
    const missed = log.filter((entry) => entry.seq > since);
    await this.sendHistory(viewer);
    if (missed.length > 0) viewer.send(JSON.stringify({ type: "agent", seq: missed.at(-1).seq, events: missed.map((entry) => entry.event) }));
    await this.sendContext(viewer);
  }

  async stop() {
    this.stopping = true;
    this.child?.kill("SIGTERM");
  }
}

const hostFor = async (id) => {
  if (hosts.has(id)) return hosts.get(id);
  const file = await sessionFileFor(id);
  if (!file && !fresh.has(id)) return null;
  const host = new Host(id, file, fresh.get(id));
  fresh.delete(id);
  hosts.set(id, host);
  await host.boot();
  return host;
};

const newId = () => {
  const hex = [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const fresh = new Map();

const createSession = async (model) => {
  const id = newId();
  fresh.set(id, model || DEFAULT_MODEL);
  return id;
};

const sendJson = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const TRASH = join(SESSIONS, ".trash");

const deleteSession = async (id) => {
  const host = hosts.get(id);
  if (host?.busy) return { status: 409, body: { error: "chat is working; stop it first" } };
  if (host) {
    await host.stop();
    hosts.delete(id);
  }
  const names = (await readdir(SESSIONS).catch(() => [])).filter((name) => name.includes(id) && name.endsWith(".jsonl"));
  if (names.length === 0) return { status: 404, body: { error: "no such chat" } };
  await mkdir(TRASH, { recursive: true });
  for (const name of names) await rename(join(SESSIONS, name), join(TRASH, name));
  return { status: 200, body: { deleted: id, moved: names.length } };
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health")
      return sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        hosts: [...hosts.values()].map((host) => ({ id: host.id, pid: host.child?.pid ?? null, busy: host.busy })),
      });
    if (url.pathname === "/sessions" && req.method === "GET") return sendJson(res, 200, { chats: await listSessions() });
    if (url.pathname === "/sessions" && req.method === "POST") return sendJson(res, 200, { name: await createSession((await readJsonBody(req)).model) });
    const target = new RegExp("^/sessions/([0-9a-f-]{8,40})$").exec(url.pathname);
    if (target && req.method === "DELETE") {
      const { status, body } = await deleteSession(target[1]);
      return sendJson(res, status, body);
    }
    return sendJson(res, 404, { error: "GET/POST /sessions, DELETE /sessions/:id, WS /chat?id=&since=" });
  } catch (error) {
    return sendJson(res, error?.statusCode || 500, { error: String(error.message ?? error) });
  }
});

const piProviderOf = (modelId) => {
  if (modelId.startsWith("gw/")) return "gateway-workers";
  if (modelId.startsWith("gemini-")) return "gateway-google";
  if (modelId.startsWith("@")) return "mesh";
  if (modelId.startsWith("claude-")) return "gateway";
  if (modelId.startsWith("gpt-")) return "gateway-openai";
  return "local";
};

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", async (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  const id = url.searchParams.get("id") ?? "";
  if (url.pathname !== "/chat" || !ID.test(id)) return socket.destroy();
  const host = await hostFor(id);
  if (!host) return socket.destroy();
  wss.handleUpgrade(req, socket, head, async (viewer) => {
    viewer.on("message", async (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      const reply = (body) => viewer.readyState === 1 && viewer.send(JSON.stringify({ type: "reply", for: message.type, ...body }));
      try {
        if (message.type === "input" && typeof message.content === "string" && message.content.trim())
          reply({
            response: await host.command({
              type: "prompt",
              message: message.content.slice(0, 20000),
              streamingBehavior: host.busy ? "followUp" : undefined,
            }),
          });
        if (message.type === "abort") reply({ response: await host.command({ type: "abort" }) });
        if (message.type === "model" && typeof message.modelId === "string") {
          const [provider, ...rest] = message.modelId.startsWith("gw/")
            ? ["gateway-workers", message.modelId.slice(3)]
            : message.modelId.includes("/") && !message.modelId.startsWith("@")
              ? message.modelId.split("/")
              : [piProviderOf(message.modelId), message.modelId];
          reply({ response: await host.command({ type: "set_model", provider, modelId: rest.join("/") }) });
        }
        if (message.type === "compact") {
          const customInstructions = typeof message.instructions === "string" && message.instructions.trim() ? message.instructions.trim().slice(0, 2000) : undefined;
          const response = await host.command({ type: "compact", ...(customInstructions ? { customInstructions } : {}) }, COMPACT_TIMEOUT_MS);
          reply({ response });
          await host.sendHistory();
          await host.sendContext();
        }
        if (message.type === "rename" && typeof message.title === "string") reply({ response: await host.command({ type: "set_session_name", name: message.title.slice(0, 120) }) });
      } catch (error) {
        reply({ error: String(error.message ?? error) });
      }
    });
    viewer.on("close", () => host.viewers.delete(viewer));
    const parsedSince = Number(url.searchParams.get("since") ?? 0);
    await host.attach(viewer, Number.isFinite(parsedSince) && parsedSince >= 0 ? parsedSince : 0);
  });
});

setInterval(() => {
  for (const [id, host] of hosts)
    if (!host.busy && host.viewers.size === 0 && Date.now() - host.lastUsed > IDLE_MS) {
      host.stop();
      hosts.delete(id);
    }
}, 60000);

const resumeInterrupted = async () => {
  const files = (await readdir(SESSIONS).catch(() => [])).filter((name) => name.endsWith(".events.jsonl"));
  for (const name of files) {
    const log = await readEntries(join(SESSIONS, name));
    const lastStart = log.findLastIndex((entry) => entry.event?.type === "agent_start");
    const settled = lastStart >= 0 && log.slice(lastStart).some((entry) => entry.event?.type === "agent_settled");
    if (lastStart >= 0 && !settled) {
      const id = name.replace(/\.events\.jsonl$/, "");
      if (id) await hostFor(id);
    }
  }
};

await mkdir(SESSIONS, { recursive: true });
await mkdir(WORKDIR, { recursive: true });
server.listen(PORT, "127.0.0.1", () => console.log(`pi-host on 127.0.0.1:${PORT}, sessions in ${SESSIONS}`));
await resumeInterrupted();

for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    for (const host of hosts.values()) host.stop();
    process.exit(0);
  });
