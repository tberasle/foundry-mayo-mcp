import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MayoConfig {
  host: string;
  port: number;
  apiKey: string;
  allowedOrigins: string[];
  tlsCert?: string;
  tlsKey?: string;
  defaultUploadDir: string;
  requestTimeoutMs: number;
  configPath: string;
}

const CONFIG_DIR = path.join(os.homedir(), ".foundry-mayo-mcp");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

interface StoredConfig {
  host?: string;
  port?: number;
  apiKey?: string;
  allowedOrigins?: string[];
  tlsCert?: string;
  tlsKey?: string;
  defaultUploadDir?: string;
  requestTimeoutMs?: number;
}

export function getConfigPaths() {
  return { configDir: CONFIG_DIR, configFile: CONFIG_FILE };
}

export function loadOrCreateConfig(): MayoConfig {
  let stored: StoredConfig = {};
  if (fs.existsSync(CONFIG_FILE)) {
    const raw = fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, "");
    try {
      stored = JSON.parse(raw) as StoredConfig;
    } catch (err) {
      throw new Error(
        `Failed to parse config file "${CONFIG_FILE}": ${(err as Error).message}. ` +
          `Fix the JSON syntax (or delete the file intentionally to regenerate a new API key).`
      );
    }
  }

  let dirty = false;
  if (!stored.apiKey) {
    stored.apiKey = `mayo_${crypto.randomBytes(32).toString("hex")}`;
    dirty = true;
  }
  if (!stored.host) {
    stored.host = "127.0.0.1";
    dirty = true;
  }
  if (!stored.port) {
    stored.port = 31415;
    dirty = true;
  }
  if (!Array.isArray(stored.allowedOrigins)) {
    stored.allowedOrigins = [];
    dirty = true;
  }
  if (!stored.defaultUploadDir) {
    stored.defaultUploadDir = "assets/foundry-mayo-mcp";
    dirty = true;
  }

  if (dirty || !fs.existsSync(CONFIG_FILE)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(stored, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600
    });
  }

  const envOrigins = process.env.FOUNDRY_ALLOWED_ORIGINS
    ? process.env.FOUNDRY_ALLOWED_ORIGINS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  return {
    host: process.env.FOUNDRY_MCP_HOST || stored.host || "127.0.0.1",
    port: Number(process.env.FOUNDRY_MCP_PORT || stored.port || 31415),
    apiKey: process.env.FOUNDRY_MCP_API_KEY || stored.apiKey!,
    allowedOrigins: envOrigins ?? stored.allowedOrigins ?? [],
    tlsCert: process.env.FOUNDRY_TLS_CERT || stored.tlsCert,
    tlsKey: process.env.FOUNDRY_TLS_KEY || stored.tlsKey,
    defaultUploadDir: process.env.FOUNDRY_DEFAULT_UPLOAD_DIR || stored.defaultUploadDir || "assets/foundry-mayo-mcp",
    requestTimeoutMs: Number(process.env.FOUNDRY_REQUEST_TIMEOUT_MS || stored.requestTimeoutMs || 60000),
    configPath: CONFIG_FILE
  };
}

export function timingSafeKeyEquals(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
