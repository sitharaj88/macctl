import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { getHelperClient } from "../native/helper.js";
import { click, drag, keyHold, moveMouse, pressKeys, scroll, typeText } from "../native/input.js";

const buttonField = z.enum(["left", "right", "middle"]).optional().describe("Defaults to left.");

export function createInputMoveMouseTool() {
  return defineTool({
    name: "input_move_mouse",
    title: "Move Mouse",
    description: "Move the mouse cursor to a global screen point (top-left origin, points not pixels). Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      x: z.number().describe("Target X in global screen points."),
      y: z.number().describe("Target Y in global screen points."),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(await moveMouse(helper, args.x, args.y), null, 2);
    },
  });
}

export function createInputClickTool() {
  return defineTool({
    name: "input_click",
    title: "Click",
    description: "Click the mouse at a global screen point. Supports left/right/middle button and single/double/triple click count. Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      x: z.number(),
      y: z.number(),
      button: buttonField,
      clickCount: z.number().int().min(1).max(3).optional().describe("1=single, 2=double, 3=triple. Defaults to 1."),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(
        await click(helper, { x: args.x, y: args.y, button: args.button, clickCount: args.clickCount }),
        null,
        2,
      );
    },
  });
}

export function createInputDragTool() {
  return defineTool({
    name: "input_drag",
    title: "Drag",
    description: "Press the mouse button at one point, drag through interpolated intermediate points, and release at another. Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      fromX: z.number(),
      fromY: z.number(),
      toX: z.number(),
      toY: z.number(),
      button: buttonField,
      steps: z.number().int().positive().max(200).optional().describe("Number of interpolated intermediate points. Defaults to 20."),
      durationMs: z.number().positive().max(10_000).optional().describe("Total drag duration in milliseconds. Defaults to 200."),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(
        await drag(helper, {
          fromX: args.fromX,
          fromY: args.fromY,
          toX: args.toX,
          toY: args.toY,
          button: args.button,
          steps: args.steps,
          durationMs: args.durationMs,
        }),
        null,
        2,
      );
    },
  });
}

export function createInputScrollTool() {
  return defineTool({
    name: "input_scroll",
    title: "Scroll",
    description: "Post a scroll-wheel event, optionally moving the cursor to a point first. Positive deltaY scrolls up/content-down per system convention. Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      x: z.number().optional().describe("Move the cursor here before scrolling."),
      y: z.number().optional().describe("Move the cursor here before scrolling."),
      deltaX: z.number().optional().describe("Horizontal scroll amount. Defaults to 0."),
      deltaY: z.number().optional().describe("Vertical scroll amount. Defaults to 0."),
      unit: z.enum(["line", "pixel"]).optional().describe("Defaults to line."),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(
        await scroll(helper, { x: args.x, y: args.y, deltaX: args.deltaX, deltaY: args.deltaY, unit: args.unit }),
        null,
        2,
      );
    },
  });
}

export function createInputTypeTool() {
  return defineTool({
    name: "input_type",
    title: "Type Text",
    description:
      "Type Unicode text at the current keyboard focus, layout-independent. Short text is synthesized character-by-character; " +
      "text over ~200 characters is typed via a clipboard paste (the prior clipboard contents are restored afterward). " +
      "Requires Accessibility permission.",
    tier: "interact",
    inputSchema: { text: z.string().describe("Text to type.") },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(await typeText(helper, args.text), null, 2);
    },
  });
}

export function createInputPressKeysTool() {
  return defineTool({
    name: "input_press_keys",
    title: "Press Key Chord",
    description:
      'Press a keyboard chord, e.g. "cmd+shift+4", "cmd+c", "return", "left". Modifiers: cmd, shift, alt/option, ctrl, fn. ' +
      "Requires Accessibility permission.",
    tier: "interact",
    inputSchema: { keys: z.string().describe('Chord like "cmd+shift+4".') },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(await pressKeys(helper, args.keys), null, 2);
    },
  });
}

export function createInputKeyHoldTool() {
  return defineTool({
    name: "input_key_hold",
    title: "Hold/Release Key",
    description:
      "Hold a single key down (action: down) or release it (action: up), for gesture-like sequences (e.g. holding shift while " +
      "clicking multiple items). Held keys auto-release after 30s as a safety net, and on helper shutdown. Requires Accessibility permission.",
    tier: "interact",
    inputSchema: {
      key: z.string().describe('Key name, e.g. "shift", "a", "left".'),
      action: z.enum(["down", "up"]),
    },
    handler: async (args, ctx: ToolContext) => {
      const helper = getHelperClient(ctx.config.helperPath);
      return JSON.stringify(await keyHold(helper, args.key, args.action), null, 2);
    },
  });
}
