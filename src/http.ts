import http from "node:http";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { createServer } from "./server/createServer.js";
import { shutdownHelperClient } from "./native/helper.js";

const LOOPBACK_HOST = "127.0.0.1";

/**
 * Minimal Streamable HTTP entry point, bound to loopback only — never exposed on a
 * non-local interface. Intended for local tooling/dev use; the stdio entry (src/index.ts)
 * is the primary transport for MCP clients.
 */
export async function startHttpServer(): Promise<void> {
  const config = loadConfig();
  const port = Number.parseInt(process.env["MACCTL_HTTP_PORT"] ?? "8787", 10);

  const server = createServer({ config });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await server.connect(transport);

  const httpServer = http.createServer((req, res) => {
    void transport.handleRequest(req, res);
  });

  httpServer.listen(port, LOOPBACK_HOST, () => {
    process.stderr.write(`macctl: HTTP transport listening on http://${LOOPBACK_HOST}:${port}\n`);
  });

  const shutdown = () => {
    httpServer.close();
    shutdownHelperClient();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
