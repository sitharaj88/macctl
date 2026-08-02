import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Directories denied by default regardless of MACCTL_ALLOWED_PATHS, unless explicitly overridden. */
export function defaultDeniedPaths(): string[] {
  const home = os.homedir();
  return [
    path.join(home, "Library", "Keychains"),
    "/private/var/db",
    path.join(home, ".ssh"),
    // TCC-sensitive stores and app containers commonly gated by macOS privacy protections.
    path.join(home, "Library", "Application Support", "com.apple.TCC"),
    path.join(home, "Library", "Containers"),
    path.join(home, "Library", "Group Containers"),
    path.join(home, "Library", "Cookies"),
    path.join(home, "Library", "Safari"),
    path.join(home, "Library", "Mail"),
  ];
}

/** Directories allowed by default when MACCTL_ALLOWED_PATHS is unset. */
export function defaultAllowedPaths(): string[] {
  return [os.homedir(), "/tmp", "/private/tmp", "/Volumes"];
}

/** Expand a leading `~` to the current user's home directory. */
export function expandTilde(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) return path.join(os.homedir(), inputPath.slice(2));
  return inputPath;
}

/**
 * Resolve a path to its real, absolute form for containment checks.
 * If the leaf does not exist, walk up to the nearest existing ancestor, realpath *that*,
 * then re-append the missing suffix — this lets "does this path fall under an allowed
 * directory" work for paths about to be created (e.g. a new file to write).
 */
export function resolveRealish(inputPath: string): string {
  const expanded = expandTilde(inputPath);
  const absolute = path.isAbsolute(expanded) ? expanded : path.resolve(expanded);

  let existing = absolute;
  const suffixParts: string[] = [];
  // Walk up until we find a segment that exists, or hit the filesystem root.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const real = fs.realpathSync.native(existing);
      return suffixParts.length > 0 ? path.join(real, ...suffixParts.reverse()) : real;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) {
        // Reached root without finding anything real; fall back to the normalized absolute path.
        return absolute;
      }
      suffixParts.push(path.basename(existing));
      existing = parent;
    }
  }
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export interface PathCheckOptions {
  allowedPaths: readonly string[];
  deniedPaths: readonly string[];
}

export interface PathCheckResult {
  ok: boolean;
  resolved: string;
  reason?: string;
}

/**
 * Check whether `inputPath` is permitted: it must resolve under at least one allowed
 * directory and under none of the denied ones. Denied always wins over allowed.
 */
export function checkPathAllowed(inputPath: string, options: PathCheckOptions): PathCheckResult {
  const resolved = resolveRealish(inputPath);

  const allowed = options.allowedPaths.length > 0 ? options.allowedPaths : defaultAllowedPaths();
  const denied = [...defaultDeniedPaths(), ...options.deniedPaths];

  const resolvedDenied = denied.map((p) => resolveRealish(p));
  for (const deniedDir of resolvedDenied) {
    if (isWithin(deniedDir, resolved)) {
      return { ok: false, resolved, reason: `"${resolved}" is under a denied path (${deniedDir}).` };
    }
  }

  const resolvedAllowed = allowed.map((p) => resolveRealish(p));
  const withinAllowed = resolvedAllowed.some((allowedDir) => isWithin(allowedDir, resolved));
  if (!withinAllowed) {
    return {
      ok: false,
      resolved,
      reason: `"${resolved}" is not under any allowed path (${resolvedAllowed.join(", ")}).`,
    };
  }

  return { ok: true, resolved };
}
