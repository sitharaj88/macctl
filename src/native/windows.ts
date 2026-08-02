/** Thin wrapper over the helper's `window.*` RPC methods. No CLI fallback exists for this domain. */

import { HelperClient } from "./helper.js";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowInfo {
  windowId: number;
  pid: number;
  appName: string;
  bundleId: string | null;
  title: string;
  frame: Rect;
  layer: number;
  isOnScreen: boolean;
  minimized: boolean;
  hasAccessibleRef: boolean;
}

export interface ActiveWindowInfo {
  pid: number;
  appName: string;
  bundleId: string | null;
  window: WindowInfo | null;
}

export interface ScreenInfo {
  displayId: number;
  frame: Rect;
  visibleFrame: Rect;
  backingScaleFactor: number;
  name: string;
  isMain: boolean;
}

export interface DesktopInfo {
  screens: ScreenInfo[];
  appearance: "light" | "dark";
  cursor: { x: number; y: number };
}

export type WindowState = "minimize" | "restore" | "maximize" | "fullscreen" | "hide" | "show";

export async function listWindows(helper: HelperClient): Promise<WindowInfo[]> {
  const result = await helper.request<{ windows: WindowInfo[] }>("window.list");
  return result.windows;
}

export function getActiveWindow(helper: HelperClient): Promise<ActiveWindowInfo> {
  return helper.request<ActiveWindowInfo>("window.getActive");
}

export function getDesktopInfo(helper: HelperClient): Promise<DesktopInfo> {
  return helper.request<DesktopInfo>("window.getDesktopInfo");
}

export function focusWindow(helper: HelperClient, pid: number, windowId: number): Promise<{ focused: boolean }> {
  return helper.request("window.focus", { pid, windowId });
}

export function setWindowState(
  helper: HelperClient,
  pid: number,
  windowId: number,
  state: WindowState,
): Promise<{ state: string; minimized: boolean; frame: Rect | null }> {
  return helper.request("window.setState", { pid, windowId, state });
}

export function moveWindow(
  helper: HelperClient,
  pid: number,
  windowId: number,
  geometry: { x?: number; y?: number; width?: number; height?: number },
): Promise<{ requested: Record<string, number | null>; frame: Rect | null }> {
  return helper.request("window.move", { pid, windowId, ...geometry });
}

export function closeWindow(
  helper: HelperClient,
  pid: number,
  windowId: number,
): Promise<{ closed: boolean; verifiedClosed: boolean }> {
  return helper.request("window.close", { pid, windowId });
}
