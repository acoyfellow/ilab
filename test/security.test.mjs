import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { resolve } from "node:path";
import { readBoundedBuffer, readJsonBody, safeResolveWithin } from "../host/http-safety.mjs";
import { verifyAccessJwt } from "../workers/gate/src/index.js";

const b64url = (input) =>
  Buffer.from(input)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

async function makeSignedJwt(headerObj, payloadObj, keyPair) {
  const head = b64url(JSON.stringify(headerObj));
  const payload = b64url(JSON.stringify(payloadObj));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(`${head}.${payload}`));
  return `${head}.${payload}.${b64url(new Uint8Array(sig))}`;
}

test("safeResolveWithin blocks path traversal and allows contained paths", () => {
  const base = resolve("/tmp/ilab-test-root");
  assert.equal(safeResolveWithin(base, "index.html"), resolve(base, "index.html"));
  assert.equal(safeResolveWithin(base, "/assets/app.js"), resolve(base, "assets/app.js"));
  assert.equal(safeResolveWithin(base, "../../etc/passwd"), null);
  assert.equal(safeResolveWithin(base, "/../../../etc/passwd"), null);
  assert.equal(safeResolveWithin(base, "nested/../../outside.txt"), null);
});

test("readBoundedBuffer and readJsonBody enforce payload cap and valid JSON", async () => {
  const ok = await readJsonBody(Readable.from(['{"ok":true}']), 64);
  assert.deepEqual(ok, { ok: true });

  await assert.rejects(
    () => readBoundedBuffer(Readable.from([Buffer.alloc(128, 65)]), 64),
    (err) => err.statusCode === 413,
  );

  await assert.rejects(
    () => readJsonBody(Readable.from(["{not-json"]), 64),
    (err) => err.statusCode === 400,
  );
});

test("verifyAccessJwt accepts valid RS256 Access JWT and rejects tampered/forged tokens", async () => {
  const keyPair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), kid: "k1" };
  const getKeys = async () => [publicJwk];
  const env = { ACCESS_TEAM: "team-demo", ACCESS_AUD: "aud-123", OWNER_EMAIL: "owner@example.com" };
  const now = Math.floor(Date.now() / 1000);

  const validToken = await makeSignedJwt(
    { alg: "RS256", kid: "k1" },
    { iss: "https://team-demo.cloudflareaccess.com", aud: ["aud-123"], exp: now + 300, nbf: now - 10, email: "owner@example.com" },
    keyPair,
  );
  assert.equal(await verifyAccessJwt(validToken, env, getKeys), true);

  const wrongEmail = await makeSignedJwt(
    { alg: "RS256", kid: "k1" },
    { iss: "https://team-demo.cloudflareaccess.com", aud: ["aud-123"], exp: now + 300, email: "attacker@example.com" },
    keyPair,
  );
  assert.equal(await verifyAccessJwt(wrongEmail, env, getKeys), false);

  const wrongIssuer = await makeSignedJwt(
    { alg: "RS256", kid: "k1" },
    { iss: "https://evil.cloudflareaccess.com", aud: ["aud-123"], exp: now + 300, email: "owner@example.com" },
    keyPair,
  );
  assert.equal(await verifyAccessJwt(wrongIssuer, env, getKeys), false);

  const expired = await makeSignedJwt(
    { alg: "RS256", kid: "k1" },
    { iss: "https://team-demo.cloudflareaccess.com", aud: ["aud-123"], exp: now - 10, email: "owner@example.com" },
    keyPair,
  );
  assert.equal(await verifyAccessJwt(expired, env, getKeys), false);

  const algNone = `${b64url(JSON.stringify({ alg: "none", kid: "k1" }))}.${b64url(
    JSON.stringify({ iss: "https://team-demo.cloudflareaccess.com", aud: ["aud-123"], exp: now + 300, email: "owner@example.com" }),
  )}.`;
  assert.equal(await verifyAccessJwt(algNone, env, getKeys), false);

  assert.equal(await verifyAccessJwt("malformed.jwt", env, getKeys), false);
  assert.equal(await verifyAccessJwt(validToken, { ...env, OWNER_EMAIL: "" }, getKeys), false);
});
