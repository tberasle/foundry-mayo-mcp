import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerTokenTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_tokens",
    "List all tokens placed on a Foundry Scene.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)")
    },
    async (params) => jsonResult(await bridge.request("tokens.list", params))
  );

  server.tool(
    "foundry_place_tokens",
    "Populate one or more Actors onto a Foundry Scene as Tokens using normalized (0.0-1.0), grid (col/row), or pixel coordinates.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)"),
      coordMode: z.enum(["normalized", "grid", "pixel"]).optional().describe("Default coordinate mode (default 'normalized')"),
      tokens: z
        .array(
          z.object({
            actorId: z.string().optional().describe("Actor ID"),
            actorName: z.string().optional().describe("Actor exact name (if actorId not provided)"),
            name: z.string().optional().describe("Optional custom token display name"),
            x: z.number(),
            y: z.number(),
            coordMode: z.enum(["normalized", "grid", "pixel"]).optional(),
            hidden: z.boolean().optional().describe("Start hidden from players (default false)"),
            disposition: z.number().int().min(-1).max(1).optional().describe("-1=hostile, 0=neutral, 1=friendly"),
            elevation: z.number().optional(),
            rotation: z.number().optional(),
            cueTag: z.string().optional().describe("Optional stable tag for Scene Cues / story-trigger reveal targeting")
          })
        )
        .min(1)
    },
    async (params) => jsonResult(await bridge.request("tokens.place", params))
  );

  server.tool(
    "foundry_move_token",
    "Move an existing Token on a Scene to a new position.",
    {
      sceneId: z.string().optional(),
      tokenId: z.string(),
      x: z.number(),
      y: z.number(),
      coordMode: z.enum(["normalized", "grid", "pixel"]).optional(),
      animate: z.boolean().optional()
    },
    async (params) => jsonResult(await bridge.request("tokens.move", params))
  );

  server.tool(
    "foundry_update_token",
    "Update properties on a placed Token (e.g., hidden, elevation, disposition, light, name).",
    {
      sceneId: z.string().optional(),
      tokenId: z.string(),
      updates: z.record(z.unknown())
    },
    async (params) => jsonResult(await bridge.request("tokens.update", params))
  );

  server.tool(
    "foundry_delete_token",
    "Remove one or more Tokens from a Scene.",
    {
      sceneId: z.string().optional(),
      tokenIds: z.array(z.string()).min(1)
    },
    async (params) => jsonResult(await bridge.request("tokens.delete", params))
  );
}
