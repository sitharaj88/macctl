import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { getHelperClient } from "../native/helper.js";
import {
  closeWindow,
  focusWindow,
  getActiveWindow,
  getDesktopInfo,
  listWindows,
  moveWindow,
  setWindowState,
  type WindowInfo,
  type WindowState,
} from "../native/windows.js";
import { decodeWindowHandle, encodeWindowHandle } from "../native/handles.js";

function withHandle(window: WindowInfo): WindowInfo & { windowHandle: string } {
  return {
    ...window,
    windowHandle: encodeWindowHandle({ pid: window.pid, windowId: window.windowId, appName: window.appName, title: window.title }),
  };
}

const windowHandleField = z.string().describe("A windowHandle from window_list or window_get_active.");

export function createWindowListTool() {
  return defineTool({
    name: "window_list",
    title: "List Windows",
    description:
      "List all on-screen windows: title, owning app, pid, bounds, layer, minimized state, and an opaque windowHandle " +
      "to pass to window_focus/window_set_state/window_move/window_close. Requires Accessibility permission.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const windows = await listWindows(helper);
      return JSON.stringify(windows.map(withHandle), null, 2);
    },
  });
}

export function createWindowGetActiveTool() {
  return defineTool({
    name: "window_get_active",
    title: "Get Active Window",
    description: "Get the frontmost application and its focused window, with a windowHandle for follow-up calls. Requires Accessibility permission.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const active = await getActiveWindow(helper);
      const result = { ...active, window: active.window ? withHandle(active.window) : null };
      return JSON.stringify(result, null, 2);
    },
  });
}

export function createWindowGetDesktopInfoTool() {
  return defineTool({
    name: "window_get_desktop_info",
    title: "Get Desktop Info",
    description: "Get screen layout (frames, visible frames, scale factors), system light/dark appearance, and current cursor position. No permission required.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const info = await getDesktopInfo(helper);
      return JSON.stringify(info, null, 2);
    },
  });
}

export function createWindowFocusTool() {
  return defineTool({
    name: "window_focus",
    title: "Focus Window",
    description: "Activate a window's owning app and raise the window. Requires Accessibility permission.",
    tier: "interact",
    inputSchema: { windowHandle: windowHandleField },
    handler: async (args, ctx: ToolContext) => {
      const { pid, windowId } = decodeWindowHandle(args.windowHandle);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await focusWindow(helper, pid, windowId);
      return JSON.stringify(result, null, 2);
    },
  });
}

export function createWindowSetStateTool() {
  return defineTool({
    name: "window_set_state",
    title: "Set Window State",
    description:
      "Change a window's state: minimize, restore, maximize, fullscreen, hide (owning app), or show (owning app). " +
      "Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      windowHandle: windowHandleField,
      state: z.enum(["minimize", "restore", "maximize", "fullscreen", "hide", "show"]),
    },
    handler: async (args, ctx: ToolContext) => {
      const { pid, windowId } = decodeWindowHandle(args.windowHandle);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await setWindowState(helper, pid, windowId, args.state as WindowState);
      return JSON.stringify(result, null, 2);
    },
  });
}

export function createWindowMoveTool() {
  return defineTool({
    name: "window_move",
    title: "Move/Resize Window",
    description:
      "Move and/or resize a window. Position/size are set independently — pass only x+y, only width+height, or both. " +
      "Returns the verified final frame (apps may clamp requested geometry). Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      windowHandle: windowHandleField,
      x: z.number().optional().describe("New left edge in global screen points. Requires y to also be set."),
      y: z.number().optional().describe("New top edge in global screen points. Requires x to also be set."),
      width: z.number().positive().optional().describe("New width in points. Requires height to also be set."),
      height: z.number().positive().optional().describe("New height in points. Requires width to also be set."),
    },
    handler: async (args, ctx: ToolContext) => {
      const { pid, windowId } = decodeWindowHandle(args.windowHandle);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await moveWindow(helper, pid, windowId, {
        x: args.x,
        y: args.y,
        width: args.width,
        height: args.height,
      });
      return JSON.stringify(result, null, 2);
    },
  });
}

export function createWindowCloseTool() {
  return defineTool({
    name: "window_close",
    title: "Close Window",
    description: "Close a window by pressing its AXCloseButton. Destructive — unsaved changes in the window may be lost. Requires Accessibility permission.",
    tier: "interact",
    destructive: true,
    inputSchema: { windowHandle: windowHandleField },
    handler: async (args, ctx: ToolContext) => {
      const { pid, windowId } = decodeWindowHandle(args.windowHandle);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await closeWindow(helper, pid, windowId);
      return JSON.stringify(result, null, 2);
    },
  });
}
