#!/usr/bin/env node
/**
 * Shared authenticated WebSocket proxy client for the local foundry-mayo-mcp bridge.
 *
 * Connects to ws://127.0.0.1:31415 (or wss:// if TLS configured) as role: "mcp-proxy"
 * using ~/.foundry-mayo-mcp/config.json (and FOUNDRY_* env overrides).
 *
 * Standalone smoke check:
 *   node mcp-server/scripts/foundry-client.mjs --status
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { loadOrCreateConfig } from "../dist/config.js";
import { getImageDimensions, guessMimeType } from "../dist/image-utils.js";

const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 8000;

export function isTransientBridgeError(err) {
  const msg = String(err?.message ?? err ?? "").toLowerCase();
  return /(timed out|\b502\b|\b503\b|\b504\b|econnreset|etimedout|socket hang up|failed to fetch|network)/.test(msg);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class FoundryProxyClient {
  constructor(opts = {}) {
    this.config = opts.config ?? loadOrCreateConfig();
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? this.config.requestTimeoutMs ?? 60000;
    this.ws = null;
    this.foundryMeta = null;
    this.pending = new Map();
    this.closed = false;
  }

  getBridgeUrl() {
    const scheme = this.config.tlsCert && this.config.tlsKey ? "wss" : "ws";
    return `${scheme}://${this.config.host}:${this.config.port}`;
  }

  isConnected() {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async connect() {
    if (this.isConnected()) return this.foundryMeta;
    const url = this.getBridgeUrl();
    this.closed = false;

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        reject(err);
      };

      const connectTimer = setTimeout(() => {
        fail(
          new Error(
            `Timed out connecting to foundry-mayo-mcp bridge at ${url} after ${this.connectTimeoutMs}ms. ` +
              `Ensure Antigravity / foundry-mayo-mcp is running and listening on ${this.config.host}:${this.config.port}.`
          )
        );
      }, this.connectTimeoutMs);

      const ws = new WebSocket(url, {
        maxPayload: MAX_PAYLOAD_BYTES,
        rejectUnauthorized: false
      });

      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            type: "auth",
            role: "mcp-proxy",
            apiKey: this.config.apiKey
          })
        );
      });

      ws.on("message", (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }

        if (msg.type === "auth_ok") {
          clearTimeout(connectTimer);
          this.ws = ws;
          this.foundryMeta = msg.foundryMeta ?? null;
          if (!settled) {
            settled = true;
            resolve(this.foundryMeta);
          }
          return;
        }

        if (msg.type === "auth_error") {
          fail(
            new Error(
              `Proxy authentication failed against ${url}: ${String(msg.error ?? "unknown error")}. ` +
                `Verify apiKey in ${this.config.configPath}.`
            )
          );
          return;
        }

        if (msg.type === "response" && typeof msg.id === "string") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg.data);
          } else {
            entry.reject(new Error(String(msg.error ?? "Foundry returned an unknown error.")));
          }
        }
      });

      ws.on("error", (err) => {
        const code = err?.code;
        if (code === "ECONNREFUSED") {
          fail(
            new Error(
              `Could not connect to foundry-mayo-mcp bridge at ${url} (ECONNREFUSED). ` +
                `Start Antigravity / foundry-mayo-mcp first, then ensure Foundry VTT is open in Chrome as GM.`
            )
          );
          return;
        }
        fail(new Error(`WebSocket error connecting to ${url}: ${err.message}`));
      });

      ws.on("close", () => {
        clearTimeout(connectTimer);
        if (this.ws === ws) {
          this.ws = null;
        }
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error("WebSocket bridge connection closed mid-request."));
        }
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket bridge connection at ${url} closed before authentication completed.`));
        }
      });
    });
  }

  async request(action, params = {}, timeoutMs) {
    if (!this.isConnected()) {
      throw new Error(
        `Not connected to foundry-mayo-mcp bridge (${this.getBridgeUrl()}). Call connect() first.`
      );
    }

    const id = crypto.randomUUID();
    const limitMs = timeoutMs ?? this.requestTimeoutMs;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Foundry action "${action}" timed out after ${limitMs}ms.`));
      }, limitMs);

      this.pending.set(id, { resolve, reject, timer });

      this.ws.send(JSON.stringify({ type: "request", id, action, params }));
    });
  }

  async uploadFile(
    localFilePath,
    { targetDir, filename, maxRetries = 2, retryBaseDelayMs = 500 } = {}
  ) {
    if (!fs.existsSync(localFilePath)) {
      throw new Error(`Local file not found for upload: "${localFilePath}"`);
    }
    const buf = fs.readFileSync(localFilePath);
    const outName = filename || path.basename(localFilePath);
    const mimeType = guessMimeType(outName);
    const dimensions = getImageDimensions(buf);
    const destDir = targetDir || `${this.config.defaultUploadDir || "assets/foundry-mayo-mcp"}/uploads`;
    const payload = {
      base64Data: buf.toString("base64"),
      filename: outName,
      mimeType,
      targetDir: destDir
    };

    const retries = Math.max(0, Number(maxRetries) || 0);
    const baseDelay = Math.max(0, Number(retryBaseDelayMs) || 0);
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const uploaded = await this.request("files.upload", payload);
        return {
          ...uploaded,
          dimensions
        };
      } catch (err) {
        lastErr = err;
        if (attempt >= retries || !isTransientBridgeError(err)) {
          throw err;
        }
        if (baseDelay > 0) {
          await sleepMs(baseDelay * 2 ** attempt);
        }
      }
    }
    throw lastErr;
  }

  async close() {
    this.closed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error("FoundryProxyClient closed."));
    }
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise((resolve) => {
        ws.once("close", resolve);
        ws.close(1000, "client closing");
        setTimeout(resolve, 1000).unref?.();
      });
    }
  }
}

export async function withFoundryClient(fn, opts = {}) {
  const client = new FoundryProxyClient(opts);
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const wantStatus = args.includes("--status") || args.length === 0;
  if (!wantStatus) {
    console.error("Usage: node mcp-server/scripts/foundry-client.mjs --status");
    process.exit(1);
  }
  try {
    const result = await withFoundryClient(async (client) => {
      const world = await client.request("world.status", { includeModules: false });
      return {
        connected: true,
        bridgeUrl: client.getBridgeUrl(),
        foundryMeta: client.foundryMeta,
        world
      };
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(JSON.stringify({ connected: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
