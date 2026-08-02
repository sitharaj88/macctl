import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MacctlConfig } from "../config.js";
import { AuditLogger } from "../security/audit.js";
import { createDoctorTool } from "../tools/doctor.js";
import { MACCTL_VERSION } from "../version.js";
import { ToolRegistry, wrapHandler, withConfirmField, type ToolContext } from "./registry.js";

export interface CreateServerOptions {
  config: MacctlConfig;
}

/** Assemble the registry of all tools available in this build. Later phases append to this list. */
function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(createDoctorTool());
  return registry;
}

export function createServer(options: CreateServerOptions): McpServer {
  const { config } = options;
  const audit = new AuditLogger({ logPath: config.auditLogPath, disabled: config.auditDisabled });
  const ctx: ToolContext = { config, audit };

  const server = new McpServer(
    { name: "macctl", version: MACCTL_VERSION },
    { capabilities: { tools: {} } },
  );

  const registry = buildRegistry();
  for (const tool of registry.enabledTools(config.tiers)) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: withConfirmField(tool),
        annotations: {
          destructiveHint: tool.destructive ?? false,
          readOnlyHint: tool.tier === "observe",
        },
      },
      wrapHandler(tool, ctx),
    );
  }

  return server;
}
