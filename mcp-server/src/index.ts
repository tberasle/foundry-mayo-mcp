#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadOrCreateConfig } from "./config.js";
import { FoundryBridge } from "./ws-bridge.js";
import { registerAllTools } from "./tools/index.js";

async function main() {
  const config = loadOrCreateConfig();
  const bridge = new FoundryBridge(config);

  await bridge.start();

  const server = new McpServer({
    name: "foundry-mayo-mcp",
    version: "0.2.12"
  });

  registerAllTools(server, bridge, config.defaultUploadDir);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[foundry-mayo-mcp] MCP Stdio transport connected and ready.");

  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[foundry-mayo-mcp] Fatal startup error:", err);
  process.exit(1);
});
