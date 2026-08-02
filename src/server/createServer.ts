import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { MacctlConfig } from "../config.js";
import { AuditLogger } from "../security/audit.js";
import { createDoctorTool } from "../tools/doctor.js";
import {
  createCaptureRegionTool,
  createCaptureTool,
  createCaptureWindowTool,
  createListCapturableWindowsTool,
  createListMonitorsTool,
} from "../tools/screen.js";
import {
  createWindowCloseTool,
  createWindowFocusTool,
  createWindowGetActiveTool,
  createWindowGetDesktopInfoTool,
  createWindowListTool,
  createWindowMoveTool,
  createWindowSetStateTool,
} from "../tools/windows.js";
import {
  createInputClickTool,
  createInputDragTool,
  createInputKeyHoldTool,
  createInputMoveMouseTool,
  createInputPressKeysTool,
  createInputScrollTool,
  createInputTypeTool,
} from "../tools/input.js";
import { createAxFindTool, createAxInvokeTool, createAxSetValueTool, createAxSnapshotTool } from "../tools/ax.js";
import {
  createControlServiceTool,
  createListInstalledAppsTool,
  createListServicesTool,
  createNotifyTool,
  createProcessKillTool,
  createProcessListTool,
  createProcessStartTool,
  createSystemInfoTool,
} from "../tools/system.js";
import {
  createFileKnownFoldersTool,
  createFileListTool,
  createFileManageTool,
  createFileReadTool,
  createFileSearchTool,
  createFileWriteTool,
} from "../tools/files.js";
import { createClipboardReadTool, createClipboardWriteTool } from "../tools/clipboard.js";
import { createShellRunTool } from "../tools/shell.js";
import { MACCTL_VERSION } from "../version.js";
import { ToolRegistry, wrapHandler, withConfirmField, type ToolContext } from "./registry.js";

export interface CreateServerOptions {
  config: MacctlConfig;
}

/** Assemble the registry of all tools available in this build. Later phases append to this list. */
function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(createDoctorTool());

  // Screen (observe)
  registry.register(createListMonitorsTool());
  registry.register(createCaptureTool());
  registry.register(createCaptureRegionTool());
  registry.register(createCaptureWindowTool());
  registry.register(createListCapturableWindowsTool());

  // Windows (observe + interact)
  registry.register(createWindowListTool());
  registry.register(createWindowGetActiveTool());
  registry.register(createWindowGetDesktopInfoTool());
  registry.register(createWindowFocusTool());
  registry.register(createWindowSetStateTool());
  registry.register(createWindowMoveTool());
  registry.register(createWindowCloseTool());

  // Input (interact)
  registry.register(createInputMoveMouseTool());
  registry.register(createInputClickTool());
  registry.register(createInputDragTool());
  registry.register(createInputScrollTool());
  registry.register(createInputTypeTool());
  registry.register(createInputPressKeysTool());
  registry.register(createInputKeyHoldTool());

  // Accessibility (observe + interact)
  registry.register(createAxSnapshotTool());
  registry.register(createAxFindTool());
  registry.register(createAxInvokeTool());
  registry.register(createAxSetValueTool());

  // System / Process (observe + manage)
  registry.register(createSystemInfoTool());
  registry.register(createListServicesTool());
  registry.register(createControlServiceTool());
  registry.register(createListInstalledAppsTool());
  registry.register(createNotifyTool());
  registry.register(createProcessListTool());
  registry.register(createProcessStartTool());
  registry.register(createProcessKillTool());

  // Files (observe + filesystem)
  registry.register(createFileKnownFoldersTool());
  registry.register(createFileListTool());
  registry.register(createFileReadTool());
  registry.register(createFileSearchTool());
  registry.register(createFileWriteTool());
  registry.register(createFileManageTool());

  // Clipboard (interact)
  registry.register(createClipboardReadTool());
  registry.register(createClipboardWriteTool());

  // Shell (shell)
  registry.register(createShellRunTool());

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
