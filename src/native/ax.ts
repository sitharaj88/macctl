/** Thin wrapper over the helper's `ax.*` RPC methods. No CLI fallback exists for this domain. */

import { HelperClient } from "./helper.js";
import type { Rect } from "./windows.js";

export interface AxNode {
  ref: string;
  role: string;
  subrole: string;
  title: string;
  value: string;
  description: string;
  identifier: string;
  enabled: boolean;
  frame?: Rect;
  children: AxNode[];
}

export interface AxSnapshotResult {
  tree: AxNode;
  nodeCount: number;
  truncated: boolean;
}

export interface AxFindElement {
  ref: string;
  role: string;
  title: string;
  identifier: string;
  frame?: Rect;
}

export interface AxFindResult {
  elements: AxFindElement[];
  count: number;
}

export function snapshot(
  helper: HelperClient,
  options: { pid: number; windowId?: number; maxDepth?: number; maxNodes?: number },
): Promise<AxSnapshotResult> {
  return helper.request("ax.snapshot", options);
}

export function find(
  helper: HelperClient,
  options: {
    pid: number;
    windowId?: number;
    role?: string;
    titleContains?: string;
    identifier?: string;
    valueContains?: string;
    maxDepth?: number;
    maxResults?: number;
  },
): Promise<AxFindResult> {
  return helper.request("ax.find", options);
}

export function invoke(
  helper: HelperClient,
  ref: string,
  action?: string,
): Promise<{ performed: boolean; action: string }> {
  return helper.request("ax.invoke", { ref, action });
}

export function setValue(
  helper: HelperClient,
  ref: string,
  value: string,
): Promise<{ method: string; verified: boolean; value: string }> {
  return helper.request("ax.setValue", { ref, value });
}
