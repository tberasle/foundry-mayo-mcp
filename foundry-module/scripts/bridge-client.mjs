import { MODULE_ID } from "./utils.mjs";
import { handleAction } from "./handlers/index.mjs";

export class MayoBridgeClient {
  constructor() {
    this.ws = null;
    this.connected = false;
    this.authenticated = false;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.reconnectDelayMs = 2000;
    this.maxReconnectDelayMs = 30000;
    this.intentionallyClosed = false;
  }

  getStatus() {
    return {
      enabled: game.settings.get(MODULE_ID, "enabled"),
      bridgeUrl: game.settings.get(MODULE_ID, "bridgeUrl"),
      hasApiKey: Boolean(game.settings.get(MODULE_ID, "apiKey")),
      connected: this.connected,
      authenticated: this.authenticated
    };
  }

  start() {
    if (!game.user?.isGM) return;
    if (!game.settings.get(MODULE_ID, "enabled")) return;

    const apiKey = (game.settings.get(MODULE_ID, "apiKey") ?? "").trim();
    if (!apiKey) {
      console.warn(
        `[${MODULE_ID}] No API key configured yet. Open Module Settings -> Foundry Mayo MCP Bridge and paste your API key.`
      );
      return;
    }

    this.intentionallyClosed = false;
    this._connect();
  }

  stop() {
    this.intentionallyClosed = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    if (this.ws) {
      try {
        this.ws.close(1000, "Client stopped");
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connected = false;
    this.authenticated = false;
  }

  restart() {
    this.stop();
    this.reconnectDelayMs = 2000;
    this.start();
  }

  _notify(level, message) {
    if (!game.settings.get(MODULE_ID, "showStatusNotifications")) return;
    ui.notifications?.[level]?.(`[Mayo MCP] ${message}`);
  }

  _connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const url = (game.settings.get(MODULE_ID, "bridgeUrl") ?? "ws://127.0.0.1:31415").trim();
    const apiKey = (game.settings.get(MODULE_ID, "apiKey") ?? "").trim();
    if (!url || !apiKey) return;

    try {
      this.ws = new WebSocket(url);
    } catch (err) {
      console.error(`[${MODULE_ID}] Failed to open WebSocket to ${url}:`, err);
      this._scheduleReconnect();
      return;
    }

    this.ws.addEventListener("open", () => {
      this.connected = true;
      this.reconnectDelayMs = 2000;

      // Authenticate over the socket message channel (keeps key out of URL query strings/history)
      const activeModules = Array.from(game.modules.values())
        .filter((m) => m.active)
        .map((m) => ({ id: m.id, title: m.title, version: m.version }));

      this._send({
        type: "auth",
        role: "foundry",
        apiKey,
        meta: {
          worldId: game.world.id,
          worldTitle: game.world.title,
          systemId: game.system.id,
          systemTitle: game.system.title,
          systemVersion: game.system.version,
          foundryVersion: game.version,
          userId: game.user.id,
          userName: game.user.name,
          origin: window.location.origin,
          activeModulesCount: activeModules.length,
          darkMatterDetected: activeModules.some((m) => m.id.toLowerCase().includes("dark-matter") || m.id.toLowerCase().includes("darkmatter"))
        }
      });

      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this._send({ type: "ping", ts: Date.now() });
        }
      }, 25000);
    });

    this.ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === "auth_ok") {
        this.authenticated = true;
        console.info(`[${MODULE_ID}] Connected and authenticated to local MCP bridge (${url}).`);
        this._notify("info", "Connected to local MCP server.");
        return;
      }

      if (msg.type === "auth_error") {
        this.authenticated = false;
        console.error(`[${MODULE_ID}] Authentication rejected: ${msg.error}`);
        this._notify("error", `Bridge auth failed: ${msg.error}`);
        this.intentionallyClosed = true;
        this.ws?.close(4001, "Auth failed");
        return;
      }

      if (msg.type === "pong") {
        return;
      }

      if (msg.type === "request" && msg.id && msg.action) {
        try {
          const data = await handleAction(msg.action, msg.params ?? {});
          this._send({ type: "response", id: msg.id, ok: true, data });
        } catch (err) {
          console.error(`[${MODULE_ID}] Action "${msg.action}" failed:`, err);
          this._send({
            type: "response",
            id: msg.id,
            ok: false,
            error: err?.message ?? String(err)
          });
        }
      }
    });

    this.ws.addEventListener("close", (ev) => {
      const wasAuth = this.authenticated;
      this.connected = false;
      this.authenticated = false;
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.ws = null;

      if (wasAuth && !this.intentionallyClosed) {
        this._notify("warn", `Disconnected from local MCP server (code ${ev.code}). Reconnecting...`);
      }
      if (!this.intentionallyClosed) {
        this._scheduleReconnect();
      }
    });

    this.ws.addEventListener("error", () => {
      // Close event handles reconnect cleanly without spamming console
    });
  }

  _send(payload) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  _scheduleReconnect() {
    clearTimeout(this.reconnectTimer);
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 1.5, this.maxReconnectDelayMs);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }
}
