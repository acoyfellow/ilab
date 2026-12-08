import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([".git", ".guardrail", "node_modules", "dist", ".wrangler", "sessions", "durable-state", "snapshots"]);
const SKIP_FILES = new Set(["package-lock.json", "oss-audit.mjs"]);
const BINARY_EXT = /\.(png|jpg|jpeg|webp|ico|woff2?|ttf|pdf|tgz|svg)$/i;

const RULES = [
  {
    name: "private-key-or-token",
    re: /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]+PRIVATE KEY-----)/g,
  },
  {
    name: "hex32-account-or-token-id",
    re: /\b[0-9a-f]{32}\b/g,
  },
  {
    name: "hardcoded-user-home-path",
    re: /(\/Users\/[a-zA-Z0-9._-]+|\/home\/[a-zA-Z0-9._-]+)/g,
  },
  {
    name: "private-lan-or-cgnat-ip",
    re: /\b(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g,
  },
  {
    name: "non-example-email",
    re: /\b[A-Za-z0-9._%+-]+@(?!example\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
];

function walk(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name) || ent.name === ".DS_Store") continue;
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(ROOT);
const violations = [];

for (const file of files) {
  const name = file.split("/").pop();
  if (SKIP_FILES.has(name) || BINARY_EXT.test(file)) continue;
  const rel = file.slice(ROOT.length + 1);
  const lines = readFileSync(file, "utf8").split("\n");
  for (const rule of RULES) {
    lines.forEach((line, idx) => {
      const matches = line.match(rule.re);
      if (matches) {
        violations.push(`${rel}:${idx + 1} [${rule.name}] ${matches.join(", ")}`);
      }
    });
  }
}

if (violations.length > 0) {
  console.error(`OSS audit FAILED with ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`OSS audit PASSED: 0 violations across ${files.length} files.`);
