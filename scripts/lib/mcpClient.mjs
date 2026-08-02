// Minimal MCP client speaking JSON-RPC over stdio (newline-delimited JSON, matching
// @modelcontextprotocol/sdk's StdioServerTransport) against a spawned `node dist/index.js`.
// Shared by scripts/smoke.mjs and scripts/verify-interactive.mjs.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.join(__dirname, "..", "..");
export const SERVER_ENTRY = path.join(ROOT, "dist", "index.js");

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const SHUTDOWN_GRACE_MS = 2000;

export class McpClient {
  constructor(env = {}) {
    this.env = env;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.exited = false;
    this.stderr = "";
  }

  async start() {
    this.child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: ROOT,
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.child.stdout.on("data", (chunk) => this.onStdout(chunk));
    this.child.on("exit", () => this.onExit());

    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "macctl-scripts", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
  }

  onStdout(chunk) {
    this.buffer += chunk.toString("utf8");
    let idx;
    // eslint-disable-next-line no-cond-assign
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim()) this.handleLine(line);
    }
  }

  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id === undefined || msg.id === null) return; // notification from server; ignore
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (Object.prototype.hasOwnProperty.call(msg, "error")) {
      pending.reject(new Error(`JSON-RPC error: ${JSON.stringify(msg.error)}`));
    } else {
      pending.resolve(msg.result);
    }
  }

  onExit() {
    this.exited = true;
    const err = new Error(`server process exited unexpectedly (stderr: ${this.stderr.slice(-2000)})`);
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  request(method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (this.exited) return Promise.reject(new Error("server process has already exited"));
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async listTools() {
    const result = await this.request("tools/list", {});
    return result.tools;
  }

  async callTool(name, args = {}, timeoutMs) {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  async stop() {
    if (this.exited) return;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("client is shutting down"));
      this.pending.delete(id);
    }
    this.child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.exited) this.child.kill("SIGKILL");
        resolve();
      }, SHUTDOWN_GRACE_MS);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

export async function withClient(env, fn) {
  const client = new McpClient(env);
  await client.start();
  try {
    return await fn(client);
  } finally {
    await client.stop();
  }
}

export function isPermissionMissing(callResult) {
  const text = callResult?.content?.[0]?.text ?? "";
  return callResult?.isError === true && text.includes("[PERMISSION_MISSING]");
}

export function toolResultText(callResult) {
  return callResult?.content?.[0]?.text ?? "(no content)";
}
