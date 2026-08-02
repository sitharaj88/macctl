#!/usr/bin/env node
// Smoke test: spawns `node dist/index.js`, speaks MCP JSON-RPC over stdio (via scripts/lib/mcpClient.mjs),
// and asserts:
//   1. tools/list under each of the three profiles (readonly/standard/full) returns exactly the
//      expected tool set (see EXPECTED_TOOLS below — the single source of truth, kept in sync
//      with src/server/createServer.ts + each tool's `tier`).
//   2. system_doctor is present in every profile.
//   3. Every TCC-free observe-tier tool succeeds when called for real, under whatever profile is
//      currently active (MACCTL_PROFILE from the environment, default "standard" — this is what
//      makes `MACCTL_PROFILE=readonly npm run smoke` exercise the reduced tool set end-to-end).
//   4. `--full`: also calls TCC-dependent tools (capture, window_list, clipboard_read, ax_snapshot)
//      against a profile=full server, treating a PERMISSION_MISSING error as a reported SKIP
//      rather than a failure (this dev machine has no TCC grants pre-authorized).
//
// Exits non-zero on any FAIL. Never hangs: every request has a per-call timeout, and each spawned
// server is torn down (SIGTERM, then SIGKILL after a short grace period) before the next spawn.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isPermissionMissing, toolResultText, withClient } from "./lib/mcpClient.mjs";

const FULL_MODE = process.argv.includes("--full");

// --- Single source of truth for the tool surface: name -> tier. ------------------------------
// Mirrors src/server/createServer.ts's registrations + each tool's `tier` field. Update this
// alongside any tool addition/removal/tier change.
const EXPECTED_TOOLS = {
  // observe
  system_doctor: "observe",
  list_monitors: "observe",
  capture: "observe",
  capture_region: "observe",
  capture_window: "observe",
  list_capturable_windows: "observe",
  window_list: "observe",
  window_get_active: "observe",
  window_get_desktop_info: "observe",
  ax_snapshot: "observe",
  ax_find: "observe",
  system_info: "observe",
  list_services: "observe",
  list_installed_apps: "observe",
  process_list: "observe",
  file_known_folders: "observe",
  file_list: "observe",
  file_read: "observe",
  file_search: "observe",
  // interact
  window_focus: "interact",
  window_set_state: "interact",
  window_move: "interact",
  window_close: "interact",
  input_move_mouse: "interact",
  input_click: "interact",
  input_drag: "interact",
  input_scroll: "interact",
  input_type: "interact",
  input_press_keys: "interact",
  input_key_hold: "interact",
  ax_invoke: "interact",
  ax_set_value: "interact",
  clipboard_read: "interact",
  clipboard_write: "interact",
  // filesystem
  file_write: "filesystem",
  file_manage: "filesystem",
  // manage
  control_service: "manage",
  notify: "manage",
  process_start: "manage",
  process_kill: "manage",
  // shell
  shell_run: "shell",
};

const PROFILE_TIERS = {
  readonly: ["observe"],
  standard: ["observe", "interact", "filesystem"],
  full: ["observe", "interact", "filesystem", "manage", "shell"],
};

function expectedNamesForProfile(profile) {
  const tiers = new Set(PROFILE_TIERS[profile]);
  return Object.entries(EXPECTED_TOOLS)
    .filter(([, tier]) => tiers.has(tier))
    .map(([name]) => name)
    .sort();
}

// --- Test bookkeeping ----------------------------------------------------------------------

const results = { pass: 0, fail: 0, skip: 0 };
const failures = [];

function pass(label) {
  results.pass += 1;
  console.log(`  PASS  ${label}`);
}

function fail(label, detail) {
  results.fail += 1;
  failures.push(label);
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
}

function skip(label, detail) {
  results.skip += 1;
  console.log(`  SKIP  ${label}${detail ? ` — ${detail}` : ""}`);
}

