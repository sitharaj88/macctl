import { z } from "zod";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import type { MacctlConfig } from "../config.js";
import { AuditLogger, redactParams } from "../security/audit.js";
import { McpToolError } from "../security/errors.js";
import { isTierEnabled, type Tier } from "../security/tiers.js";

/** Raw zod shape accepted by the MCP SDK's registerTool — a plain object of zod schemas, not a wrapped z.object(). */
export type ZodRawShape = Record<string, z.ZodTypeAny>;

export interface ToolContext {
  config: MacctlConfig;
  audit: AuditLogger;
}

export type ToolResult = string | { content: ContentBlock[]; isError?: boolean };

export interface ToolDefinition<Args extends ZodRawShape> {
  name: string;
  title: string;
  description: string;
  tier: Tier;
  /** Destructive tools require an explicit `confirm: true` argument when MACCTL_CONFIRM_DESTRUCTIVE is set. */
  destructive?: boolean;
  inputSchema: Args;
  handler: (args: { [K in keyof Args]: z.infer<Args[K]> }, ctx: ToolContext) => Promise<ToolResult>;
}

/** A tool definition with its zod shape erased, for storage in a homogeneous registry. */
export type AnyToolDefinition = ToolDefinition<ZodRawShape>;

/** Identity helper preserving the generic Args type for downstream inference at registration sites. */
export function defineTool<Args extends ZodRawShape>(def: ToolDefinition<Args>): AnyToolDefinition {
  return def as unknown as AnyToolDefinition;
}

function toContentBlocks(result: ToolResult): { content: ContentBlock[]; isError?: boolean } {
  if (typeof result === "string") {
    return { content: [{ type: "text", text: result }] };
  }
  return result;
}

function errorResult(err: McpToolError): { content: ContentBlock[]; isError: boolean } {
  return { content: [{ type: "text", text: err.toToolText() }], isError: true };
}

/**
 * Wrap a tool's handler with: destructive-confirmation enforcement, audit logging, and
 * error normalization (thrown values become McpToolError text results rather than protocol errors,
 * so the model sees actionable remediation instead of a raw JSON-RPC failure).
 */
export function wrapHandler<Args extends ZodRawShape>(
  def: ToolDefinition<Args>,
  ctx: ToolContext,
): (args: { [K in keyof Args]: z.infer<Args[K]> }) => Promise<{ content: ContentBlock[]; isError?: boolean }> {
  return async (args) => {
    const start = Date.now();
    const rawArgs = args as Record<string, unknown>;

    if (def.destructive && ctx.config.confirmDestructive) {
      const confirmed = rawArgs["confirm"] === true;
      if (!confirmed) {
        const err = McpToolError.confirmationRequired(def.name);
        await ctx.audit.append({
          ts: new Date().toISOString(),
          tool: def.name,
          params: redactParams(rawArgs),
          outcome: "error",
          durationMs: Date.now() - start,
          errorCode: err.code,
        });
        return errorResult(err);
      }
    }

    try {
      const result = await def.handler(args, ctx);
      const rendered = toContentBlocks(result);
      await ctx.audit.append({
        ts: new Date().toISOString(),
        tool: def.name,
        params: redactParams(rawArgs),
        outcome: rendered.isError ? "error" : "success",
        durationMs: Date.now() - start,
      });
      return rendered;
    } catch (err) {
      const mapped = McpToolError.from(err);
      await ctx.audit.append({
        ts: new Date().toISOString(),
        tool: def.name,
        params: redactParams(rawArgs),
        outcome: "error",
        durationMs: Date.now() - start,
        errorCode: mapped.code,
      });
      return errorResult(mapped);
    }
  };
}

/** Add the `confirm` boolean to a destructive tool's input schema so clients can discover it up front. */
export function withConfirmField<Args extends ZodRawShape>(def: ToolDefinition<Args>): ZodRawShape {
  if (!def.destructive) return def.inputSchema;
  return {
    ...def.inputSchema,
    confirm: z
      .boolean()
      .optional()
      .describe("Must be true to execute this destructive action."),
  };
}

export class ToolRegistry {
  private readonly tools: AnyToolDefinition[] = [];

  register<Args extends ZodRawShape>(def: ToolDefinition<Args>): void {
    this.tools.push(def as AnyToolDefinition);
  }

  /** Tools whose tier is enabled in the given set — the only tools that should ever be advertised. */
  enabledTools(enabledTiers: ReadonlySet<Tier>): AnyToolDefinition[] {
    return this.tools.filter((tool) => isTierEnabled(enabledTiers, tool.tier));
  }

  all(): readonly AnyToolDefinition[] {
    return this.tools;
  }
}
