#!/usr/bin/env node
// TextEdit end-to-end verification: exercises process_start, window_get_active, ax_find,
// input_type (short + long/paste path), ax_snapshot/AXValue read-back, capture_window,
// window_move, window_close, and ax_invoke (dismissing the "Don't Save" sheet) against a real
// GUI app. Requires Accessibility + Screen Recording granted to whatever process runs this
// script (a Terminal/iTerm2/etc — check with `node dist/index.js doctor`).
//
// This is NOT part of `npm run smoke` / CI: it drives real UI and needs a logged-in GUI session
// plus TCC grants. It DETECTS missing permissions up front and exits with a clear message rather
// than hanging or flailing through a dozen confusing failures.

import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { withClient, toolResultText } from "./lib/mcpClient.mjs";

const POLL_INTERVAL_MS = 300;
const POLL_TIMEOUT_MS = 15_000;
const MARKER = `macctl-verify-${Date.now()}`;
const LONG_TEXT = `${MARKER}\n${"The quick brown fox jumps over the lazy dog. ".repeat(20)}`;

function log(msg) {
  console.log(msg);
}

function fatal(msg) {
  console.error(`\nverify-interactive: ${msg}`);
  process.exitCode = 1;
}

function parseJsonContent(result) {
  const text = toolResultText(result);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function call(client, name, args = {}, timeoutMs) {
  const result = await client.callTool(name, args, timeoutMs);
  if (result.isError) {
    const err = new Error(toolResultText(result));
    err.isToolError = true;
    err.errorCode = /\[([A-Z_]+)\]/.exec(toolResultText(result))?.[1];
    throw err;
  }
  return parseJsonContent(result);
}

async function poll(fn, { timeoutMs = POLL_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS, description }) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for: ${description}${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

async function checkPermissions(client) {
  const doctor = await client.callTool("system_doctor", {});
  const text = toolResultText(doctor);
  const accessibilityGranted = /- Accessibility: granted/.test(text);
  const screenRecordingGranted = /- Screen Recording: granted/.test(text);

  if (accessibilityGranted && screenRecordingGranted) {
    return { ok: true };
  }

  const missing = [];
  if (!accessibilityGranted) missing.push("Accessibility");
  if (!screenRecordingGranted) missing.push("Screen Recording");
  return { ok: false, missing, doctorText: text };
}

async function main() {
  log("macctl verify-interactive: TextEdit end-to-end check");
  log("======================================================\n");

  const tmpDir = mkdtempSync(path.join("/private/tmp", "macctl-verify-"));
  const docPath = path.join(tmpDir, "macctl-verify.txt");

  await withClient({ MACCTL_PROFILE: "full" }, async (client) => {
    log("Checking TCC permissions via system_doctor...");
    const perm = await checkPermissions(client);
    if (!perm.ok) {
      fatal(
        `missing permission(s): ${perm.missing.join(", ")}. Grant these first, then re-run this script.\n\n` +
          `${perm.doctorText}\n`,
      );
      return;
    }
    log("  Accessibility: granted");
    log("  Screen Recording: granted\n");

    let windowHandle;
    try {
      log(`Starting TextEdit with a fresh document (${docPath})...`);
      // Create the empty file first so `open` targets a real document instead of prompting.
      await call(client, "file_write", { path: docPath, content: "", mode: "create", confirm: true });
      await call(client, "process_start", { app: "TextEdit", path: docPath });

      log("Waiting for TextEdit to become the frontmost app...");
      const active = await poll(
        async () => {
          const info = await call(client, "window_get_active", {});
          return info.appName === "TextEdit" && info.window ? info : null;
        },
        { description: "TextEdit to become frontmost" },
      );
      windowHandle = active.window.windowHandle;
      log(`  Frontmost window: "${active.window.title}" (pid ${active.pid})\n`);

      log("Finding the AXTextArea via ax_find...");
      const found = await poll(
        async () => {
          const result = await call(client, "ax_find", { windowHandle, role: "AXTextArea", maxResults: 5 });
          return result.elements?.length > 0 ? result.elements[0] : null;
        },
        { description: "AXTextArea to appear in the accessibility tree" },
      );
      const elementHandle = found.ref;
      log(`  Found element: ${found.role} "${found.title || "(untitled)"}"\n`);

      log("Focusing the text area (AXPress) and typing a short marker via input_type...");
      await call(client, "ax_invoke", { elementHandle, action: "AXPress" });
      await call(client, "input_type", { text: `${MARKER}-short ` });

      log("Typing long text via the clipboard-paste path (input_type, >200 chars)...");
      await call(client, "input_type", { text: LONG_TEXT });

      log("Reading AXValue back via ax_snapshot and checking for the marker...");
      const findAxTextArea = (node) => {
        if (!node) return null;
        if (node.role === "AXTextArea") return node;
        for (const child of node.children ?? []) {
          const match = findAxTextArea(child);
          if (match) return match;
        }
        return null;
      };
      const readBack = await poll(
        async () => {
          const snap = await call(client, "ax_snapshot", { windowHandle, maxDepth: 25, maxNodes: 1000 });
          const node = findAxTextArea(snap.tree);
          return typeof node?.value === "string" && node.value.includes(MARKER) ? node : null;
        },
        { description: "AXValue read-back to contain the typed marker" },
      );
      log(`  PASS: marker found in AXValue read-back (${readBack.value.length} chars total).\n`);

      log("Capturing the window via capture_window...");
      const capture = await client.callTool("capture_window", { windowHandle });
      const imageBlock = capture.content?.find((b) => b.type === "image");
      if (capture.isError || !imageBlock || !imageBlock.data || imageBlock.data.length < 1000) {
        throw new Error(`capture_window did not return a non-trivial PNG (isError=${capture.isError}, bytes=${imageBlock?.data?.length ?? 0})`);
      }
      log(`  PASS: captured ${Buffer.from(imageBlock.data, "base64").length} bytes of PNG.\n`);

      log("Moving the window and verifying the new frame...");
      const target = { x: 80, y: 80, width: 640, height: 480 };
      const moveResult = await call(client, "window_move", { windowHandle, ...target });
      const frame = moveResult.frame;
      if (!frame || Math.abs(frame.x - target.x) > 5 || Math.abs(frame.y - target.y) > 5) {
        throw new Error(`window_move frame mismatch: requested ${JSON.stringify(target)}, got ${JSON.stringify(frame)}`);
      }
      log(`  PASS: window frame is now ${JSON.stringify(frame)}.\n`);

      log("Closing the window (unsaved changes -> save sheet expected)...");
      await call(client, "window_close", { windowHandle, confirm: true });

      log("Finding the save-sheet's Don't Save button via ax_find...");
      const sheetButton = await poll(
        async () => {
          const result = await call(client, "ax_find", { pid: active.pid, titleContains: "Don", role: "AXButton", maxResults: 10 });
          const match = result.elements?.find((e) => /don't save|delete/i.test(e.title ?? ""));
          if (match) return match;
          const anyButtons = await call(client, "ax_find", { pid: active.pid, role: "AXButton", maxResults: 20 });
          return anyButtons.elements?.find((e) => /don't save|delete/i.test(e.title ?? "")) ?? null;
        },
        { description: "save-sheet Don't Save / Delete button" },
      );
      log(`  Found sheet button: "${sheetButton.title}". Invoking AXPress...`);
      await call(client, "ax_invoke", { elementHandle: sheetButton.ref, action: "AXPress" });
      log("  PASS: dismissed save sheet without saving.\n");

      log("======================================================");
      log("verify-interactive: ALL CHECKS PASSED");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

main().catch((err) => {
  if (err?.isToolError) {
    fatal(`a tool call failed: ${err.message}`);
  } else {
    fatal(err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
});
