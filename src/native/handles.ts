/**
 * Opaque, fingerprinted handles for window and accessibility-element references.
 *
 * Raw OS identifiers (a CGWindowID, a helper-internal AX element token) are unstable across
 * app restarts and cheap to guess/forge if handed to the model as bare integers — mirrors
 * winctl's handles.ts intent on Windows. Instead every reference the model sees is a
 * self-describing opaque string: base64url(JSON(identity)), prefixed by a type tag so a handle
 * of the wrong kind is rejected immediately rather than silently misinterpreted.
 *
 * These are *not* a security boundary (the payload is fully readable, just not meant to be
 * hand-edited) — they exist so tool handlers always operate on a validated, typed identity
 * instead of loose pid/windowId/ref arguments the model could transpose or mismatch.
 */

import { McpToolError } from "../security/errors.js";

export interface WindowIdentity {
  pid: number;
  windowId: number;
  appName: string;
  title: string;
}

export interface AxElementIdentity {
  ref: string;
  pid: number;
  role: string;
  title: string;
}

const WINDOW_PREFIX = "win_";
const AX_PREFIX = "ax_";

function encode(prefix: string, payload: object): string {
  const json = JSON.stringify(payload);
  return `${prefix}${Buffer.from(json, "utf8").toString("base64url")}`;
}

function decode<T>(prefix: string, handle: string, kindLabel: string): T {
  if (typeof handle !== "string" || !handle.startsWith(prefix)) {
    throw McpToolError.invalidArgument(
      `Expected a ${kindLabel} handle (as returned by a previous list/find call), got: ${JSON.stringify(handle)}`,
    );
  }
  try {
    const json = Buffer.from(handle.slice(prefix.length), "base64url").toString("utf8");
    return JSON.parse(json) as T;
  } catch {
    throw McpToolError.invalidArgument(`The ${kindLabel} handle is corrupted or was not produced by macctl: ${handle}`);
  }
}

/** Wrap a window's identifying tuple into an opaque handle for the model to pass back later. */
export function encodeWindowHandle(identity: WindowIdentity): string {
  return encode(WINDOW_PREFIX, identity);
}

/** Unwrap a window handle back into its identifying tuple. Throws INVALID_ARGUMENT on garbage input. */
export function decodeWindowHandle(handle: string): WindowIdentity {
  const identity = decode<Partial<WindowIdentity>>(WINDOW_PREFIX, handle, "window");
  if (typeof identity.pid !== "number" || typeof identity.windowId !== "number") {
    throw McpToolError.invalidArgument(`The window handle is missing required fields: ${handle}`);
  }
  return {
    pid: identity.pid,
    windowId: identity.windowId,
    appName: identity.appName ?? "",
    title: identity.title ?? "",
  };
}

/** Wrap an accessibility element's helper-side ref + fingerprint into an opaque handle. */
export function encodeAxHandle(identity: AxElementIdentity): string {
  return encode(AX_PREFIX, identity);
}

/** Unwrap an AX element handle back into its identifying tuple. Throws INVALID_ARGUMENT on garbage input. */
export function decodeAxHandle(handle: string): AxElementIdentity {
  const identity = decode<Partial<AxElementIdentity>>(AX_PREFIX, handle, "accessibility element");
  if (typeof identity.ref !== "string" || typeof identity.pid !== "number") {
    throw McpToolError.invalidArgument(`The accessibility element handle is missing required fields: ${handle}`);
  }
  return {
    ref: identity.ref,
    pid: identity.pid,
    role: identity.role ?? "",
    title: identity.title ?? "",
  };
}
