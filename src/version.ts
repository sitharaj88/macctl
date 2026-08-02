import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Resolved at runtime (not compile time) so tsc's rootDir doesn't have to reach outside src/,
// and so this keeps working from either dist/ (published) or ts-node/tsx style execution.
function readPackageVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/version.js -> ../package.json ; src/version.ts run directly -> ../package.json
  const candidates = [path.join(here, "..", "package.json"), path.join(here, "..", "..", "package.json")];
  for (const candidate of candidates) {
    try {
      const raw = fs.readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as { version?: string };
      if (parsed.version) return parsed.version;
    } catch {
      // try next candidate
    }
  }
  return "0.0.0";
}

export const MACCTL_VERSION = readPackageVersion();
