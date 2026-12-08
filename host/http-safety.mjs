import { resolve, sep } from "node:path";

export const DEFAULT_MAX_BODY_BYTES = 2_000_000;

export function safeResolveWithin(baseDir, untrustedPath) {
  const root = resolve(baseDir);
  const stripped = String(untrustedPath || "").replace(/^[/\\]+/, "");
  const candidate = resolve(root, stripped);
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  return candidate;
}

export async function readBoundedBuffer(stream, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error("payload too large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, maxBytes = DEFAULT_MAX_BODY_BYTES) {
  const buf = await readBoundedBuffer(req, maxBytes);
  const text = buf.toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error("invalid json");
    err.statusCode = 400;
    throw err;
  }
}
