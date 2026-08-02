/**
 * Shared path-containment + fs-error-mapping helpers for tools that touch the filesystem
 * (files.ts, and process_start's optional document `path`). Centralized here so every
 * call site enforces MACCTL_ALLOWED_PATHS/MACCTL_DENIED_PATHS the same way and maps native
 * fs errors to the same structured McpToolError codes.
 */

import type { ToolContext } from "../server/registry.js";
import { checkPathAllowed } from "../security/paths.js";
import { McpToolError } from "../security/errors.js";
import { PERMISSION_DEEP_LINKS } from "../native/helper.js";

/**
 * Resolve + containment-check a user-supplied path, throwing PATH_DENIED if it falls outside
 * the allowed set (or inside a denied one). Returns the resolved (realpath-ish) absolute path.
 */
export function assertPathAllowed(ctx: ToolContext, inputPath: string): string {
  const check = checkPathAllowed(inputPath, {
    allowedPaths: ctx.config.allowedPaths,
    deniedPaths: ctx.config.deniedPaths,
  });
  if (!check.ok) {
    throw McpToolError.pathDenied(inputPath, check.reason ?? `"${inputPath}" is not within an allowed path.`);
  }
  return check.resolved;
}

/**
 * Map a Node fs error to a structured McpToolError: EPERM/EACCES -> PERMISSION_MISSING
 * (full_disk_access — the most common real-world cause on macOS), ENOENT -> NOT_FOUND,
 * anything else -> INTERNAL. Always throws; return type is `never` so call sites can omit
 * a following `return`/`throw`.
 */
export function mapFsError(err: unknown, target: string): never {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EPERM" || code === "EACCES") {
    throw McpToolError.permissionMissing(
      "full_disk_access",
      "the calling application",
      PERMISSION_DEEP_LINKS["full_disk_access"],
    );
  }
  if (code === "ENOENT") {
    throw McpToolError.notFound(`Path "${target}"`);
  }
  if (code === "EEXIST") {
    throw McpToolError.invalidArgument(`"${target}" already exists.`);
  }
  throw McpToolError.from(err);
}
