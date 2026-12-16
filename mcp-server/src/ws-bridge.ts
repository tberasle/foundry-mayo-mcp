import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { WebSocketServer, WebSocket } from "ws";
import { MayoConfig, timingSafeKeyEquals } from "./config.js";

export interface FoundrySessionMeta {
  worldId: string;
  worldTitle: string;
  systemId: string;
  systemTitle: string;
  systemVersion: string;
  foundryVersion: string;
  userId: string;
  userName: string;
  origin?: string;
  activeModulesCount?: number;
  darkMatterDetected?: boolean;
  connectedAt: string;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  proxySocket?: WebSocket;
  proxyOriginalId?: string;
}

const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024; // 64 MB for high-res maps / dd2vtt files

export class FoundryBridge {
  private readonly config: MayoConfig;
  private httpServer: http.Server | https.Server | null = null;
  private wss: WebSocketServer | null = null;
  private foundrySocket: WebSocket | null = null;
  private foundryMeta: FoundrySessionMeta | null = null;
  private proxySocket: WebSocket | null = null;
  private mode: "primary" | "proxy" | "stopped" = "stopped";
  private readonly pending = new Map<string, PendingRequest>();

  constructor(config: MayoConfig) {
    this.config = config;
  }

  public getMode() {
    return this.mode;
  }

  public isFoundryConnected(): boolean {
    if (this.mode === "primary") {
      return this.foundrySocket !== null && this.foundrySocket.readyState === WebSocket.OPEN;
    }
    return this.proxySocket !== null && this.proxySocket.readyState === WebSocket.OPEN;
  }

  public getSessionInfo() {
    return {
      mode: this.mode,
      bridgeUrl: `${this.config.tlsCert && this.config.tlsKey ? "wss" : "ws"}://${this.config.host}:${this.config.port}`,
      tlsEnabled: Boolean(this.config.tlsCert && this.config.tlsKey),
      originAllowlistEnabled: this.config.allowedOrigins.length > 0,
      allowedOrigins: this.config.allowedOrigins,
      foundryConnected: this.isFoundryConnected(),
      foundryMeta: this.foundryMeta
    };
  }

