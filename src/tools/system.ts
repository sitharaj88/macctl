import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import si from "systeminformation";
import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { McpToolError } from "../security/errors.js";
import { assertPathAllowed } from "./pathGuard.js";

const execFileAsync = promisify(execFile);

async function safe<T>(promise: Promise<T>): Promise<T | { error: string }> {
  try {
    return await promise;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function runCommand(bin: string, args: string[], timeoutMs = 8000): Promise<string> {
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch {
    return "";
  }
}

function parseColonLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

// ---------------------------------------------------------------------------
// system_info
// ---------------------------------------------------------------------------

export function createSystemInfoTool() {
  return defineTool({
    name: "system_info",
    title: "System Info",
    description:
      "Report CPU, memory, disk, network, battery, and graphics info (via `systeminformation`), plus macOS version " +
      "(`sw_vers`), raw hardware sysctls, and the hardware model (`system_profiler SPHardwareDataType`). No permission required.",
    tier: "observe",
    inputSchema: {},
    handler: async () => {
      const [cpu, cpuCurrentSpeed, mem, disks, network, battery, graphics, osInfo, swVersRaw, sysctlRaw, hwProfileRaw] = await Promise.all([
        safe(si.cpu()),
        safe(si.cpuCurrentSpeed()),
        safe(si.mem()),
        safe(si.fsSize()),
        safe(si.networkInterfaces()),
        safe(si.battery()),
        safe(si.graphics()),
        safe(si.osInfo()),
        runCommand("/usr/bin/sw_vers", []),
        runCommand("/usr/sbin/sysctl", ["hw.memsize", "machdep.cpu.brand_string", "hw.ncpu", "hw.physicalcpu", "hw.model"]),
        runCommand("/usr/sbin/system_profiler", ["-json", "SPHardwareDataType"]),
      ]);

      let hardwareModel: unknown = null;
      try {
        const parsed = JSON.parse(hwProfileRaw) as { SPHardwareDataType?: unknown[] };
        hardwareModel = parsed.SPHardwareDataType?.[0] ?? null;
      } catch {
        hardwareModel = null;
      }

      return JSON.stringify(
        {
          cpu,
          cpuCurrentSpeed,
          memory: mem,
          disks,
          network,
          battery,
          graphics,
          os: osInfo,
          swVers: parseColonLines(swVersRaw),
          sysctl: parseColonLines(sysctlRaw),
          hardwareModel,
        },
        null,
        2,
      );
    },
  });
}

// ---------------------------------------------------------------------------
// list_services
// ---------------------------------------------------------------------------

interface ServiceInfo {
  label: string;
  pid: number | null;
  lastExitStatus: number | null;
  domain: "user" | "global" | "system" | "unknown";
  plistPath: string | null;
  loaded: boolean;
}

async function parseLaunchctlList(): Promise<Map<string, { pid: number | null; status: number | null }>> {
  const stdout = await runCommand("/bin/launchctl", ["list"], 10_000);
  const map = new Map<string, { pid: number | null; status: number | null }>();
  const lines = stdout.split("\n").slice(1); // header: PID\tStatus\tLabel
  for (const line of lines) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [pidStr, statusStr, label] = parts;
    if (!label) continue;
    map.set(label, {
      pid: pidStr === "-" || pidStr === undefined ? null : Number(pidStr),
      status: statusStr === "-" || statusStr === undefined ? null : Number(statusStr),
    });
  }
  return map;
}

async function enumeratePlists(dir: string, domain: ServiceInfo["domain"]): Promise<Array<{ label: string; path: string; domain: ServiceInfo["domain"] }>> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.endsWith(".plist"))
    .map((entry) => ({ label: entry.replace(/\.plist$/, ""), path: path.join(dir, entry), domain }));
}