async function assertToolListMatches(profile) {
  await withClient({ MACCTL_PROFILE: profile }, async (client) => {
    const tools = await client.listTools();
    const actualNames = tools.map((t) => t.name).sort();
    const expectedNames = expectedNamesForProfile(profile);

    if (actualNames.length === expectedNames.length && actualNames.every((n, i) => n === expectedNames[i])) {
      pass(`tools/list under MACCTL_PROFILE=${profile}: ${actualNames.length} tools match expected set`);
    } else {
      const missing = expectedNames.filter((n) => !actualNames.includes(n));
      const extra = actualNames.filter((n) => !expectedNames.includes(n));
      fail(
        `tools/list under MACCTL_PROFILE=${profile}`,
        `expected ${expectedNames.length}, got ${actualNames.length}` +
          (missing.length ? `; missing: ${missing.join(", ")}` : "") +
          (extra.length ? `; unexpected: ${extra.join(", ")}` : ""),
      );
    }

    if (actualNames.includes("system_doctor")) {
      pass(`system_doctor present under MACCTL_PROFILE=${profile}`);
    } else {
      fail(`system_doctor present under MACCTL_PROFILE=${profile}`, "not found in tools/list");
    }
  });
}

async function callAndCheck(client, label, name, args) {
  try {
    const result = await client.callTool(name, args);
    if (result.isError) {
      if (isPermissionMissing(result)) {
        skip(label, "PERMISSION_MISSING (expected on a dev machine without TCC grants)");
      } else {
        fail(label, toolResultText(result));
      }
    } else {
      pass(label);
    }
  } catch (err) {
    fail(label, err instanceof Error ? err.message : String(err));
  }
}

async function main() {
  console.log(`macctl smoke${FULL_MODE ? " --full" : ""}`);
  console.log("=========================================\n");

  console.log("Tool surface (tools/list per profile):");
  for (const profile of ["readonly", "standard", "full"]) {
    await assertToolListMatches(profile);
  }
  console.log("");

  const activeProfile = process.env.MACCTL_PROFILE ?? "standard";
  console.log(`Observe-tier tool calls (active profile: ${activeProfile}):`);

  const scratchDir = mkdtempSync(path.join("/private/tmp", "macctl-smoke-"));
  writeFileSync(path.join(scratchDir, "hello.txt"), "macctl smoke test file\n", "utf8");

  try {
    await withClient({}, async (client) => {
      await callAndCheck(client, "system_info", "system_info", {});
      await callAndCheck(client, "file_known_folders", "file_known_folders", {});
      await callAndCheck(client, "list_monitors", "list_monitors", {});
      await callAndCheck(client, "system_doctor", "system_doctor", {});
      await callAndCheck(client, "process_list", "process_list", { limit: 20 });
      await callAndCheck(client, "file_list", "file_list", { path: scratchDir });
      await callAndCheck(client, "list_installed_apps", "list_installed_apps", {});
      await callAndCheck(client, "list_services", "list_services", {});
    });
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
  console.log("");

  if (FULL_MODE) {
    console.log("TCC-dependent tool calls (--full, profile=full; PERMISSION_MISSING is a reported skip):");
    await withClient({ MACCTL_PROFILE: "full" }, async (client) => {
      await callAndCheck(client, "capture", "capture", {});
      await callAndCheck(client, "window_list", "window_list", {});
      await callAndCheck(client, "clipboard_read", "clipboard_read", {});
      await callAndCheck(client, "ax_snapshot", "ax_snapshot", { pid: process.pid });
    });
    console.log("");
  }

  console.log("=========================================");
  console.log(`Result: ${results.pass} passed, ${results.fail} failed, ${results.skip} skipped`);
  if (results.fail > 0) {
    console.log(`Failures: ${failures.join(", ")}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("macctl smoke: fatal error:", err instanceof Error ? err.stack ?? err.message : err);
  process.exitCode = 1;
});