  public async start(): Promise<void> {
    try {
      await this.startPrimaryServer();
      this.mode = "primary";
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE") {
        // Another Antigravity / Gemini MCP instance already holds the primary port; attach as local authenticated proxy
        console.error(
          `[foundry-mayo-mcp] Port ${this.config.port} already in use; attaching as authenticated local proxy client.`
        );
        await this.startProxyClient();
        this.mode = "proxy";
        return;
      }
      throw err;
    }
  }

  private startPrimaryServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      const useTls = Boolean(this.config.tlsCert && this.config.tlsKey);
      const server = useTls
        ? https.createServer({
            cert: fs.readFileSync(this.config.tlsCert!),
            key: fs.readFileSync(this.config.tlsKey!)
          })
        : http.createServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                service: "foundry-mayo-mcp",
                status: "ok",
                foundryConnected: this.isFoundryConnected()
              })
            );
          });

      const wss = new WebSocketServer({
        server,
        maxPayload: MAX_PAYLOAD_BYTES,
        verifyClient: (info, done) => {
          const origin = info.origin;
          // Local proxy clients don't send a browser Origin header; browser connections do.
          if (origin && this.config.allowedOrigins.length > 0) {
            const normalizedOrigin = origin.replace(/\/+$/, "").toLowerCase();
            const allowed = this.config.allowedOrigins.some(
              (o) => o.replace(/\/+$/, "").toLowerCase() === normalizedOrigin
            );
            if (!allowed) {
              console.error(`[foundry-mayo-mcp] Blocked WebSocket connection from disallowed Origin: ${origin}`);
              done(false, 403, "Origin not allowed");
              return;
            }
          }
          done(true);
        }
      });

      wss.on("connection", (ws) => this.handleIncomingConnection(ws));

      server.once("error", (err) => {
        wss.close();
        reject(err);
      });

      server.listen(this.config.port, this.config.host, () => {
        this.httpServer = server;
        this.wss = wss;
        console.error(
          `[foundry-mayo-mcp] Secure bridge listening on ${useTls ? "wss" : "ws"}://${this.config.host}:${this.config.port}`
        );
        resolve();
      });
    });
  }

  private handleIncomingConnection(ws: WebSocket) {
    let authed = false;
    let role: "foundry" | "mcp-proxy" | null = null;

    const authTimer = setTimeout(() => {
      if (!authed) {
        ws.send(JSON.stringify({ type: "auth_error", error: "Authentication timeout" }));
        ws.close(4001, "Auth timeout");
      }
    }, 5000);

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }

      if (!authed) {
        if (msg.type !== "auth" || typeof msg.apiKey !== "string") {
          ws.send(JSON.stringify({ type: "auth_error", error: "Expected auth message with apiKey" }));
          ws.close(4001, "Invalid auth");
          return;
        }
        if (!timingSafeKeyEquals(this.config.apiKey, msg.apiKey)) {
          console.error("[foundry-mayo-mcp] Rejected connection with invalid API key.");
          ws.send(JSON.stringify({ type: "auth_error", error: "Invalid API key" }));
          ws.close(4001, "Invalid API key");
          return;
        }

        clearTimeout(authTimer);
        authed = true;
        role = msg.role === "mcp-proxy" ? "mcp-proxy" : "foundry";

        if (role === "foundry") {
          if (this.foundrySocket && this.foundrySocket !== ws && this.foundrySocket.readyState === WebSocket.OPEN) {
            this.foundrySocket.close(1000, "Replaced by newer GM session");
          }
          this.foundrySocket = ws;
          const meta = (msg.meta ?? {}) as Record<string, unknown>;
          this.foundryMeta = {
            worldId: String(meta.worldId ?? ""),
            worldTitle: String(meta.worldTitle ?? ""),
            systemId: String(meta.systemId ?? ""),
            systemTitle: String(meta.systemTitle ?? ""),
            systemVersion: String(meta.systemVersion ?? ""),
            foundryVersion: String(meta.foundryVersion ?? ""),
            userId: String(meta.userId ?? ""),
            userName: String(meta.userName ?? ""),
            origin: meta.origin ? String(meta.origin) : undefined,
            activeModulesCount: typeof meta.activeModulesCount === "number" ? meta.activeModulesCount : undefined,
            darkMatterDetected: Boolean(meta.darkMatterDetected),
            connectedAt: new Date().toISOString()
          };
          console.error(
            `[foundry-mayo-mcp] Foundry GM connected: "${this.foundryMeta.worldTitle}" (v${this.foundryMeta.foundryVersion}, ${this.foundryMeta.systemId})`
          );
        }

        ws.send(JSON.stringify({ type: "auth_ok", role, foundryMeta: this.foundryMeta }));
        return;
      }

      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        return;
      }

      if (role === "foundry" && msg.type === "response" && typeof msg.id === "string") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);

        if (entry.proxySocket) {
          if (entry.proxySocket.readyState === WebSocket.OPEN) {
            entry.proxySocket.send(
              JSON.stringify({
                type: "response",
                id: entry.proxyOriginalId,
                ok: msg.ok,
                data: msg.data,
                error: msg.error
              })
            );
          }
          return;
        }

        if (msg.ok) {
          entry.resolve(msg.data);
        } else {
          entry.reject(new Error(String(msg.error ?? "Foundry returned an unknown error")));
        }
        return;
      }

      if (role === "mcp-proxy" && msg.type === "request" && typeof msg.id === "string" && typeof msg.action === "string") {
        if (!this.foundrySocket || this.foundrySocket.readyState !== WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: "response",
              id: msg.id,
              ok: false,
              error: "Foundry VTT GM browser session is not connected."
            })
          );
          return;
        }

        const forwardId = crypto.randomUUID();
        const timer = setTimeout(() => {
          this.pending.delete(forwardId);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: "Foundry request timed out." }));
          }
        }, this.config.requestTimeoutMs);

        this.pending.set(forwardId, {
          resolve: () => {},
          reject: () => {},
          timer,
          proxySocket: ws,
          proxyOriginalId: msg.id
        });

        this.foundrySocket.send(
          JSON.stringify({ type: "request", id: forwardId, action: msg.action, params: msg.params ?? {} })
        );
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (ws === this.foundrySocket) {
        console.error("[foundry-mayo-mcp] Foundry GM session disconnected.");
        this.foundrySocket = null;
        this.foundryMeta = null;
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          if (entry.proxySocket?.readyState === WebSocket.OPEN) {
            entry.proxySocket.send(
              JSON.stringify({ type: "response", id: entry.proxyOriginalId, ok: false, error: "Foundry disconnected" })
            );
          } else {
            entry.reject(new Error("Foundry GM session disconnected mid-request."));
          }
        }
      }
    });
  }

  private startProxyClient(): Promise<void> {
    return new Promise((resolve, reject) => {
      const useTls = Boolean(this.config.tlsCert && this.config.tlsKey);
      const url = `${useTls ? "wss" : "ws"}://${this.config.host}:${this.config.port}`;
      const ws = new WebSocket(url, {
        maxPayload: MAX_PAYLOAD_BYTES,
        rejectUnauthorized: false
      });

      let settled = false;

      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "auth", role: "mcp-proxy", apiKey: this.config.apiKey }));
      });

      ws.on("message", (raw) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === "auth_ok") {
          this.proxySocket = ws;
          if (msg.foundryMeta) {
            this.foundryMeta = msg.foundryMeta as FoundrySessionMeta;
          }
          if (!settled) {
            settled = true;
            resolve();
          }
          return;
        }
        if (msg.type === "auth_error") {
          const err = new Error(`Proxy auth failed: ${String(msg.error)}`);
          if (!settled) {
            settled = true;
            reject(err);
          }
          return;
        }
        if (msg.type === "response" && typeof msg.id === "string") {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.ok) entry.resolve(msg.data);
          else entry.reject(new Error(String(msg.error ?? "Foundry error")));
        }
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.on("close", () => {
        if (this.proxySocket === ws) {
          this.proxySocket = null;
        }
      });
    });
  }

  public async request<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const targetSocket = this.mode === "primary" ? this.foundrySocket : this.proxySocket;
    if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Foundry VTT GM browser session is not connected to ${this.getSessionInfo().bridgeUrl}. ` +
          `Open your Foundry world in Chrome as GM with the "Foundry Mayo MCP Bridge" module enabled and your API key configured.`
      );
    }

    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Foundry action "${action}" timed out after ${this.config.requestTimeoutMs}ms.`));
      }, this.config.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer
      });

      targetSocket.send(JSON.stringify({ type: "request", id, action, params }));
    });
  }

  public async close(): Promise<void> {
    this.mode = "stopped";
    this.foundrySocket?.close();
    this.proxySocket?.close();
    this.wss?.close();
    this.httpServer?.close();
  }
}
