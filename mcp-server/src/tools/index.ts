import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FoundryBridge } from "../ws-bridge.js";
import { registerWorldTools } from "./world.js";
import { registerFileTools } from "./files.js";
import { registerFolderTools } from "./folders.js";
import { registerSceneTools } from "./scenes.js";
import { registerRegionTools } from "./regions.js";
import { registerNoteTools } from "./notes.js";
import { registerJournalTools } from "./journals.js";
import { registerActorTools } from "./actors.js";
import { registerTokenTools } from "./tokens.js";
import { registerCompendiumTools } from "./compendiums.js";
import { registerPlaylistTools } from "./playlists.js";
import { registerRollTableTools } from "./rolltables.js";
import { registerLevelTools } from "./levels.js";
import { registerSensorTools } from "./sensors.js";
import { registerBroadcastTools } from "./broadcast.js";
import { registerCueTools } from "./cues.js";
import { registerCustomTools } from "./custom.js";

export function registerAllTools(server: McpServer, bridge: FoundryBridge, defaultUploadDir: string) {
  registerWorldTools(server, bridge);
  registerFileTools(server, bridge, defaultUploadDir);
  registerFolderTools(server, bridge);
  registerSceneTools(server, bridge, defaultUploadDir);
  registerRegionTools(server, bridge);
  registerNoteTools(server, bridge);
  registerJournalTools(server, bridge);
  registerActorTools(server, bridge, defaultUploadDir);
  registerTokenTools(server, bridge);
  registerCompendiumTools(server, bridge);
  registerPlaylistTools(server, bridge);
  registerRollTableTools(server, bridge);
  registerLevelTools(server, bridge);
  registerSensorTools(server, bridge);
  registerBroadcastTools(server, bridge);
  registerCueTools(server, bridge);
  registerCustomTools(server, bridge);
}
