/** Thin wrapper over the helper's `capture.*` RPC methods, with `screencapture` CLI fallback. */

import { McpToolError } from "../security/errors.js";
import { HelperClient } from "./helper.js";
import { fallbackCaptureDisplay, fallbackCaptureRegion, fallbackCaptureWindow } from "./fallbacks.js";

export interface MonitorInfo {
  id: number;
  name: string;
  frame: { x: number; y: number; width: number; height: number };
  visibleFrame: { x: number; y: number; width: number; height: number };
  backingScaleFactor: number;
  isMain: boolean;
}

export interface CapturableWindowInfo {
  windowId: number;
  title: string;
  frame: { x: number; y: number; width: number; height: number };
  layer: number;
  pid: number;
  appName: string;
  bundleId: string;
}

export interface CaptureImageResult {
  imageBase64: string;
  format: "png";
  width: number;
  height: number;
  scale: number;
  degraded?: boolean;
}

function isHelperUnavailable(err: unknown): boolean {
  return err instanceof McpToolError && err.code === "HELPER_UNAVAILABLE";
}

export async function listMonitors(helper: HelperClient): Promise<MonitorInfo[]> {
  const result = await helper.request<{ monitors: MonitorInfo[] }>("capture.listMonitors");
  return result.monitors;
}

export async function listCapturableWindows(helper: HelperClient): Promise<CapturableWindowInfo[]> {
  const result = await helper.request<{ windows: CapturableWindowInfo[] }>("capture.listWindows");
  return result.windows;
}

export async function captureDisplay(
  helper: HelperClient,
  options: { displayId?: number; maxWidth?: number },
): Promise<CaptureImageResult> {
  try {
    return await helper.request<CaptureImageResult>("capture.screenshot", {
      displayId: options.displayId,
      maxWidth: options.maxWidth ?? 0,
    });
  } catch (err) {
    if (!isHelperUnavailable(err)) throw err;
    const fallback = await fallbackCaptureDisplay(1);
    return { imageBase64: fallback.imageBase64, format: fallback.format, width: 0, height: 0, scale: 0, degraded: true };
  }
}

export async function captureRegion(
  helper: HelperClient,
  options: { x: number; y: number; width: number; height: number; maxWidth?: number },
): Promise<CaptureImageResult> {
  try {
    return await helper.request<CaptureImageResult>("capture.region", {
      x: options.x,
      y: options.y,
      width: options.width,
      height: options.height,
      maxWidth: options.maxWidth ?? 0,
    });
  } catch (err) {
    if (!isHelperUnavailable(err)) throw err;
    const fallback = await fallbackCaptureRegion(options.x, options.y, options.width, options.height);
    return { imageBase64: fallback.imageBase64, format: fallback.format, width: 0, height: 0, scale: 0, degraded: true };
  }
}

export async function captureWindow(
  helper: HelperClient,
  options: { windowId: number; maxWidth?: number },
): Promise<CaptureImageResult> {
  try {
    return await helper.request<CaptureImageResult>("capture.window", {
      windowId: options.windowId,
      maxWidth: options.maxWidth ?? 0,
    });
  } catch (err) {
    if (!isHelperUnavailable(err)) throw err;
    const fallback = await fallbackCaptureWindow(options.windowId);
    return { imageBase64: fallback.imageBase64, format: fallback.format, width: 0, height: 0, scale: 0, degraded: true };
  }
}
