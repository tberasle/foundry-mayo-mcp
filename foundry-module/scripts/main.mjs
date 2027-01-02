import { MODULE_ID } from "./utils.mjs";
import { MayoBridgeClient } from "./bridge-client.mjs";
import { registerCustomHandler, listRegisteredActions } from "./handlers/index.mjs";
import { registerSystemAdapter, getSystemAdapter } from "./adapters/index.mjs";
import { transitApi } from "./transit-engine.mjs";
import { sensorApi } from "./sensor-engine.mjs";
import { broadcastApi } from "./broadcast-engine.mjs";
import { regionApi } from "./region-engine.mjs";
import { cueApi } from "./cue-engine.mjs";
import {
  registerSessionLogSettings,
  registerSessionLogHooks,
  recordSessionEvent,
  getSessionLogEntries,
  clearSessionLog
} from "./session-logger.mjs";

const bridge = new MayoBridgeClient();

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, "enabled", {
    name: "FOUNDRY_MAYO_MCP.Settings.EnabledName",
    hint: "FOUNDRY_MAYO_MCP.Settings.EnabledHint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true,
    onChange: (val) => (val ? bridge.restart() : bridge.stop())
  });

  game.settings.register(MODULE_ID, "bridgeUrl", {
    name: "FOUNDRY_MAYO_MCP.Settings.BridgeUrlName",
    hint: "FOUNDRY_MAYO_MCP.Settings.BridgeUrlHint",
    scope: "client",
    config: true,
    type: String,
    default: "ws://127.0.0.1:31415",
    onChange: () => bridge.restart()
  });

  // Stored in client scope (browser localStorage only) so players never receive the GM's API key!
  game.settings.register(MODULE_ID, "apiKey", {
    name: "FOUNDRY_MAYO_MCP.Settings.ApiKeyName",
    hint: "FOUNDRY_MAYO_MCP.Settings.ApiKeyHint",
    scope: "client",
    config: true,
    type: String,
    default: "",
    onChange: () => bridge.restart()
  });

  game.settings.register(MODULE_ID, "allowScriptExecution", {
    name: "FOUNDRY_MAYO_MCP.Settings.AllowScriptName",
    hint: "FOUNDRY_MAYO_MCP.Settings.AllowScriptHint",
    scope: "client",
    config: true,
    type: Boolean,
    default: false
  });

  game.settings.register(MODULE_ID, "defaultUploadRoot", {
    name: "FOUNDRY_MAYO_MCP.Settings.UploadRootName",
    hint: "FOUNDRY_MAYO_MCP.Settings.UploadRootHint",
    scope: "world",
    config: true,
    type: String,
    default: "assets/foundry-mayo-mcp"
  });

  game.settings.register(MODULE_ID, "showStatusNotifications", {
    name: "FOUNDRY_MAYO_MCP.Settings.NotificationsName",
    hint: "FOUNDRY_MAYO_MCP.Settings.NotificationsHint",
    scope: "client",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "partyShipActorId", {
    name: "FOUNDRY_MAYO_MCP.Settings.PartyShipActorName",
    hint: "FOUNDRY_MAYO_MCP.Settings.PartyShipActorHint",
    scope: "world",
    config: true,
    type: String,
    default: ""
  });

  game.settings.register(MODULE_ID, "partyShipSceneId", {
    name: "FOUNDRY_MAYO_MCP.Settings.PartyShipSceneName",
    hint: "FOUNDRY_MAYO_MCP.Settings.PartyShipSceneHint",
    scope: "world",
    config: true,
    type: String,
    default: ""
  });

  game.settings.register(MODULE_ID, "partyActorFolder", {
    name: "FOUNDRY_MAYO_MCP.Settings.PartyActorFolderName",
    hint: "FOUNDRY_MAYO_MCP.Settings.PartyActorFolderHint",
    scope: "world",
    config: true,
    type: String,
    default: "PCs"
  });

  game.settings.register(MODULE_ID, "partyShipState", {
    scope: "world",
    config: false,
    type: Object,
    default: {}
  });

  registerSessionLogSettings();
  sensorApi.registerInit();
  broadcastApi.registerInit();
});

Hooks.once("ready", () => {
  const mod = game.modules.get(MODULE_ID);
  if (mod) {
    mod.api = {
      bridge,
      getStatus: () => bridge.getStatus(),
      reconnect: () => bridge.restart(),
      disconnect: () => bridge.stop(),
      registerHandler: registerCustomHandler,
      listActions: listRegisteredActions,
      registerSystemAdapter,
      getSystemAdapter,
      transit: transitApi,
      sensors: sensorApi,
      broadcast: broadcastApi,
      regions: regionApi,
      cues: cueApi,
      sessionLog: {
        record: recordSessionEvent,
        get: getSessionLogEntries,
        clear: clearSessionLog
      }
    };
  }

  transitApi.registerSocketListener();
  sensorApi.registerReady();
  broadcastApi.registerReady();
  regionApi.registerSocketListener();
  registerSessionLogHooks();

  if (game.user?.isGM) {
    bridge.start();
  }
});
