/**
 * Thin wrapper over the helper's `clipboard.*` RPC methods (NSPasteboard), with a `pbcopy`/`pbpaste`
 * CLI fallback for plain text when the helper is unavailable. File-reference writes have no CLI
 * fallback and surface HELPER_UNAVAILABLE.
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { McpToolError } from "../security/errors.js";
import { HelperClient } from "./helper.js";

const execFileAsync = promisify(execFile);

export interface ClipboardReadResult {
  text: string | null;
  hasText: boolean;
  hasFiles: boolean;
  fileURLs: string[];
  hasImage: boolean;
  degraded?: boolean;
}

export interface ClipboardWriteResult {
  written: boolean;
  kind: "text" | "files";
  degraded?: boolean;
}

function isHelperUnavailable(err: unknown): boolean {
  return err instanceof McpToolError && err.code === "HELPER_UNAVAILABLE";
}

export async function readClipboard(helper: HelperClient): Promise<ClipboardReadResult> {
  try {
    return await helper.request<ClipboardReadResult>("clipboard.read");
  } catch (err) {
    if (!isHelperUnavailable(err)) throw err;
    const text = await fallbackPbpaste();
    return { text, hasText: text !== null && text.length > 0, hasFiles: false, fileURLs: [], hasImage: false, degraded: true };
  }
}

export async function writeClipboard(
  helper: HelperClient,
  options: { text?: string; filePaths?: string[] },
): Promise<ClipboardWriteResult> {
  try {
    return await helper.request<ClipboardWriteResult>("clipboard.write", options);
  } catch (err) {
    if (!isHelperUnavailable(err)) throw err;
    if (options.filePaths && options.filePaths.length > 0) {
      throw McpToolError.helperUnavailable(
        "Writing file references to the clipboard requires the native helper (the pbcopy fallback only supports text).",
      );
    }
    await fallbackPbcopy(options.text ?? "");
    return { written: true, kind: "text", degraded: true };
  }
}

async function fallbackPbpaste(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/pbpaste", [], { timeout: 5000, maxBuffer: 10 * 1024 * 1024 });
    return stdout;
  } catch {
    // pbpaste exits non-zero on an empty/non-text clipboard rather than printing empty output.
    return null;
  }
}

function fallbackPbcopy(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`pbcopy exited with code ${code}`))));
    child.stdin.end(text);
  });
}
