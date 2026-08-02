import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpToolError } from "../security/errors.js";

/** Permission names the helper can report on, and the System Settings deep link for each. */
export const PERMISSION_DEEP_LINKS: Record<string, string> = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screen_recording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  full_disk_access: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
};

export interface HelperErrorBody {
  code: string;
  message: string;
  permission?: string;
  app?: string;
}

interface HelperResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: HelperErrorBody;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPAWN_ATTEMPTS = 3;
const RESPAWN_BACKOFF_MS = [200, 1000, 3000];

/** Resolve the helper binary path: explicit override, else the prebuilt binary shipped with this package. */
export function resolveHelperPath(explicitPath: string | undefined): string {
  if (explicitPath) return explicitPath;
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/native/helper.js -> ../../native/bin/macctl-helper (package root)
  const fromDist = path.join(here, "..", "..", "native", "bin", "macctl-helper");
  if (fs.existsSync(fromDist)) return fromDist;
  // src/native/helper.ts run directly (e.g. via tsx) -> ../../native/bin
  return path.join(here, "..", "..", "native", "bin", "macctl-helper");
}

export interface HelperClientOptions {
  helperPath: string;
  requestTimeoutMs?: number;
}

/**
 * Lifecycle + RPC client for the macctl-helper child process.
 * Spawns lazily on first request, correlates ndjson request/response by id,
 * and respawns (with backoff) on unexpected crash, up to MAX_RESPAWN_ATTEMPTS.
 */
export class HelperClient {
  private readonly helperPath: string;
  private readonly requestTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = "";
  private respawnAttempts = 0;
  private starting: Promise<void> | undefined;
  private shuttingDown = false;

  constructor(options: HelperClientOptions) {
    this.helperPath = options.helperPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && !this.child.killed) return;
    if (this.starting) return this.starting;

    this.starting = (async () => {
      if (!fs.existsSync(this.helperPath)) {
        throw McpToolError.helperUnavailable(`binary not found at ${this.helperPath}`);
      }
      const child = spawn(this.helperPath, [], { stdio: ["pipe", "pipe", "pipe"] });
      this.child = child;
      this.buffer = "";

      child.stdout.on("data", (chunk: Buffer) => this.onStdout(chunk));
      child.stderr.on("data", () => {
        // Helper stderr is diagnostic-only; swallow to avoid polluting the MCP stdio channel.
      });
      child.on("exit", () => this.onExit());
      child.on("error", (err) => {
        for (const [id, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(McpToolError.helperUnavailable(err.message));
          this.pending.delete(id);
        }
      });
    })();

    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private onStdout(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    let newlineIndex: number;
    // eslint-disable-next-line no-cond-assign
    while ((newlineIndex = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.trim().length === 0) continue;
      this.handleLine(line);
    }
  }

  private handleLine(line: string): void {
    let parsed: HelperResponse;
    try {
      parsed = JSON.parse(line) as HelperResponse;
    } catch {
      return; // ignore malformed lines rather than crashing the server
    }
    const pending = this.pending.get(parsed.id);
    if (!pending) return;
    this.pending.delete(parsed.id);
    clearTimeout(pending.timer);
    if (parsed.ok) {
      pending.resolve(parsed.result);
    } else {
      pending.reject(this.mapHelperError(parsed.error));
    }
  }

  private mapHelperError(error: HelperErrorBody | undefined): McpToolError {
    if (!error) return McpToolError.internal("Helper returned an error with no detail.");
    if (error.code === "PERMISSION_MISSING" && error.permission) {
      const app = error.app ?? "the calling application";
      const deepLink = PERMISSION_DEEP_LINKS[error.permission];
      return McpToolError.permissionMissing(error.permission, app, deepLink);
    }
    if (error.code === "METHOD_NOT_FOUND") {
      return McpToolError.notFound(`Helper method`);
    }
    return McpToolError.internal(error.message, { helperCode: error.code });
  }

  private onExit(): void {
    const wasShuttingDown = this.shuttingDown;
    this.child = undefined;
    const err = McpToolError.helperUnavailable("helper process exited unexpectedly");
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
    if (wasShuttingDown) return;
    if (this.respawnAttempts >= MAX_RESPAWN_ATTEMPTS) return;
    const delay = RESPAWN_BACKOFF_MS[this.respawnAttempts] ?? RESPAWN_BACKOFF_MS[RESPAWN_BACKOFF_MS.length - 1] ?? 3000;
    this.respawnAttempts += 1;
    setTimeout(() => {
      this.ensureStarted().catch(() => {
        // Next request() call will surface HELPER_UNAVAILABLE.
      });
    }, delay);
  }

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    await this.ensureStarted();
    const child = this.child;
    if (!child) {
      throw McpToolError.helperUnavailable("helper process failed to start");
    }

    const id = this.nextId++;
    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(McpToolError.timeout(`helper method "${method}"`, effectiveTimeout));
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const payload = `${JSON.stringify({ id, method, params })}\n`;
      child.stdin.write(payload, (err) => {
        if (err) {
          const pending = this.pending.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
          }
          reject(McpToolError.helperUnavailable(err.message));
        }
      });
    });
  }

  /** Ping the helper without throwing; used by doctor to report reachability + version/arch/pid. */
  async tryPing(): Promise<{ ok: true; version: string; arch: string; pid: number } | { ok: false; reason: string }> {
    try {
      const result = await this.request<{ version: string; arch: string; pid: number }>("ping", {}, 3000);
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  shutdown(): void {
    this.shuttingDown = true;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(McpToolError.helperUnavailable("server is shutting down"));
      this.pending.delete(id);
    }
    if (this.child && !this.child.killed) {
      this.child.stdin.end();
      this.child.kill();
    }
    this.child = undefined;
  }
}

let sharedClient: HelperClient | undefined;

/** Process-wide singleton helper client, lazily constructed from config. */
export function getHelperClient(helperPath: string | undefined): HelperClient {
  if (!sharedClient) {
    sharedClient = new HelperClient({ helperPath: resolveHelperPath(helperPath) });
  }
  return sharedClient;
}

export function shutdownHelperClient(): void {
  sharedClient?.shutdown();
  sharedClient = undefined;
}
