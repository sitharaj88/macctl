import { z } from "zod";
import { defineTool, type ToolContext, type ToolResult } from "../server/registry.js";
import { getHelperClient } from "../native/helper.js";
import { captureDisplay, captureRegion, captureWindow, listCapturableWindows, listMonitors } from "../native/screen.js";
import { McpToolError } from "../security/errors.js";
import type { CaptureImageResult } from "../native/screen.js";

function imageToolResult(image: CaptureImageResult, description: string): ToolResult {
  const meta = image.degraded
    ? `${description} (captured via screencapture CLI fallback — helper unavailable, dimensions/scale not reported)`
    : `${description}: ${image.width}x${image.height}px @ ${image.scale}x scale`;
  return {
    content: [
      { type: "text", text: meta },
      { type: "image", data: image.imageBase64, mimeType: "image/png" },
    ],
  };
}

export function createListMonitorsTool() {
  return defineTool({
    name: "list_monitors",
    title: "List Monitors",
    description: "List connected displays with their frame, visible frame, backing scale factor, and which one is main. No permission required.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const monitors = await listMonitors(helper);
      return JSON.stringify(monitors, null, 2);
    },
  });
}

export function createCaptureTool() {
  return defineTool({
    name: "capture",
    title: "Capture Screen",
    description:
      "Take a screenshot of a full display (main display by default). Requires Screen Recording permission; " +
      "falls back to the `screencapture` CLI if the native helper is unavailable.",
    tier: "observe",
    inputSchema: {
      displayId: z.number().int().optional().describe("CGDirectDisplayID from list_monitors; defaults to the main display."),
      maxWidth: z.number().int().positive().optional().describe("Downscale to this pixel width if larger. Defaults to MACCTL_MAX_IMAGE_WIDTH."),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const image = await captureDisplay(helper, {
        displayId: args.displayId,
        maxWidth: args.maxWidth ?? ctx.config.maxImageWidth,
      });
      return imageToolResult(image, "Display capture");
    },
  });
}

export function createCaptureRegionTool() {
  return defineTool({
    name: "capture_region",
    title: "Capture Screen Region",
    description:
      "Take a screenshot of a rectangular region in global screen points (top-left origin). " +
      "Requires Screen Recording permission; falls back to `screencapture -R` if the helper is unavailable.",
    tier: "observe",
    inputSchema: {
      x: z.number().describe("Region left edge, in global screen points."),
      y: z.number().describe("Region top edge, in global screen points."),
      width: z.number().positive().describe("Region width in points."),
      height: z.number().positive().describe("Region height in points."),
      maxWidth: z.number().int().positive().optional().describe("Downscale to this pixel width if larger. Defaults to MACCTL_MAX_IMAGE_WIDTH."),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const image = await captureRegion(helper, {
        x: args.x,
        y: args.y,
        width: args.width,
        height: args.height,
        maxWidth: args.maxWidth ?? ctx.config.maxImageWidth,
      });
      return imageToolResult(image, "Region capture");
    },
  });
}

export function createCaptureWindowTool() {
  return defineTool({
    name: "capture_window",
    title: "Capture Window",
    description:
      "Take a screenshot of a single window, identified by the windowHandle from list_capturable_windows. " +
      "Requires Screen Recording permission; falls back to `screencapture -l` if the helper is unavailable " +
      "(the raw windowId embedded in the handle is reused directly, so this still works in fallback mode).",
    tier: "observe",
    inputSchema: {
      windowHandle: z.string().describe("A windowId returned by list_capturable_windows."),
      maxWidth: z.number().int().positive().optional().describe("Downscale to this pixel width if larger. Defaults to MACCTL_MAX_IMAGE_WIDTH."),
    },
    handler: async (args, ctx: ToolContext) => {
      const windowId = Number(args.windowHandle);
      if (!Number.isFinite(windowId)) {
        throw McpToolError.invalidArgument(`windowHandle must be a windowId from list_capturable_windows, got: ${args.windowHandle}`);
      }
      const helper = getHelperClient(ctx.config.helperPath);
      const image = await captureWindow(helper, { windowId, maxWidth: args.maxWidth ?? ctx.config.maxImageWidth });
      return imageToolResult(image, "Window capture");
    },
  });
}

export function createListCapturableWindowsTool() {
  return defineTool({
    name: "list_capturable_windows",
    title: "List Capturable Windows",
    description:
      "List on-screen windows available for capture_window, via ScreenCaptureKit: windowId (pass directly as " +
      "capture_window's windowHandle), title, frame, owning app name/bundle id/pid. Requires Screen Recording permission.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const windows = await listCapturableWindows(helper);
      // windowHandle is just the CGWindowID itself here (not a fingerprinted handles.ts payload):
      // capture is read-only and the id is only ever fed straight back into capture_window/screencapture,
      // never used to act on a specific AXUIElement, so the extra fingerprinting handles.ts provides for
      // window/AX action targets isn't needed here — but keep the field named consistently as "*Handle".
      const enriched = windows.map((w) => ({ ...w, windowHandle: String(w.windowId) }));
      return JSON.stringify(enriched, null, 2);
    },
  });
}
