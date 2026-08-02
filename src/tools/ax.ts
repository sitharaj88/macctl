import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { getHelperClient } from "../native/helper.js";
import { find, invoke, setValue, snapshot, type AxFindElement, type AxNode } from "../native/ax.js";
import { decodeAxHandle, decodeWindowHandle, encodeAxHandle } from "../native/handles.js";
import { McpToolError } from "../security/errors.js";

/** Recursively replace each node's raw helper-internal ref with a fingerprinted, opaque handle. */
function wrapNode(node: AxNode, pid: number): AxNode {
  return {
    ...node,
    ref: encodeAxHandle({ ref: node.ref, pid, role: node.role, title: node.title }),
    children: node.children.map((child) => wrapNode(child, pid)),
  };
}

function wrapFindElement(element: AxFindElement, pid: number): AxFindElement {
  return { ...element, ref: encodeAxHandle({ ref: element.ref, pid, role: element.role, title: element.title }) };
}

/** Resolve {pid, windowId} from either an explicit pid or a windowHandle (or both). */
function resolveTarget(args: { pid?: number; windowHandle?: string }): { pid: number; windowId: number | undefined } {
  if (args.windowHandle) {
    const decoded = decodeWindowHandle(args.windowHandle);
    return { pid: args.pid ?? decoded.pid, windowId: decoded.windowId };
  }
  if (args.pid !== undefined) {
    return { pid: args.pid, windowId: undefined };
  }
  throw McpToolError.invalidArgument("Provide either 'pid' or 'windowHandle' to identify the accessibility root.");
}

const pidField = z.number().int().optional().describe("Target application pid. Required unless windowHandle is given.");
const windowHandleField = z
  .string()
  .optional()
  .describe("A windowHandle from window_list, to scope the walk to one window instead of the whole app.");

export function createAxSnapshotTool() {
  return defineTool({
    name: "ax_snapshot",
    title: "Accessibility Snapshot",
    description:
      "Walk the accessibility (AXUIElement) tree of an app or a specific window, returning role/title/value/description/" +
      "identifier/enabled/frame per node plus an elementHandle usable with ax_invoke/ax_set_value. Depth- and node-count-capped. " +
      "Requires Accessibility permission.",
    tier: "observe",
    inputSchema: {
      pid: pidField,
      windowHandle: windowHandleField,
      maxDepth: z.number().int().positive().max(100).optional().describe("Defaults to 20."),
      maxNodes: z.number().int().positive().max(5000).optional().describe("Defaults to 500."),
    },
    handler: async (args, ctx: ToolContext) => {
      const { pid, windowId } = resolveTarget(args);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await snapshot(helper, { pid, windowId, maxDepth: args.maxDepth, maxNodes: args.maxNodes });
      return JSON.stringify({ ...result, tree: wrapNode(result.tree, pid) }, null, 2);
    },
  });
}

export function createAxFindTool() {
  return defineTool({
    name: "ax_find",
    title: "Accessibility Find",
    description:
      "Bounded breadth-first search over an app's (or one window's) accessibility tree for elements matching role, a " +
      "case-insensitive title/value substring, and/or an AXIdentifier. Returns elementHandles for ax_invoke/ax_set_value. " +
      "Requires Accessibility permission.",
    tier: "observe",
    inputSchema: {
      pid: pidField,
      windowHandle: windowHandleField,
      role: z.string().optional().describe('AX role, e.g. "AXButton", "AXTextField".'),
      titleContains: z.string().optional().describe("Case-insensitive substring match against AXTitle."),
      identifier: z.string().optional().describe("Exact match against AXIdentifier."),
      valueContains: z.string().optional().describe("Case-insensitive substring match against AXValue."),
      maxDepth: z.number().int().positive().max(200).optional().describe("Defaults to 25."),
      maxResults: z.number().int().positive().max(500).optional().describe("Defaults to 50."),
    },
    handler: async (args, ctx: ToolContext) => {
      const { pid, windowId } = resolveTarget(args);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await find(helper, {
        pid,
        windowId,
        role: args.role,
        titleContains: args.titleContains,
        identifier: args.identifier,
        valueContains: args.valueContains,
        maxDepth: args.maxDepth,
        maxResults: args.maxResults,
      });
      return JSON.stringify(
        { ...result, elements: result.elements.map((e) => wrapFindElement(e, pid)) },
        null,
        2,
      );
    },
  });
}

export function createAxInvokeTool() {
  return defineTool({
    name: "ax_invoke",
    title: "Accessibility Invoke Action",
    description:
      'Perform an accessibility action on an element (default "AXPress", i.e. click/activate). Use the action names ' +
      "reported when an invalid action is requested to discover what's available. Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      elementHandle: z.string().describe("An elementHandle from ax_snapshot or ax_find."),
      action: z.string().optional().describe('Defaults to "AXPress".'),
    },
    handler: async (args, ctx: ToolContext) => {
      const { ref } = decodeAxHandle(args.elementHandle);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await invoke(helper, ref, args.action);
      return JSON.stringify(result, null, 2);
    },
  });
}

export function createAxSetValueTool() {
  return defineTool({
    name: "ax_set_value",
    title: "Accessibility Set Value",
    description:
      "Set an element's AXValue directly if settable; otherwise falls back to focusing the element, selecting all " +
      "(Cmd+A), and typing the replacement text. Reports whether the final read-back value matches what was requested. " +
      "Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      elementHandle: z.string().describe("An elementHandle from ax_snapshot or ax_find."),
      value: z.string().describe("Replacement value."),
    },
    handler: async (args, ctx: ToolContext) => {
      const { ref } = decodeAxHandle(args.elementHandle);
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await setValue(helper, ref, args.value);
      return JSON.stringify(result, null, 2);
    },
  });
}
