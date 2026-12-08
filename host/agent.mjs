import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const HOME = process.env.HOME || homedir();
const DATA_DIR = process.env.ILAB_DATA_DIR || join(HOME, ".ilab");
const PI = process.env.ILAB_PI || process.env.LAB_PI || "pi";
const WORKDIR = process.env.ILAB_WORKDIR || process.env.LAB_WORKDIR || join(DATA_DIR, "work");
const SESSIONS = process.env.ILAB_SESSIONS || process.env.LAB_SESSIONS || join(DATA_DIR, "sessions");

export function createAgent({ broadcast, log }) {
  let child = null;
  let model = null;
  let buffer = "";
  let busy = false;

  function handleRecord(record) {
    if (record.type === "agent_start") {
      busy = true;
      broadcast({ type: "agent-busy", busy });
    }
    if (record.type === "agent_settled") {
      busy = false;
      broadcast({ type: "agent-busy", busy });
    }
    if (record.type === "message_start" && record.message?.role === "assistant") broadcast({ type: "agent-text-start" });
    if (record.type === "message_update") {
      const event = record.assistantMessageEvent;
      if (event?.type === "text_delta") broadcast({ type: "agent-text", text: event.delta });
      if (event?.type === "toolcall_start") broadcast({ type: "agent-tool-plan", name: event.toolName });
    }
    if (record.type === "message_end" && record.message?.role === "assistant") {
      const usage = record.message.usage || {};
      broadcast({ type: "agent-text-end", output: usage.output || 0, error: record.message.errorMessage });
    }
    if (record.type === "tool_execution_start") broadcast({ type: "agent-tool", id: record.toolCallId, name: record.toolName, args: record.args });
    if (record.type === "tool_execution_end") {
      const text = (record.result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
      broadcast({
        type: "agent-tool-end",
        id: record.toolCallId,
        name: record.toolName,
        isError: record.isError,
        ms: record.durationMs,
        output: text.slice(0, 1500),
      });
    }
    if (record.type === "response" && record.success === false) log(`pi: ${record.error || record.command + " failed"}`);
  }

  function onStdout(chunk) {
    buffer += chunk.toString("utf8");
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      try {
        handleRecord(JSON.parse(line));
      } catch {
        log(`pi: ${line.slice(0, 200)}`);
      }
    }
  }

  async function start(nextModel, provider = "local") {
    stop();
    model = nextModel;
    await mkdir(WORKDIR, { recursive: true });
    await mkdir(SESSIONS, { recursive: true });
    child = spawn(PI, ["--mode", "rpc", "--session-dir", SESSIONS, "--model", `${provider}/${model}`], {
      cwd: WORKDIR,
      env: { ...process.env, PATH: `${HOME}/.local/node/bin:${process.env.PATH}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const mine = child;
    child.stdout.on("data", onStdout);
    child.stderr.on("data", (d) => log(`pi: ${d.toString().trim().slice(0, 200)}`));
    child.on("exit", (code) => {
      if (child !== mine) return;
      child = null;
      busy = false;
      broadcast({ type: "agent-busy", busy });
      log(`pi exited (${code})`);
    });
    log(`pi started with ${model} in ${WORKDIR}`);
  }

  function stop() {
    if (!child) return;
    const old = child;
    child = null;
    old.kill("SIGTERM");
  }

  function send(command) {
    if (!child) return false;
    child.stdin.write(JSON.stringify(command) + "\n");
    return true;
  }

  return {
    start,
    stop,
    get model() {
      return model;
    },
    get busy() {
      return busy;
    },
    get running() {
      return Boolean(child);
    },
    prompt(text) {
      return send({ type: "prompt", message: text, ...(busy ? { streamingBehavior: "steer" } : {}) });
    },
    abort() {
      return send({ type: "abort" });
    },
    reset() {
      return send({ type: "new_session" });
    },
  };
}
