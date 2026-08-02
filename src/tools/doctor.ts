import os from "node:os";
import { defineTool, type ToolContext } from "../server/registry.js";
import { getHelperClient, PERMISSION_DEEP_LINKS, resolveHelperPath } from "../native/helper.js";
import { PROFILE_TIERS, TIERS } from "../security/tiers.js";
import { MACCTL_VERSION } from "../version.js";

type PermissionState = "granted" | "denied" | "indeterminate" | "unknown";

interface PermissionsStatusResult {
  responsibleApp: string;
  accessibility: PermissionState;
  screenRecording: PermissionState;
  fullDiskAccess: PermissionState;
}

const PERMISSION_ROWS: Array<{ key: keyof Omit<PermissionsStatusResult, "responsibleApp">; label: string; deepLinkKey: string }> = [
  { key: "accessibility", label: "Accessibility", deepLinkKey: "accessibility" },
  { key: "screenRecording", label: "Screen Recording", deepLinkKey: "screen_recording" },
  { key: "fullDiskAccess", label: "Full Disk Access", deepLinkKey: "full_disk_access" },
];

function statusSymbol(state: PermissionState): string {
  switch (state) {
    case "granted":
      return "granted";
    case "denied":
      return "NOT granted";
    case "indeterminate":
      return "indeterminate (could not probe)";
    default:
      return "unknown (helper unreachable)";
  }
}

async function buildReport(ctx: ToolContext): Promise<string> {
  const lines: string[] = [];
  lines.push("macctl doctor report");
  lines.push("=====================");
  lines.push("");

  // --- Profile / tiers ---
  lines.push(`Active profile: ${ctx.config.profile}`);
  lines.push(`Enabled tiers: ${[...ctx.config.tiers].join(", ") || "(none)"}`);
  lines.push(`All tiers: ${TIERS.join(", ")}`);
  lines.push(`Profile defaults: readonly=[${PROFILE_TIERS.readonly.join(",")}] standard=[${PROFILE_TIERS.standard.join(",")}] full=[${PROFILE_TIERS.full.join(",")}]`);
  lines.push("");

  // --- Helper status ---
  const helperPath = resolveHelperPath(ctx.config.helperPath);
  const helper = getHelperClient(ctx.config.helperPath);
  const ping = await helper.tryPing();

  lines.push("Helper");
  lines.push("------");
  lines.push(`Path: ${helperPath}`);
  if (ping.ok) {
    lines.push(`Status: running (pid ${ping.pid})`);
    lines.push(`Version: ${ping.version}`);
    lines.push(`Arch: ${ping.arch}`);
  } else {
    lines.push(`Status: degraded — ${ping.reason}`);
    lines.push("Native (accessibility/input/capture) tools will report HELPER_UNAVAILABLE until this is resolved.");
    lines.push("Run `bash scripts/build-helper.sh --dev` from the project, or set MACCTL_HELPER_PATH.");
  }
  lines.push("");

  // --- Permissions ---
  lines.push("Permissions");
  lines.push("-----------");
  let permissions: PermissionsStatusResult | undefined;
  if (ping.ok) {
    try {
      permissions = await helper.request<PermissionsStatusResult>("permissions.status", {});
    } catch {
      permissions = undefined;
    }
  }

  if (!permissions) {
    lines.push("Could not query permissions (helper unavailable). See Helper section above.");
  } else {
    lines.push(`Responsible app (grant permissions to this app): ${permissions.responsibleApp}`);
    for (const row of PERMISSION_ROWS) {
      const state = permissions[row.key];
      const line = `- ${row.label}: ${statusSymbol(state)}`;
      lines.push(line);
      if (state !== "granted") {
        const deepLink = PERMISSION_DEEP_LINKS[row.deepLinkKey];
        lines.push(`    Grant via: ${deepLink}`);
        lines.push(`    Then restart ${permissions.responsibleApp}.`);
      }
    }
  }
  lines.push("");

  // --- Audit log ---
  lines.push("Audit log");
  lines.push("---------");
  lines.push(`Path: ${ctx.config.auditLogPath}`);
  lines.push(`Disabled: ${ctx.config.auditDisabled}`);
  lines.push("");

  // --- Versions ---
  lines.push("Versions");
  lines.push("--------");
  lines.push(`macctl: ${MACCTL_VERSION}`);
  lines.push(`Node: ${process.version}`);
  lines.push(`macOS: ${os.release()} (Darwin kernel; run 'sw_vers' for the marketing version)`);
  lines.push(`Arch: ${os.arch()}`);

  return lines.join("\n");
}

export function createDoctorTool() {
  return defineTool({
    name: "system_doctor",
    title: "System Doctor",
    description:
      "Report macctl's health: TCC permission status (Accessibility, Screen Recording, Full Disk Access), " +
      "native helper reachability, active permission profile/tiers, audit log location, and version info. " +
      "Always available regardless of profile. Use this first when other tools fail with PERMISSION_MISSING or HELPER_UNAVAILABLE.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx) => {
      return buildReport(ctx);
    },
  });
}

// Exported for the `macctl doctor` CLI entry point, which prints this without going through the MCP transport.
export async function runDoctorCli(ctx: ToolContext, options: { prompt?: boolean } = {}): Promise<string> {
  if (options.prompt) {
    const helper = getHelperClient(ctx.config.helperPath);
    const ping = await helper.tryPing();
    if (ping.ok) {
      for (const permission of ["accessibility", "screen_recording"]) {
        try {
          await helper.request("permissions.request", { which: permission }, 30_000);
        } catch {
          // Prompting is best-effort; the report below reflects whatever the final state is.
        }
      }
    }
  }
  return buildReport(ctx);
}
