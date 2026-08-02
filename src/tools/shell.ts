import { spawn } from "node:child_process";
import { z } from "zod";
import { defineTool, type ToolContext } from "../server/registry.js";
import { McpToolError } from "../security/errors.js";

const MAX_OUTPUT_BYTES = 200_000; // cap applied independently to stdout and stderr

interface ShellRunResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

function capture(stream: NodeJS.ReadableStream, maxBytes: number): () => { text: string; truncated: boolean } {
  let buf = Buffer.alloc(0);
  let truncated = false;
  stream.on("data", (chunk: Buffer) => {
    if (buf.length >= maxBytes) {
      truncated = true;
      return;
    }
    const remaining = maxBytes - buf.length;
    if (chunk.length > remaining) {
      truncated = true;
      buf = Buffer.concat([buf, chunk.subarray(0, remaining)]);
    } else {
      buf = Buffer.concat([buf, chunk]);
    }
  });
  return () => ({ text: buf.toString("utf8"), truncated });
}

function runShell(command: string, options: { cwd?: string; env?: Record<string, string>; timeoutMs: number }): Promise<ShellRunResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn("/bin/zsh", ["-c", command], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(McpToolError.internal(`Failed to spawn shell: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    const getStdout = capture(child.stdout, MAX_OUTPUT_BYTES);
    const getStderr = capture(child.stderr, MAX_OUTPUT_BYTES);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }, 2000);
    }, options.timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(McpToolError.internal(`Failed to run shell command: ${err.message}`));
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const stdout = getStdout();
      const stderr = getStderr();
      resolve({
        exitCode: code,
        signal,
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    });
  });
}

export function createShellRunTool() {
  return defineTool({
    name: "shell_run",
    title: "Run Shell Command",
    description:
      "Run a shell command via `/bin/zsh -c` (non-login, non-interactive) and capture stdout/stderr/exit code. Honors " +
      "MACCTL_COMMAND_TIMEOUT_MS by default (overridable per call). Output is capped per stream; the command runs with " +
      "the same OS-level permissions as the host process — this tool is not sandboxed, which is why it lives in its " +
      "own 'shell' tier, excluded from every profile except 'full'.",
    tier: "shell",
    inputSchema: {
      command: z.string().min(1).describe('The command to run, e.g. "ls -la ~/Downloads".'),
      cwd: z.string().optional().describe("Working directory. Defaults to the server process's own cwd."),
      env: z.record(z.string()).optional().describe("Extra environment variables merged over the current process env."),
      timeoutMs: z.number().int().positive().optional().describe("Overrides MACCTL_COMMAND_TIMEOUT_MS for this call."),
    },
    handler: async (args, ctx: ToolContext) => {
      const timeoutMs = args.timeoutMs ?? ctx.config.commandTimeoutMs;
      const result = await runShell(args.command, { cwd: args.cwd, env: args.env, timeoutMs });
      return JSON.stringify(result, null, 2);
    },
  });
}
