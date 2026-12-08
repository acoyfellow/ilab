import { DurableObject } from "cloudflare:workers";

const VERIFY_TIMEOUT_MS = 4000;
const MAX_BODY_BYTES = 2_000_000;

function allowedModels(env) {
  return String(env.ALLOWED_MODELS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function openAiError(status, message) {
  return json(status, { error: { message, type: "ilab_relay" } });
}

async function verifyWithOrigin(env, ticket) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    const response = await env.MESH.fetch(`${env.ORIGIN_VERIFY_URL}?ticket=${encodeURIComponent(ticket)}`, { signal: controller.signal });
    if (response.status !== 200) return false;
    const body = await response.json();
    return body.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export class Budget extends DurableObject {
  async take(cap) {
    const day = new Date().toISOString().slice(0, 10);
    const stored = (await this.ctx.storage.get("usage")) || { day, count: 0 };
    const usage = stored.day === day ? stored : { day, count: 0 };
    if (usage.count >= cap) return { ok: false, usage };
    usage.count += 1;
    await this.ctx.storage.put("usage", usage);
    return { ok: true, usage };
  }

  async read() {
    return (await this.ctx.storage.get("usage")) || null;
  }
}

function budget(env) {
  return env.BUDGET.get(env.BUDGET.idFromName("ilab"));
}

async function readBoundedJson(request) {
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_BODY_BYTES) return { error: openAiError(413, "request too large") };
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return { error: openAiError(413, "request too large") };
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { error: openAiError(400, "invalid json body") };
  }
}

async function handleChat(request, env) {
  const ticket = request.headers.get("x-lab-ticket");
  if (!ticket) return openAiError(401, "missing ticket");
  if (!(await verifyWithOrigin(env, ticket))) return openAiError(403, "ticket not confirmed by origin over mesh");

  const parsed = await readBoundedJson(request);
  if (parsed.error) return parsed.error;
  const { body } = parsed;
  if (!allowedModels(env).includes(body.model)) return openAiError(400, `${body.model} is not allowed`);

  const spend = await budget(env).take(Number(env.DAILY_REQUEST_CAP || 500));
  if (!spend.ok) return openAiError(429, `daily cap of ${env.DAILY_REQUEST_CAP} requests reached`);

  console.log(
    JSON.stringify({
      event: "chat",
      model: body.model,
      stream: Boolean(body.stream),
      messages: body.messages?.length,
      tools: body.tools?.length || 0,
      count: spend.usage.count,
    }),
  );

  const headers = { "x-lab-count": String(spend.usage.count) };
  try {
    const result = await env.AI.run(body.model, body);
    if (result instanceof ReadableStream) return new Response(result, { headers: { ...headers, "content-type": "text/event-stream" } });
    return new Response(JSON.stringify(result), { headers: { ...headers, "content-type": "application/json" } });
  } catch (e) {
    console.log(JSON.stringify({ event: "ai_error", message: e.message }));
    return openAiError(502, `workers ai: ${e.message}`);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/v1/chat/completions" && request.method === "POST") return handleChat(request, env);
    if (url.pathname === "/v1/models")
      return json(200, { object: "list", data: allowedModels(env).map((id) => ({ id, object: "model", owned_by: "workers-ai" })) });
    if (url.pathname === "/health") {
      const usage = await budget(env).read();
      return json(200, { ok: true, models: allowedModels(env), usage, cap: Number(env.DAILY_REQUEST_CAP || 500) });
    }
    return openAiError(404, "not found");
  },
};
