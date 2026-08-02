import os from "node:os";
import path from "node:path";
import { isProfile, isTier, resolveTiers, type Profile, type Tier } from "./security/tiers.js";

export interface MacctlConfig {
  profile: Profile;
  tiers: ReadonlySet<Tier>;
  allowedPaths: readonly string[];
  deniedPaths: readonly string[];
  confirmDestructive: boolean;
  auditLogPath: string;
  auditDisabled: boolean;
  maxImageWidth: number;
  commandTimeoutMs: number;
  helperPath: string | undefined;
}

function envString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

function envBool(env: NodeJS.ProcessEnv, name: string, defaultValue: boolean): boolean {
  const raw = envString(env, name);
  if (raw === undefined) return defaultValue;
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

function envInt(env: NodeJS.ProcessEnv, name: string, defaultValue: number): number {
  const raw = envString(env, name);
  if (raw === undefined) return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

function envPathList(env: NodeJS.ProcessEnv, name: string): string[] | undefined {
  const raw = envString(env, name);
  if (raw === undefined) return undefined;
  return raw
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseProfile(env: NodeJS.ProcessEnv): Profile {
  const raw = envString(env, "MACCTL_PROFILE");
  if (raw === undefined) return "standard";
  const normalized = raw.trim().toLowerCase();
  if (!isProfile(normalized)) {
    throw new Error(
      `Invalid MACCTL_PROFILE "${raw}". Expected one of: readonly, standard, full.`,
    );
  }
  return normalized;
}

function parseTiersOverride(env: NodeJS.ProcessEnv): Tier[] | undefined {
  const raw = envString(env, "MACCTL_TIERS");
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  const invalid = parts.filter((entry) => !isTier(entry));
  if (invalid.length > 0) {
    throw new Error(
      `Invalid MACCTL_TIERS entries: ${invalid.join(", ")}. Expected: observe, interact, filesystem, manage, shell.`,
    );
  }
  return parts as Tier[];
}

function defaultAuditLogPath(): string {
  return path.join(os.homedir(), "Library", "Logs", "macctl", "audit.jsonl");
}

/** Load and validate configuration from the environment. Throws on invalid values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): MacctlConfig {
  const profile = parseProfile(env);
  const tiersOverride = parseTiersOverride(env);
  const tiers = resolveTiers(profile, tiersOverride);

  return {
    profile,
    tiers,
    allowedPaths: envPathList(env, "MACCTL_ALLOWED_PATHS") ?? [],
    deniedPaths: envPathList(env, "MACCTL_DENIED_PATHS") ?? [],
    confirmDestructive: envBool(env, "MACCTL_CONFIRM_DESTRUCTIVE", true),
    auditLogPath: envString(env, "MACCTL_AUDIT_LOG") ?? defaultAuditLogPath(),
    auditDisabled: envBool(env, "MACCTL_AUDIT_DISABLED", false),
    maxImageWidth: envInt(env, "MACCTL_MAX_IMAGE_WIDTH", 1600),
    commandTimeoutMs: envInt(env, "MACCTL_COMMAND_TIMEOUT_MS", 60_000),
    helperPath: envString(env, "MACCTL_HELPER_PATH"),
  };
}
