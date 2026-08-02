/** Thin wrapper over the helper's `input.*` RPC methods. No CLI fallback exists for this domain. */

import { HelperClient } from "./helper.js";

export type MouseButton = "left" | "right" | "middle";
export type ScrollUnit = "line" | "pixel";

export function moveMouse(helper: HelperClient, x: number, y: number): Promise<{ moved: boolean; location: { x: number; y: number } }> {
  return helper.request("input.moveMouse", { x, y });
}

export function click(
  helper: HelperClient,
  options: { x: number; y: number; button?: MouseButton; clickCount?: number },
): Promise<{ clicked: boolean; button: string; clickCount: number; location: { x: number; y: number } }> {
  return helper.request("input.click", options);
}

export function drag(
  helper: HelperClient,
  options: { fromX: number; fromY: number; toX: number; toY: number; button?: MouseButton; steps?: number; durationMs?: number },
): Promise<{ dragged: boolean; from: { x: number; y: number }; to: { x: number; y: number } }> {
  return helper.request("input.drag", options);
}

export function scroll(
  helper: HelperClient,
  options: { x?: number; y?: number; deltaX?: number; deltaY?: number; unit?: ScrollUnit },
): Promise<{ scrolled: boolean; deltaX: number; deltaY: number; unit: string }> {
  return helper.request("input.scroll", options);
}

export function typeText(helper: HelperClient, text: string): Promise<{ typed: boolean; length: number; method: string }> {
  return helper.request("input.type", { text });
}

export function pressKeys(helper: HelperClient, keys: string): Promise<{ pressed: boolean; keys: string }> {
  return helper.request("input.pressKeys", { keys });
}

export function keyHold(
  helper: HelperClient,
  key: string,
  action: "down" | "up",
): Promise<{ key: string; action: string }> {
  return helper.request("input.keyHold", { key, action });
}
