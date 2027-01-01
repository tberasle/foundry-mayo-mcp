import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerPlaylistTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_manage_playlists",
    "List, inspect, create/update, assign to scenes, play, stop, or delete Foundry Playlists and low-volume background music tracks (default volume 0.15).",
    {
      operation: z.enum(["list", "get", "createOrUpdate", "assignToScene", "play", "stop", "delete"]),
      playlistId: z.string().optional().describe("Existing Playlist ID or exact name"),
      name: z.string().optional().describe("Playlist display name (required for createOrUpdate if playlistId omitted)"),
      description: z.string().optional(),
      folderPath: z.string().optional().describe("Sidebar folder path (e.g., 'Generated Systems/Sirocco Reach')"),
      folderColor: z.string().optional(),
      includeSounds: z.boolean().optional().describe("Include full sounds array per playlist on operation='list' (default false; returns soundCount)"),
      mode: z.number().int().optional().describe("Foundry playlist mode: 0=sequential, 1=shuffle, 2=simultaneous, -1=disabled"),
      fade: z.number().int().min(0).optional().describe("Crossfade duration in ms (default 1500)"),
      sounds: z
        .array(
          z.object({
            name: z.string().optional().describe("Track display name"),
            path: z.string().describe("Foundry Data/ audio path (e.g., 'modules/tabletop-rpg-music/music/DesertPlanet.mp3')"),
            volume: z
              .number()
              .min(0)
              .max(1)
              .optional()
              .describe("Low non-invasive background volume 0.0-1.0 (default 0.15; keep between 0.10-0.20)"),
            repeat: z.boolean().optional().describe("Loop continuously (default true)"),
            fade: z.number().int().min(0).optional(),
            description: z.string().optional()
          })
        )
        .optional()
        .describe("Tracks to add/update in the playlist (operation='createOrUpdate')"),
      sceneId: z.string().optional().describe("Target Scene ID or exact name (operation='assignToScene')"),
      soundId: z.string().optional().describe("Specific PlaylistSound ID for assignToScene / play"),
      soundName: z.string().optional().describe("Specific PlaylistSound name substring for assignToScene / play"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ includeSounds, ...rest }) => {
      const effIncludeSounds = rest.operation === "list" ? (includeSounds ?? false) : includeSounds;
      return jsonResult(
        await bridge.request("playlists.manage", {
          ...rest,
          ...(effIncludeSounds !== undefined ? { includeSounds: effIncludeSounds } : {})
        })
      );
    }
  );
}
