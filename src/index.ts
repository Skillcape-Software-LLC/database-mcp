#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { loadConnectionRegistry } from "./config/connectionRegistry.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  // Validate once for fail-fast startup; tools re-read the file per call so edits apply live.
  const registry = await loadConnectionRegistry(config.connectionsPath);
  console.error(`${SERVER_NAME}: loaded ${registry.size} connection(s) from ${config.connectionsPath}`);

  const server = createMcpServer({ config });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`${SERVER_NAME} v${SERVER_VERSION} listening on stdio`);

  const shutdown = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Fatal error starting database-mcp:", err);
  process.exit(1);
});
