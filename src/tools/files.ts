import { execFile } from "node:child_process";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { checkPathAllowed } from "../security/paths.js";
import { McpToolError } from "../security/errors.js";
import { assertPathAllowed, mapFsError } from "./pathGuard.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// file_known_folders
// ---------------------------------------------------------------------------

interface KnownFolderEntry {
  path: string;
  exists: boolean;
  allowed: boolean;
}

export function createFileKnownFoldersTool() {
  return defineTool({
    name: "file_known_folders",
    title: "Known Folders",
    description:
      "List well-known macOS folders (home, Desktop, Documents, Downloads, Pictures, Music, Movies, Applications, " +
      "Library, tmp, and iCloud Drive if present) with their resolved path, whether they exist, and whether they fall " +
      "within the currently allowed paths (MACCTL_ALLOWED_PATHS). No permission required.",
    tier: "observe",
    inputSchema: {},
    handler: async (_args, ctx: ToolContext) => {
      const home = os.homedir();
      const candidates: Record<string, string> = {
        home,
        desktop: path.join(home, "Desktop"),
        documents: path.join(home, "Documents"),
        downloads: path.join(home, "Downloads"),
        pictures: path.join(home, "Pictures"),
        music: path.join(home, "Music"),
        movies: path.join(home, "Movies"),
        applications: "/Applications",
        library: path.join(home, "Library"),
        tmp: os.tmpdir(),
      };
      const icloud = path.join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
      if (fs.existsSync(icloud)) candidates["icloud"] = icloud;

      const result: Record<string, KnownFolderEntry> = {};
      for (const [name, folderPath] of Object.entries(candidates)) {
        const check = checkPathAllowed(folderPath, {
          allowedPaths: ctx.config.allowedPaths,
          deniedPaths: ctx.config.deniedPaths,
        });
        result[name] = { path: folderPath, exists: fs.existsSync(folderPath), allowed: check.ok };
      }
      return JSON.stringify(result, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// file_list
// ---------------------------------------------------------------------------

interface FileEntry {
  name: string;
  path: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number;
  mtime: string;
}

const DEFAULT_MAX_ENTRIES = 2000;

async function listDir(
  dirPath: string,
  opts: { recursive: boolean; maxDepth: number; currentDepth: number; maxEntries: number; out: FileEntry[] },
): Promise<void> {
  if (opts.out.length >= opts.maxEntries) return;
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    mapFsError(err, dirPath);
  }
  for (const dirent of dirents) {
    if (opts.out.length >= opts.maxEntries) return;
    const full = path.join(dirPath, dirent.name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(full);
    } catch {
      continue; // vanished mid-walk, permission-denied leaf, etc — skip rather than abort the whole listing
    }
    const type: FileEntry["type"] = stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "symlink" : stat.isFile() ? "file" : "other";
    opts.out.push({ name: dirent.name, path: full, type, size: stat.size, mtime: stat.mtime.toISOString() });
    if (opts.recursive && type === "directory" && opts.currentDepth < opts.maxDepth) {
      await listDir(full, { ...opts, currentDepth: opts.currentDepth + 1 });
    }
  }
}

export function createFileListTool() {
  return defineTool({
    name: "file_list",
    title: "List Directory",
    description:
      "List a directory's entries: name, type, size, modification time. Optionally recursive with a depth cap. " +
      "Path is checked against MACCTL_ALLOWED_PATHS/MACCTL_DENIED_PATHS.",
    tier: "observe",
    inputSchema: {
      path: z.string().describe("Directory to list."),
      recursive: z.boolean().optional().describe("Recurse into subdirectories. Defaults to false."),
      depth: z.number().int().positive().max(50).optional().describe("Max recursion depth when recursive. Defaults to 5."),
      maxEntries: z.number().int().positive().max(10000).optional().describe("Cap on total entries returned. Defaults to 2000."),
    },
    handler: async (args, ctx: ToolContext) => {
      const resolved = assertPathAllowed(ctx, args.path);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(resolved);
      } catch (err) {
        mapFsError(err, args.path);
      }
      if (!stat.isDirectory()) {
        throw McpToolError.invalidArgument(`"${args.path}" is not a directory.`);
      }
      const maxEntries = args.maxEntries ?? DEFAULT_MAX_ENTRIES;
      const out: FileEntry[] = [];
      await listDir(resolved, {
        recursive: args.recursive === true,
        maxDepth: args.depth ?? 5,
        currentDepth: 0,
        maxEntries,
        out,
      });
      return JSON.stringify({ path: resolved, count: out.length, truncated: out.length >= maxEntries, entries: out }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// file_read
// ---------------------------------------------------------------------------

const DEFAULT_MAX_READ_BYTES = 1_000_000;

export function createFileReadTool() {
  return defineTool({
    name: "file_read",
    title: "Read File",
    description:
      "Read a file's contents as utf8 text or base64 (for binary data), capped at maxBytes. Path is checked against " +
      "MACCTL_ALLOWED_PATHS/MACCTL_DENIED_PATHS.",
    tier: "observe",
    inputSchema: {
      path: z.string(),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Defaults to utf8."),
      maxBytes: z.number().int().positive().max(50_000_000).optional().describe("Defaults to 1,000,000 bytes."),
    },
    handler: async (args, ctx: ToolContext) => {
      const resolved = assertPathAllowed(ctx, args.path);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(resolved);
      } catch (err) {
        mapFsError(err, args.path);
      }
      if (stat.isDirectory()) {
        throw McpToolError.invalidArgument(`"${args.path}" is a directory, not a file.`);
      }
      const maxBytes = args.maxBytes ?? DEFAULT_MAX_READ_BYTES;
      const readLength = Math.min(stat.size, maxBytes);
      const encoding = args.encoding ?? "utf8";

      let handle: FileHandle;
      try {
        handle = await fs.promises.open(resolved, "r");
      } catch (err) {
        mapFsError(err, args.path);
      }
      try {
        const buf = Buffer.alloc(readLength);
        await handle.read(buf, 0, readLength, 0);
        const content = encoding === "base64" ? buf.toString("base64") : buf.toString("utf8");
        return JSON.stringify(
          { path: resolved, size: stat.size, bytesRead: readLength, truncated: stat.size > maxBytes, encoding, content },
          null,
          2,
        );
      } finally {
        await handle.close();
      }
    },
  });
}

// ---------------------------------------------------------------------------
// file_search
// ---------------------------------------------------------------------------

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

const MAX_CONTENT_SCAN_BYTES = 2_000_000;

interface SearchResult {
  path: string;
  name: string;
  type: "file" | "directory";
  size: number;
  contentMatch: boolean;
}

async function walkAndMatch(
  dirPath: string,
  opts: {
    nameRegex: RegExp | null;
    contentRegex: RegExp | null;
    maxDepth: number;
    currentDepth: number;
    maxResults: number;
    out: SearchResult[];
  },
): Promise<void> {
  if (opts.out.length >= opts.maxResults) return;
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return; // permission-denied subdirectory etc — skip rather than abort the whole search
  }
  for (const dirent of dirents) {
    if (opts.out.length >= opts.maxResults) return;
    const full = path.join(dirPath, dirent.name);
    const isDir = dirent.isDirectory();
    const nameMatches = !opts.nameRegex || opts.nameRegex.test(dirent.name);

    if (nameMatches && (!opts.contentRegex || isDir)) {
      if (!opts.contentRegex) {
        let size = 0;
        try {
          size = (await fs.promises.lstat(full)).size;
        } catch {
          continue;
        }
        opts.out.push({ path: full, name: dirent.name, type: isDir ? "directory" : "file", size, contentMatch: false });
      }
    } else if (nameMatches && opts.contentRegex && !isDir) {
      try {
        const stat = await fs.promises.lstat(full);
        if (stat.size <= MAX_CONTENT_SCAN_BYTES) {
          const content = await fs.promises.readFile(full, "utf8");
          if (opts.contentRegex.test(content)) {
            opts.out.push({ path: full, name: dirent.name, type: "file", size: stat.size, contentMatch: true });
          }
        }
      } catch {
        // unreadable (binary/permission) — skip
      }
    }

    if (isDir && opts.currentDepth < opts.maxDepth) {
      await walkAndMatch(full, { ...opts, currentDepth: opts.currentDepth + 1 });
    }
  }
}

async function mdfindAccelerated(dir: string, query: string, maxResults: number): Promise<SearchResult[]> {
  const { stdout } = await execFileAsync("/usr/bin/mdfind", ["-onlyin", dir, query], { timeout: 20_000, maxBuffer: 20 * 1024 * 1024 });
  const lines = stdout.split("\n").filter((l) => l.trim().length > 0).slice(0, maxResults);
  const results: SearchResult[] = [];
  for (const line of lines) {
    try {
      const stat = await fs.promises.lstat(line);
      results.push({ path: line, name: path.basename(line), type: stat.isDirectory() ? "directory" : "file", size: stat.size, contentMatch: false });
    } catch {
      continue;
    }
  }
  return results;
}

export function createFileSearchTool() {
  return defineTool({
    name: "file_search",
    title: "Search Files",
    description:
      "Recursively search a directory for files/directories matching a glob name pattern (`*`/`?` wildcards) and/or a " +
      "content regex (text files only, size-capped). Set useMdfind:true to accelerate via Spotlight (`mdfind -onlyin`, " +
      "requires an mdfindQuery) instead of walking the tree. Path is checked against " +
      "MACCTL_ALLOWED_PATHS/MACCTL_DENIED_PATHS. Results are capped.",
    tier: "observe",
    inputSchema: {
      path: z.string().describe("Root directory to search."),
      namePattern: z.string().optional().describe('Glob pattern against entry names, e.g. "*.ts".'),
      contentPattern: z.string().optional().describe("A regular expression tested against file contents (utf8, size-capped)."),
      maxDepth: z.number().int().positive().max(50).optional().describe("Defaults to 10."),
      maxResults: z.number().int().positive().max(2000).optional().describe("Defaults to 200."),
      useMdfind: z.boolean().optional().describe("Use `mdfind -onlyin <path> <mdfindQuery>` instead of a manual walk."),
      mdfindQuery: z.string().optional().describe("Required when useMdfind is true, e.g. \"kMDItemFSName == '*.pdf'\"."),
    },
    handler: async (args, ctx: ToolContext) => {
      const resolved = assertPathAllowed(ctx, args.path);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(resolved);
      } catch (err) {
        mapFsError(err, args.path);
      }
      if (!stat.isDirectory()) {
        throw McpToolError.invalidArgument(`"${args.path}" is not a directory.`);
      }
      const maxResults = args.maxResults ?? 200;

      if (args.useMdfind) {
        if (!args.mdfindQuery) {
          throw McpToolError.invalidArgument("useMdfind requires mdfindQuery.");
        }
        const results = await mdfindAccelerated(resolved, args.mdfindQuery, maxResults);
        return JSON.stringify({ path: resolved, source: "mdfind", count: results.length, results }, null, 2);
      }

      const nameRegex = args.namePattern ? globToRegExp(args.namePattern) : null;
      const contentRegex = args.contentPattern ? new RegExp(args.contentPattern, "i") : null;
      const out: SearchResult[] = [];
      await walkAndMatch(resolved, {
        nameRegex,
        contentRegex,
        maxDepth: args.maxDepth ?? 10,
        currentDepth: 0,
        maxResults,
        out,
      });
      return JSON.stringify({ path: resolved, source: "walk", count: out.length, truncated: out.length >= maxResults, results: out }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// file_write
// ---------------------------------------------------------------------------

export function createFileWriteTool() {
  return defineTool({
    name: "file_write",
    title: "Write File",
    description:
      "Write, append to, or create a text/base64-encoded file. Destructive — requires confirm: true when " +
      "MACCTL_CONFIRM_DESTRUCTIVE is enabled (the default), for every mode (this framework gates confirmation per-tool " +
      "rather than per-call, so 'create'/'append' are covered by the same gate as an overwrite). Path is checked " +
      "against MACCTL_ALLOWED_PATHS/MACCTL_DENIED_PATHS. Parent directories are created as needed.",
    tier: "filesystem",
    destructive: true,
    inputSchema: {
      path: z.string(),
      content: z.string().describe("Text content, or base64 if encoding is 'base64'."),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Defaults to utf8."),
      mode: z
        .enum(["write", "append", "create"])
        .optional()
        .describe("'write' overwrites (or creates), 'append' adds to the end (creates if missing), 'create' fails if the file already exists. Defaults to 'write'."),
    },
    handler: async (args, ctx: ToolContext) => {
      const resolved = assertPathAllowed(ctx, args.path);
      const mode = args.mode ?? "write";
      const encoding = args.encoding ?? "utf8";
      const data = encoding === "base64" ? Buffer.from(args.content, "base64") : Buffer.from(args.content, "utf8");
      const flag = mode === "append" ? "a" : mode === "create" ? "wx" : "w";

      try {
        await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
        await fs.promises.writeFile(resolved, data, { flag });
      } catch (err) {
        mapFsError(err, args.path);
      }
      const stat = await fs.promises.stat(resolved);
      return JSON.stringify({ path: resolved, mode, bytesWritten: data.length, size: stat.size }, null, 2);
    },
  });
}

// ---------------------------------------------------------------------------
// file_manage
// ---------------------------------------------------------------------------

export function createFileManageTool() {
  return defineTool({
    name: "file_manage",
    title: "Manage Files",
    description:
      "Copy, move, delete a file/directory, or create a directory (mkdir -p semantics). Destructive — requires " +
      "confirm: true when MACCTL_CONFIRM_DESTRUCTIVE is enabled (the default), for every operation including " +
      "copy/mkdir (this framework gates confirmation per-tool rather than per-operation, so the safer superset is " +
      "applied uniformly rather than only for delete). All paths are checked against MACCTL_ALLOWED_PATHS/MACCTL_DENIED_PATHS.",
    tier: "filesystem",
    destructive: true,
    inputSchema: {
      operation: z.enum(["copy", "move", "delete", "mkdir"]),
      path: z.string().describe("Source path (or the directory to create, for mkdir)."),
      destination: z.string().optional().describe("Required for copy/move: the destination path."),
      recursive: z
        .boolean()
        .optional()
        .describe("For delete: remove a non-empty directory and its contents. Defaults to false (refuses non-empty directories without this)."),
    },
    handler: async (args, ctx: ToolContext) => {
      const source = assertPathAllowed(ctx, args.path);

      if (args.operation === "mkdir") {
        try {
          await fs.promises.mkdir(source, { recursive: true });
        } catch (err) {
          mapFsError(err, args.path);
        }
        return JSON.stringify({ operation: "mkdir", path: source, created: true }, null, 2);
      }

      if (args.operation === "delete") {
        let stat: fs.Stats;
        try {
          stat = await fs.promises.lstat(source);
        } catch (err) {
          mapFsError(err, args.path);
        }
        try {
          if (stat.isDirectory() && !stat.isSymbolicLink()) {
            await fs.promises.rm(source, { recursive: args.recursive === true, force: false });
          } else {
            await fs.promises.unlink(source);
          }
        } catch (err) {
          mapFsError(err, args.path);
        }
        return JSON.stringify({ operation: "delete", path: source, deleted: true }, null, 2);
      }

      // copy / move
      if (!args.destination) {
        throw McpToolError.invalidArgument(`"${args.operation}" requires a 'destination' path.`);
      }
      const destination = assertPathAllowed(ctx, args.destination);
      try {
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        if (args.operation === "copy") {
          await fs.promises.cp(source, destination, { recursive: true, force: true, errorOnExist: false });
        } else {
          try {
            await fs.promises.rename(source, destination);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EXDEV") {
              // rename() can't cross filesystems/volumes — fall back to copy-then-delete.
              await fs.promises.cp(source, destination, { recursive: true, force: true });
              await fs.promises.rm(source, { recursive: true, force: true });
            } else {
              throw err;
            }
          }
        }
      } catch (err) {
        mapFsError(err, args.destination);
      }
      return JSON.stringify({ operation: args.operation, from: source, to: destination }, null, 2);
    },
  });
}
