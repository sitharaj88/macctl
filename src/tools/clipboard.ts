import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { getHelperClient } from "../native/helper.js";
import { readClipboard, writeClipboard } from "../native/clipboard.js";
import { McpToolError } from "../security/errors.js";

export function createClipboardReadTool() {
  return defineTool({
    name: "clipboard_read",
    title: "Read Clipboard",
    description:
      "Read the current contents of the system clipboard: text, file references, and whether an image is present. " +
      "Uses the native helper (NSPasteboard); falls back to `pbpaste` (text only) if the helper is unavailable. " +
      "No permission required.",
    tier: "interact",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await readClipboard(helper);
      return JSON.stringify(result, null, 2);
    },
  });
}

export function createClipboardWriteTool() {
  return defineTool({
    name: "clipboard_write",
    title: "Write Clipboard",
    description:
      "Replace the system clipboard contents with text, or with file references (native helper only — no CLI fallback " +
      "exists for file references). Uses the native helper (NSPasteboard); falls back to `pbcopy` (text only) if the " +
      "helper is unavailable. Overwrites whatever is currently on the clipboard. No permission required.",
    tier: "interact",
    inputSchema: {
      text: z.string().optional().describe("Text to place on the clipboard. Provide this or filePaths."),
      filePaths: z.array(z.string()).optional().describe("Absolute file paths to place on the clipboard as file references. Requires the native helper."),
    },
    handler: async (args, ctx: ToolContext) => {
      if (!args.text && (!args.filePaths || args.filePaths.length === 0)) {
        throw McpToolError.invalidArgument("Provide either 'text' or a non-empty 'filePaths' array.");
      }
      const helper = getHelperClient(ctx.config.helperPath);
      const result = await writeClipboard(helper, { text: args.text, filePaths: args.filePaths });
      return JSON.stringify(result, null, 2);
    },
  });
}