export function createListServicesTool() {
  return defineTool({
    name: "list_services",
    title: "List Services",
    description:
      "List launchd services: running processes (`launchctl list`) joined with installed LaunchAgents/LaunchDaemons " +
      "plists under ~/Library/LaunchAgents, /Library/LaunchAgents, and /Library/LaunchDaemons. No permission required.",
    tier: "observe",
    inputSchema: {
      includeSystem: z.boolean().optional().describe("Also scan /System/Library/Launch{Agents,Daemons} (very large). Defaults to false."),
    },
    handler: async (args) => {
      const home = os.homedir();
      const [running, userAgents, globalAgents, systemDaemons] = await Promise.all([
        parseLaunchctlList(),
        enumeratePlists(path.join(home, "Library", "LaunchAgents"), "user"),
        enumeratePlists("/Library/LaunchAgents", "global"),
        enumeratePlists("/Library/LaunchDaemons", "global"),
      ]);

      let systemPlists: Array<{ label: string; path: string; domain: ServiceInfo["domain"] }> = [];
      if (args.includeSystem) {
        const [sysAgents, sysDaemons] = await Promise.all([
          enumeratePlists("/System/Library/LaunchAgents", "system"),
          enumeratePlists("/System/Library/LaunchDaemons", "system"),
        ]);
        systemPlists = [...sysAgents, ...sysDaemons];
      }

      const byLabel = new Map<string, ServiceInfo>();
      for (const p of [...userAgents, ...globalAgents, ...systemDaemons, ...systemPlists]) {
        byLabel.set(p.label, { label: p.label, pid: null, lastExitStatus: null, domain: p.domain, plistPath: p.path, loaded: false });
      }
      for (const [label, info] of running) {
        const existing = byLabel.get(label);
        if (existing) {
          existing.pid = info.pid;
          existing.lastExitStatus = info.status;
          existing.loaded = true;
        } else {
          byLabel.set(label, { label, pid: info.pid, lastExitStatus: info.status, domain: "unknown", plistPath: null, loaded: true });
        }
      }

      const services = [...byLabel.values()].sort((a, b) => a.label.localeCompare(b.label));
      return JSON.stringify({ count: services.length, services }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// control_service
// ---------------------------------------------------------------------------

async function locatePlist(label: string): Promise<{ path: string; kind: "agent" | "daemon" } | null> {
  const home = os.homedir();
  const candidates: Array<{ dir: string; kind: "agent" | "daemon" }> = [
    { dir: path.join(home, "Library", "LaunchAgents"), kind: "agent" },
    { dir: "/Library/LaunchAgents", kind: "agent" },
    { dir: "/Library/LaunchDaemons", kind: "daemon" },
  ];
  for (const candidate of candidates) {
    const candidatePath = path.join(candidate.dir, `${label}.plist`);
    try {
      await fs.promises.access(candidatePath);
      return { path: candidatePath, kind: candidate.kind };
    } catch {
      continue;
    }
  }
  return null;
}

export function createControlServiceTool() {
  return defineTool({
    name: "control_service",
    title: "Control Service",
    description:
      "Restart, stop, start, enable, or disable a launchd LaunchAgent via `launchctl` in the current user's GUI domain " +
      "(gui/$UID). LaunchDaemons (system domain) require root and are refused with PRIVILEGE_REQUIRED rather than " +
      "silently invoking sudo. Destructive.",
    tier: "manage",
    destructive: true,
    inputSchema: {
      label: z.string().describe('The service\'s launchd Label, e.g. "com.apple.progressd" (see list_services).'),
      action: z.enum(["restart", "stop", "start", "enable", "disable"]),
      plistPath: z.string().optional().describe("Path to the .plist; needed for 'start' if it can't be found under known LaunchAgents directories."),
    },
    handler: async (args) => {
      const located = args.plistPath
        ? { path: args.plistPath, kind: (args.plistPath.includes("LaunchDaemons") ? "daemon" : "agent") as "agent" | "daemon" }
        : await locatePlist(args.label);

      if (located?.kind === "daemon") {
        throw McpToolError.privilegeRequired(`Controlling LaunchDaemon "${args.label}" (system domain)`);
      }

      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const domainTarget = `gui/${uid}`;
      const serviceTarget = `${domainTarget}/${args.label}`;

      let cmd: string[];
      switch (args.action) {
        case "restart":
          cmd = ["kickstart", "-k", serviceTarget];
          break;
        case "stop":
          cmd = ["bootout", serviceTarget];
          break;
        case "start":
          if (!located) {
            throw McpToolError.invalidArgument(
              `Could not locate a plist for label "${args.label}" under known LaunchAgents directories; pass plistPath explicitly.`,
            );
          }
          cmd = ["bootstrap", domainTarget, located.path];
          break;
        case "enable":
          cmd = ["enable", serviceTarget];
          break;
        case "disable":
          cmd = ["disable", serviceTarget];
          break;
      }

      try {
        const { stdout, stderr } = await execFileAsync("/bin/launchctl", cmd, { timeout: 15_000 });
        return JSON.stringify(
          { label: args.label, action: args.action, command: `launchctl ${cmd.join(" ")}`, stdout: stdout.trim(), stderr: stderr.trim() },
          null,
          2,
        );
      } catch (err) {
        const e = err as { stderr?: string; message: string };
        if (e.stderr && /Operation not permitted|Permission denied|Bootstrap failed: 5/i.test(e.stderr)) {
          throw McpToolError.privilegeRequired(`launchctl ${args.action} on "${args.label}"`);
        }
        throw McpToolError.internal(`launchctl ${args.action} failed: ${(e.stderr ?? e.message).trim()}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// list_installed_apps
// ---------------------------------------------------------------------------

interface AppInfo {
  name: string;
  bundleId: string | null;
  version: string | null;
  path: string;
}

async function readAppInfo(bundlePath: string): Promise<AppInfo> {
  const infoPlist = path.join(bundlePath, "Contents", "Info.plist");
  try {
    // `-o -` sends the converted JSON to stdout without touching the original plist file.
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-convert", "json", "-o", "-", infoPlist], { timeout: 5000 });
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    return {
      name: (parsed["CFBundleName"] as string) ?? (parsed["CFBundleDisplayName"] as string) ?? path.basename(bundlePath, ".app"),
      bundleId: (parsed["CFBundleIdentifier"] as string) ?? null,
      version: (parsed["CFBundleShortVersionString"] as string) ?? null,
      path: bundlePath,
    };
  } catch {
    return { name: path.basename(bundlePath, ".app"), bundleId: null, version: null, path: bundlePath };
  }
}

function appSearchDirs(): string[] {
  return ["/Applications", path.join(os.homedir(), "Applications"), "/System/Applications"].filter((d) => fs.existsSync(d));
}

async function mdfindApps(): Promise<string[]> {
  const found = new Set<string>();
  for (const dir of appSearchDirs()) {
    try {
      const { stdout } = await execFileAsync(
        "/usr/bin/mdfind",
        ["-onlyin", dir, "kMDItemContentTypeTree == 'com.apple.application-bundle'"],
        { timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
      );
      for (const line of stdout.split("\n")) {
        if (line.trim()) found.add(line.trim());
      }
    } catch {
      // mdfind unavailable or indexing disabled for this volume — dirScanApps below covers it.
    }
  }
  return [...found];
}

async function dirScanApps(): Promise<string[]> {
  const results: string[] = [];
  for (const dir of ["/Applications", path.join(os.homedir(), "Applications")].filter((d) => fs.existsSync(d))) {
    let entries: string[] = [];
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith(".app")) results.push(path.join(dir, entry));
    }
  }
  return results;
}

export function createListInstalledAppsTool() {
  return defineTool({
    name: "list_installed_apps",
    title: "List Installed Apps",
    description:
      "List installed applications: name, bundle id, version, path. Fast path: `mdfind` app-bundle query + Info.plist " +
      "(falls back to a plain directory scan of /Applications if mdfind returns nothing). thorough:true instead uses " +
      "`system_profiler SPApplicationsDataType` (slower, includes code-signing/obtained-from info). No permission required.",
    tier: "observe",
    inputSchema: {
      thorough: z.boolean().optional().describe("Use system_profiler for a fuller (slower) inventory. Defaults to false."),
    },
    handler: async (args) => {
      if (args.thorough) {
        try {
          const stdout = await runCommand("/usr/sbin/system_profiler", ["-json", "SPApplicationsDataType"], 30_000);
          const parsed = JSON.parse(stdout) as { SPApplicationsDataType?: unknown[] };
          const apps = parsed.SPApplicationsDataType ?? [];
          return JSON.stringify({ source: "system_profiler", count: apps.length, apps }, null, 2);
        } catch {
          // fall through to the fast path below
        }
      }

      let bundlePaths = await mdfindApps();
      let source = "mdfind";
      if (bundlePaths.length === 0) {
        bundlePaths = await dirScanApps();
        source = "dirscan";
      }
      const apps = (await Promise.all(bundlePaths.map(readAppInfo))).sort((a, b) => a.name.localeCompare(b.name));
      return JSON.stringify({ source, count: apps.length, apps }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// notify
// ---------------------------------------------------------------------------

// Values come from `on run argv` items, never string-interpolated into the script source itself —
// this is the safe way to pass arbitrary (including quote-containing) text to osascript.
const NOTIFY_SCRIPT = `on run argv
  set theTitle to item 1 of argv
  set theText to item 2 of argv
  set theSubtitle to item 3 of argv
  if theSubtitle is "" then
    display notification theText with title theTitle
  else
    display notification theText with title theTitle subtitle theSubtitle
  end if
end run`;

export function createNotifyTool() {
  return defineTool({
    name: "notify",
    title: "Show Notification",
    description:
      "Show a macOS notification banner via `osascript display notification`. Title/message/subtitle are passed as " +
      "`on run argv` arguments (never interpolated into the AppleScript source), so arbitrary text is safe. May " +
      "require Notifications permission for the responsible app in System Settings on some macOS versions.",
    tier: "manage",
    inputSchema: {
      title: z.string().min(1),
      message: z.string().min(1),
      subtitle: z.string().optional(),
    },
    handler: async (args) => {
      try {
        await execFileAsync("/usr/bin/osascript", ["-e", NOTIFY_SCRIPT, args.title, args.message, args.subtitle ?? ""], { timeout: 10_000 });
      } catch (err) {
        throw McpToolError.internal(`osascript display notification failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return JSON.stringify({ shown: true, title: args.title, message: args.message, subtitle: args.subtitle ?? null }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// process_list
// ---------------------------------------------------------------------------

interface ProcessInfo {
  pid: number;
  ppid: number;
  cpu: number;
  mem: number;
  rss: number;
  elapsed: string;
  command: string;
}

type SiProcess = Awaited<ReturnType<typeof si.processes>>["list"][number];

async function psSnapshot(): Promise<ProcessInfo[]> {
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid,ppid,pcpu,pmem,rss,etime,comm"], { timeout: 10_000, maxBuffer: 20 * 1024 * 1024 });
  const lines = stdout.split("\n").slice(1);
  const results: ProcessInfo[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const [, pid, ppid, cpu, mem, rss, elapsed, command] = match as unknown as [string, string, string, string, string, string, string, string];
    results.push({ pid: Number(pid), ppid: Number(ppid), cpu: Number(cpu), mem: Number(mem), rss: Number(rss), elapsed, command });
  }
  return results;
}

export function createProcessListTool() {
  return defineTool({
    name: "process_list",
    title: "List Processes",
    description:
      "List running processes (pid, ppid, cpu%, mem%, rss KB, elapsed time, command) via `ps`. Set enrich:true to " +
      "additionally cross-reference systeminformation.processes() for user/state/started/path — slower. No permission required.",
    tier: "observe",
    inputSchema: {
      enrich: z.boolean().optional().describe("Cross-reference systeminformation.processes(). Defaults to false."),
      filter: z.string().optional().describe("Case-insensitive substring filter against the command string."),
      limit: z.number().int().positive().max(5000).optional().describe("Cap the number of returned processes. Defaults to 500."),
    },
    handler: async (args) => {
      let processes = await psSnapshot();
      if (args.filter) {
        const needle = args.filter.toLowerCase();
        processes = processes.filter((p) => p.command.toLowerCase().includes(needle));
      }
      const total = processes.length;

      let enrichedMap: Map<number, SiProcess> | undefined;
      if (args.enrich) {
        try {
          const siProcesses = await si.processes();
          enrichedMap = new Map(siProcesses.list.map((p) => [p.pid, p]));
        } catch {
          // best-effort enrichment only
        }
      }

      const limit = args.limit ?? 500;
      const limited = processes.slice(0, limit).map((p) => {
        const extra = enrichedMap?.get(p.pid);
        return extra ? { ...p, user: extra.user, state: extra.state, started: extra.started, execPath: extra.path } : p;
      });

      return JSON.stringify({ count: limited.length, total, processes: limited }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// process_start
// ---------------------------------------------------------------------------

export function createProcessStartTool() {
  return defineTool({
    name: "process_start",
    title: "Start Process",
    description:
      "Launch an application (via `open -a <name>` or `open -b <bundleId>`, optionally opening a document/URL `path` " +
      "and/or passing `args` through via `open --args`), or spawn a bare `executable` detached from macctl. Provide " +
      "exactly one launch target: app, bundleId, path (alone, for the OS-default handler), or executable.",
    tier: "manage",
    inputSchema: {
      app: z.string().optional().describe('Application name, e.g. "TextEdit", launched via `open -a`.'),
      bundleId: z.string().optional().describe('Bundle identifier, e.g. "com.apple.TextEdit", launched via `open -b`.'),
      path: z.string().optional().describe("A document/file/URL to open (with app/bundleId if given, else the OS default handler)."),
      executable: z.string().optional().describe("Path to a bare executable to spawn directly (bypassing `open`), detached from macctl."),
      args: z.array(z.string()).optional().describe("Extra arguments: passed via `open --args` for app launches, or as argv for `executable`."),
      newInstance: z.boolean().optional().describe("For app launches, pass `open -n` to start a new instance even if one is already running."),
    },
    handler: async (args, ctx: ToolContext) => {
      if (args.executable) {
        const resolvedExecutable = assertPathAllowed(ctx, args.executable);
        let child;
        try {
          child = spawn(resolvedExecutable, args.args ?? [], { detached: true, stdio: "ignore" });
        } catch (err) {
          throw McpToolError.internal(`Failed to spawn "${args.executable}": ${err instanceof Error ? err.message : String(err)}`);
        }
        child.unref();
        return JSON.stringify({ started: true, mode: "executable", executable: resolvedExecutable, pid: child.pid ?? null }, null, 2);
      }

      if (!args.app && !args.bundleId && !args.path) {
        throw McpToolError.invalidArgument("Provide at least one of app, bundleId, path, or executable.");
      }

      const openArgs: string[] = [];
      if (args.newInstance) openArgs.push("-n");
      if (args.bundleId) openArgs.push("-b", args.bundleId);
      if (args.app) openArgs.push("-a", args.app);
      if (args.path) {
        const resolvedPath = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(args.path) ? args.path : assertPathAllowed(ctx, args.path);
        openArgs.push(resolvedPath);
      }
      if (args.args && args.args.length > 0) openArgs.push("--args", ...args.args);

      try {
        await execFileAsync("/usr/bin/open", openArgs, { timeout: 15_000 });
      } catch (err) {
        throw McpToolError.internal(`open failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return JSON.stringify({ started: true, mode: "open", command: `open ${openArgs.join(" ")}` }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// process_kill
// ---------------------------------------------------------------------------

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Poll isAlive(pid) every 50ms until it's false or `budgetMs` elapses. Returns the final liveness. */
async function waitForExit(pid: number, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return isAlive(pid);
}

// Non-force calls still poll briefly after SIGTERM (rather than checking liveness in the same
// tick) so the `killed` field reflects reality for processes that exit promptly — most well-behaved
// ones do — instead of being false by construction.
const DEFAULT_TERM_POLL_MS = 300;
const DEFAULT_FORCE_GRACE_MS = 3000;

export function createProcessKillTool() {
  return defineTool({
    name: "process_kill",
    title: "Kill Process",
    description:
      "Terminate a process by pid: sends SIGTERM and waits briefly to report whether it exited, then (if force:true and " +
      "it's still alive after graceMs) escalates to SIGKILL. Refuses pid <= 1. Uses POSIX signals uniformly rather than " +
      "`osascript quit app` for named GUI apps — trading away the app's chance to show a save-changes prompt in exchange " +
      "for a target that's unambiguous (a pid, not a possibly-duplicated app name) and composes directly with " +
      "process_list's pid output. Destructive.",
    tier: "manage",
    destructive: true,
    inputSchema: {
      pid: z.number().int().describe("Process id to terminate."),
      force: z.boolean().optional().describe("Escalate to SIGKILL if still alive after the grace period. Defaults to false (SIGTERM only)."),
      graceMs: z.number().int().positive().optional().describe("Milliseconds to wait between SIGTERM and SIGKILL when force is set. Defaults to 3000."),
    },
    handler: async (args) => {
      if (args.pid <= 1) {
        throw McpToolError.invalidArgument(`Refusing to signal pid ${args.pid} (kernel/init).`);
      }
      if (!isAlive(args.pid)) {
        throw McpToolError.notFound(`Process ${args.pid}`);
      }

      try {
        process.kill(args.pid, "SIGTERM");
      } catch (err) {
        throw McpToolError.internal(`Failed to send SIGTERM to pid ${args.pid}: ${err instanceof Error ? err.message : String(err)}`);
      }

      const graceMs = args.graceMs ?? DEFAULT_FORCE_GRACE_MS;
      const stillAliveAfterTerm = await waitForExit(args.pid, args.force ? graceMs : DEFAULT_TERM_POLL_MS);

      if (!stillAliveAfterTerm) {
        return JSON.stringify({ pid: args.pid, signaled: "SIGTERM", killed: true }, null, 2);
      }
      if (!args.force) {
        return JSON.stringify({ pid: args.pid, signaled: "SIGTERM", killed: false }, null, 2);
      }

      try {
        process.kill(args.pid, "SIGKILL");
      } catch (err) {
        throw McpToolError.internal(`Failed to send SIGKILL to pid ${args.pid}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const killed = !(await waitForExit(args.pid, 500));
      return JSON.stringify({ pid: args.pid, signaled: "SIGTERM+SIGKILL", killed }, null, 2);
    },
  });
}
