#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const configDir = path.join(os.homedir(), ".foundry-mayo-mcp");
const configFile = path.join(configDir, "config.json");

const args = process.argv.slice(2);
const rotate = args.includes("--rotate");
const originArgIdx = args.indexOf("--origin");
const originToAdd = originArgIdx >= 0 ? args[originArgIdx + 1] : null;

let config = {};
if (fs.existsSync(configFile)) {
  config = JSON.parse(fs.readFileSync(configFile, "utf8"));
}

if (!config.apiKey || rotate) {
  config.apiKey = `mayo_${crypto.randomBytes(32).toString("hex")}`;
}
config.host = config.host || "127.0.0.1";
config.port = config.port || 31415;
config.allowedOrigins = Array.isArray(config.allowedOrigins) ? config.allowedOrigins : [];
config.defaultUploadDir = config.defaultUploadDir || "assets/foundry-mayo-mcp";

if (originToAdd) {
  const normalized = originToAdd.replace(/\/+$/, "");
  if (!config.allowedOrigins.includes(normalized)) {
    config.allowedOrigins.push(normalized);
  }
}

fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });

const distEntry = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../dist/index.js");

console.log("\n=== Foundry Mayo MCP Bridge Config ===");
console.log(`Config file:     ${configFile}`);
console.log(`Bridge URL:      ws://${config.host}:${config.port}`);
console.log(`API Key:         ${config.apiKey}`);
console.log(`Allowed Origins: ${config.allowedOrigins.length ? config.allowedOrigins.join(", ") : "(none pinned yet — pass --origin https://your-foundry-domain to lock it down)"}`);
console.log("\nPaste the API Key into Foundry VTT -> Configure Settings -> Foundry Mayo MCP Bridge -> Bridge API Key.");
console.log("\nAntigravity ~/.gemini/config/mcp_config.json snippet:");
console.log(
  JSON.stringify(
    {
      mcpServers: {
        "foundry-mayo": {
          command: "node",
          args: [distEntry]
        }
      }
    },
    null,
    2
  )
);
