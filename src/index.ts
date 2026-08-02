#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server/createServer.js";
import { AuditLogger } from "./security/audit.js";
import { shutdownHelperClient } from "./native/helper.js";
import { runDoctorCli } from "./tools/doctor.js";

async function runDoctor(promptFlag: boolean): Promise<void> {
  const config = loadConfig();
  const audit = new AuditLogger({ logPath: config.auditLogPath, disabled: true });
  try {
    const report = await runDoctorCli({ config, audit }, { prompt: promptFlag });
    process.stdout.write(`${report}\n`);
  } finally {
    shutdownHelperClient();
  }
}

async function runStdioServer(): Promise<void> {
  const config = loadConfig();
  const server = createServer({ config });
  const transport = new StdioServerTransport();

  const shutdown = () => {
    shutdownHelperClient();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("exit", () => shutdownHelperClient());

  await server.connect(transport);
}

async function runHttpServer(): Promise<void> {
  const { startHttpServer } = await import("./http.js");
  await startHttpServer();
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];

  if (command === "doctor" || command === "--self-test") {
    const promptFlag = argv.includes("--prompt");
    await runDoctor(promptFlag);
    return;
  }

  if (command === "http") {
    await runHttpServer();
    return;
  }

  await runStdioServer();
}

main().catch((err) => {
  process.stderr.write(`macctl: fatal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  shutdownHelperClient();
  process.exit(1);
});
