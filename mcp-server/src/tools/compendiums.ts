import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerCompendiumTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_compendiums",
    "List all installed Compendium packs (including D&D 5e SRD and Dark Matter 5e compendiums).",
    {
      type: z.enum(["Actor", "Item", "JournalEntry", "Scene", "RollTable", "Macro"]).optional()
    },
    async (params) => jsonResult(await bridge.request("compendiums.list", params))
  );

  server.tool(
    "foundry_search_compendium",
    "Search across Compendium packs (or a specific packId) for monsters, items, spells, ships, journals, or scenes.",
    {
      query: z.string().optional().describe("Name substring to search for"),
      packId: z.string().optional().describe("Specific compendium collection ID (e.g., 'dnd5e.monsters')"),
      type: z.enum(["Actor", "Item", "JournalEntry", "Scene", "RollTable", "Macro"]).optional(),
      limit: z.number().int().min(1).max(100).optional()
    },
    async (params) => jsonResult(await bridge.request("compendiums.search", params))
  );

  server.tool(
    "foundry_import_from_compendium",
    "Import a Compendium document (Actor, Item, JournalEntry, Scene, etc.) into the Foundry world and optionally place it in a sidebar folder.",
    {
      uuid: z.string().optional().describe("Compendium UUID returned by foundry_search_compendium"),
      packId: z.string().optional(),
      documentId: z.string().optional(),
      folderPath: z.string().optional().describe("Destination sidebar folder path (auto-created if missing)")
    },
    async (params) => jsonResult(await bridge.request("compendiums.import", params))
  );
}
