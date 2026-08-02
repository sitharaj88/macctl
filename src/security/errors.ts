/**
 * Structured, typed errors surfaced to MCP clients as tool-call errors.
 *
 * Every McpToolError renders to clear text aimed at the model driving the tool call,
 * including *what* went wrong and, where applicable, exactly what to do about it
 * (grant a permission, pass `confirm: true`, widen an allowed path, etc).
 */

export const ERROR_CODES = [
  "PERMISSION_MISSING",
  "HELPER_UNAVAILABLE",
  "PRIVILEGE_REQUIRED",
  "PATH_DENIED",
  "TIER_DISABLED",
  "TIMEOUT",
  "NOT_FOUND",
  "INVALID_ARGUMENT",
  "CONFIRMATION_REQUIRED",
  "INTERNAL",
] as const;

export type McpErrorCode = (typeof ERROR_CODES)[number];

export interface McpToolErrorPayload {
  code: McpErrorCode;
  message: string;
  /** Concrete next steps for the model/user to resolve the error, rendered as a bulleted list. */
  remediation?: string[];
  /** Arbitrary structured detail (e.g. helper error body) kept out of the human-readable text but useful for logs. */
  detail?: Record<string, unknown>;
}

export class McpToolError extends Error {
  readonly code: McpErrorCode;
  readonly remediation: string[];
  readonly detail: Record<string, unknown> | undefined;

  constructor(payload: McpToolErrorPayload) {
    super(payload.message);
    this.name = "McpToolError";
    this.code = payload.code;
    this.remediation = payload.remediation ?? [];
    this.detail = payload.detail;
  }

  /** Render as plain text suitable for a CallToolResult's error content. */
  toToolText(): string {
    const lines = [`Error [${this.code}]: ${this.message}`];
    if (this.remediation.length > 0) {
      lines.push("", "To resolve:");
      for (const step of this.remediation) {
        lines.push(`  - ${step}`);
      }
    }
    return lines.join("\n");
  }

  static permissionMissing(permission: string, app: string, deepLink?: string): McpToolError {
    const remediation = [
      `Grant "${permission}" access to ${app} in System Settings.`,
    ];
    if (deepLink) remediation.push(`Open directly: ${deepLink}`);
    remediation.push(`Restart ${app} after granting the permission.`);
    return new McpToolError({
      code: "PERMISSION_MISSING",
      message: `${permission} permission is not granted to ${app}.`,
      remediation,
      detail: { permission, app, deepLink },
    });
  }

  static helperUnavailable(reason: string): McpToolError {
    return new McpToolError({
      code: "HELPER_UNAVAILABLE",
      message: `The macctl native helper is unavailable: ${reason}`,
      remediation: [
        "Run `macctl doctor` to check helper status and rebuild instructions.",
        "Ensure native/bin/macctl-helper exists and is executable (or set MACCTL_HELPER_PATH).",
      ],
    });
  }

  static privilegeRequired(action: string): McpToolError {
    return new McpToolError({
      code: "PRIVILEGE_REQUIRED",
      message: `${action} requires elevated privileges that macctl will not silently acquire.`,
      remediation: [
        "Run the equivalent command manually with the required privileges (e.g. via sudo) outside of macctl.",
      ],
    });
  }

  static pathDenied(target: string, reason: string): McpToolError {
    return new McpToolError({
      code: "PATH_DENIED",
      message: `Access to "${target}" is denied: ${reason}`,
      remediation: [
        "Choose a path within an allowed directory.",
        "Adjust MACCTL_ALLOWED_PATHS / MACCTL_DENIED_PATHS if this restriction is unintended.",
      ],
    });
  }

  static tierDisabled(tool: string, tier: string): McpToolError {
    return new McpToolError({
      code: "TIER_DISABLED",
      message: `Tool "${tool}" belongs to the "${tier}" tier, which is disabled in the active profile.`,
      remediation: [
        `Set MACCTL_PROFILE to a profile that includes "${tier}", or add it to MACCTL_TIERS.`,
      ],
    });
  }

  static timeout(operation: string, ms: number): McpToolError {
    return new McpToolError({
      code: "TIMEOUT",
      message: `${operation} did not complete within ${ms}ms.`,
      remediation: ["Retry the operation.", "Increase MACCTL_COMMAND_TIMEOUT_MS if this is expected to be slow."],
    });
  }

  static notFound(what: string): McpToolError {
    return new McpToolError({
      code: "NOT_FOUND",
      message: `${what} was not found.`,
    });
  }

  static invalidArgument(message: string): McpToolError {
    return new McpToolError({
      code: "INVALID_ARGUMENT",
      message,
    });
  }

  static confirmationRequired(tool: string): McpToolError {
    return new McpToolError({
      code: "CONFIRMATION_REQUIRED",
      message: `"${tool}" is a destructive operation and requires explicit confirmation.`,
      remediation: [`Call "${tool}" again with confirm: true.`],
    });
  }

  static internal(message: string, detail?: Record<string, unknown>): McpToolError {
    return new McpToolError({ code: "INTERNAL", message, detail });
  }

  /** Wrap an arbitrary caught value into an McpToolError, preserving McpToolErrors as-is. */
  static from(err: unknown): McpToolError {
    if (err instanceof McpToolError) return err;
    if (err instanceof Error) return McpToolError.internal(err.message, { stack: err.stack });
    return McpToolError.internal(String(err));
  }
}
