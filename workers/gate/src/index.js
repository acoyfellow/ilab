const HEADER = "x-lab-gate";
const CLOCK_SKEW_SEC = 60;

const encoder = new TextEncoder();
let jwksCache = null;

const b64url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)), (c) => c.charCodeAt(0));

async function fetchJwks(team) {
  if (jwksCache && jwksCache.team === team && jwksCache.at > Date.now() - 3600_000) return jwksCache.keys;
  const response = await fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`);
  if (!response.ok) return [];
  const body = await response.json();
  jwksCache = { team, at: Date.now(), keys: body.keys || [] };
  return jwksCache.keys;
}

export async function verifyAccessJwt(token, env, getKeys = fetchJwks) {
  if (!token || !env.ACCESS_TEAM || !env.ACCESS_AUD || !env.OWNER_EMAIL) return false;
  const parts = String(token).split(".");
  if (parts.length !== 3) return false;
  const [head, payload, signature] = parts;
  let header;
  let claims;
  let sigBytes;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(head)));
    claims = JSON.parse(new TextDecoder().decode(b64url(payload)));
    sigBytes = b64url(signature);
  } catch {
    return false;
  }
  if (header?.alg !== "RS256" || typeof header?.kid !== "string") return false;
  const expectedIssuer = `https://${env.ACCESS_TEAM}.cloudflareaccess.com`;
  if (claims?.iss !== expectedIssuer) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims?.exp !== "number" || claims.exp <= nowSec) return false;
  if (typeof claims?.nbf === "number" && claims.nbf > nowSec + CLOCK_SKEW_SEC) return false;
  const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  if (!audiences.includes(env.ACCESS_AUD)) return false;
  if (claims?.email !== env.OWNER_EMAIL) return false;
  const jwks = await getKeys(env.ACCESS_TEAM);
  const jwk = jwks.find((key) => key.kid === header.kid);
  if (!jwk) return false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBytes, encoder.encode(`${head}.${payload}`));
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    if (!env.GATE_SECRET || !env.ORIGIN_GATE) return new Response("gate misconfigured", { status: 500 });
    const token = request.headers.get("cf-access-jwt-assertion");
    if (!(await verifyAccessJwt(token, env))) return new Response("forbidden", { status: 403 });
    const url = new URL(request.url);
    const target = new URL(url.pathname + url.search, env.ORIGIN_GATE);
    const headers = new Headers(request.headers);
    headers.set(HEADER, env.GATE_SECRET);
    headers.delete("cf-access-jwt-assertion");
    headers.delete("cookie");
    const init = {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual",
    };
    return env.MESH.fetch(target.toString(), init);
  },
};
