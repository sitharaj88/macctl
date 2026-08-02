/**
 * CLI degraded-mode fallbacks, used when the native helper is unreachable (HELPER_UNAVAILABLE)
 * so observe-tier screen tools keep working even without the helper process. Interact-tier
 * window/input/accessibility tools have no CLI equivalent and simply surface HELPER_UNAVAILABLE.
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { McpToolError } from "../security/errors.js";

const execFileAsync = promisify(execFile);
const SCREENCAPTURE_BIN = "/usr/sbin/screencapture";
const FALLBACK_TIMEOUT_MS = 15_000;

export interface FallbackCaptureResult {
  imageBase64: string;
  format: "png";
}

async function runScreencapture(args: string[]): Promise<FallbackCaptureResult> {
  const tmpFile = path.join(os.tmpdir(), `macctl-capture-${randomUUID()}.png`);
  try {
    await execFileAsync(SCREENCAPTURE_BIN, [...args, tmpFile], { timeout: FALLBACK_TIMEOUT_MS });
    const buf = await fs.readFile(tmpFile);
    if (buf.length === 0) {
      throw McpToolError.internal("screencapture produced an empty file (capture was likely cancelled or denied).");
    }
    return { imageBase64: buf.toString("base64"), format: "png" };
  } catch (err) {
    if (err instanceof McpToolError) throw err;
    throw McpToolError.internal(`screencapture fallback failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
  }
}

/** `screencapture -x -D <n>` — full-display capture, 1-based display index. */
export function fallbackCaptureDisplay(displayIndex = 1): Promise<FallbackCaptureResult> {
  return runScreencapture(["-x", "-D", String(displayIndex)]);
}

/** `screencapture -x -R x,y,w,h` — region capture in global screen points. */
export function fallbackCaptureRegion(x: number, y: number, width: number, height: number): Promise<FallbackCaptureResult> {
  return runScreencapture(["-x", "-R", `${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}`]);
}

/** `screencapture -x -o -l <windowid>` — single window capture, no drop shadow. */
export function fallbackCaptureWindow(windowId: number): Promise<FallbackCaptureResult> {
  return runScreencapture(["-x", "-o", "-l", String(windowId)]);
}
