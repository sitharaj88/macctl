import fs from "node:fs";
import path from "node:path";

export interface AuditEntry {
  ts: string;
  tool: string;
  params: Record<string, unknown>;
  outcome: "success" | "error";
  durationMs: number;
  errorCode?: string;
}

export interface AuditLoggerOptions {
  logPath: string;
  disabled: boolean;
}

/** Redact params that are large or binary-looking before they hit the audit log. */
export function redactParams(params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!params) return {};
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    redacted[key] = redactValue(value);
  }
  return redacted;
}

const MAX_STRING_LENGTH = 500;

function redactValue(value: unknown): unknown {
  if (typeof value === "string") {
    if (looksBase64Binary(value) || value.length > MAX_STRING_LENGTH) {
      return `[redacted ${value.length} chars]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 50) return `[redacted array of ${value.length}]`;
    return value.map(redactValue);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(v);
    }
    return out;
  }
  return value;
}

function looksBase64Binary(value: string): boolean {
  return value.length > 200 && /^[A-Za-z0-9+/]+=*$/.test(value);
}

export class AuditLogger {
  private readonly logPath: string;
  private readonly disabled: boolean;
  private dirEnsured = false;

  constructor(options: AuditLoggerOptions) {
    this.logPath = options.logPath;
    this.disabled = options.disabled;
  }

  async append(entry: AuditEntry): Promise<void> {
    if (this.disabled) return;
    try {
      await this.ensureDir();
      const line = `${JSON.stringify(entry)}\n`;
      await fs.promises.appendFile(this.logPath, line, "utf8");
    } catch {
      // Audit logging must never break a tool call; failures are swallowed intentionally.
    }
  }

  private async ensureDir(): Promise<void> {
    if (this.dirEnsured) return;
    await fs.promises.mkdir(path.dirname(this.logPath), { recursive: true });
    this.dirEnsured = true;
  }
}
