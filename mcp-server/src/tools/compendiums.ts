import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { dnd5eActionSchema, dnd5eShorthandSchema, normalizeActionsMarkdown } from "./actors.js";
import { jsonResult } from "./helpers.js";

export function registerCompendiumTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_compendiums",
    "List all installed Compendium packs (including D&D 5e SRD, Dark Matter 5e, and custom world compendiums).",
    {
      type: z.enum(["Actor", "Item", "JournalEntry", "Scene", "RollTable", "Macro", "Playlist", "ActiveEffect"]).optional()
    },
    async (params) => jsonResult(await bridge.request("compendiums.list", params))
  );

  server.tool(
    "foundry_search_compendium",
    "Search across Compendium packs (or a specific packId) for monsters, items, spells, ships, journals, or scenes.",
    {
      query: z.string().optional().describe("Name substring to search for"),
      packId: z.string().optional().describe("Specific compendium collection ID (e.g., 'mage-hand-press-dark-matter.monsters')"),
      type: z.enum(["Actor", "Item", "JournalEntry", "Scene", "RollTable", "Macro", "Playlist", "ActiveEffect"]).optional(),
      limit: z.number().int().min(1).max(2000).optional(),
      fields: z
        .array(z.string())
        .optional()
        .describe("Optional extra index fields to include (e.g., ['system.details.cr', 'folder'])"),
      compact: z
        .boolean()
        .optional()
        .describe("Lift repeated pack labels to a top-level packs map (default true; false returns legacy flat rows)"),
      includeImg: z
        .boolean()
        .optional()
        .describe("Include img path on each compact row (default false)")
    },
    async ({ compact = true, includeImg = false, ...rest }) =>
      jsonResult(await bridge.request("compendiums.search", { ...rest, compact, includeImg }))
  );

  server.tool(
    "foundry_get_compendium_document",
    "Inspect one or more Compendium documents (Actor, Item, Spell, Scene, RollTable, etc.) without importing them. Defaults to compact 'summary' view; pass view='full' for raw Foundry data.",
    {
      uuid: z.string().optional().describe("Compendium UUID returned by foundry_search_compendium"),
      uuids: z.array(z.string()).max(25).optional().describe("Batch inspect multiple Compendium UUIDs in one call"),
      packId: z.string().optional(),
      documentId: z.string().optional(),
      includeItems: z.boolean().optional().describe("Include full embedded Item objects when view='full' (default true)"),
      view: z
        .enum(["summary", "full"])
        .optional()
        .describe("Detail level: 'summary' (default, compact statblock/item/scene/table digest) or 'full' (complete document minus internal bookkeeping)")
    },
    async ({ uuids, view = "summary", ...rest }) => {
      if (Array.isArray(uuids) && uuids.length > 0) {
        const calls = uuids.map((u) => ({
          action: "compendiums.get",
          params: { uuid: u, view, includeItems: rest.includeItems }
        }));
        return jsonResult(await bridge.request("batch.execute", { calls }));
      }
      return jsonResult(await bridge.request("compendiums.get", { ...rest, view }));
    }
  );

  server.tool(
    "foundry_create_compendium",
    "Create a new world-level Compendium pack (idempotent: returns existing pack if label/name already exists).",
    {
      label: z.string().describe("Display name of the compendium pack (e.g., 'DarkMatter Generated')"),
      name: z.string().optional().describe("Optional machine slug (auto-generated from label if omitted)"),
      type: z.enum(["Actor", "Item", "JournalEntry", "Scene", "RollTable", "Macro", "Playlist", "ActiveEffect"]).default("Actor"),
      system: z.string().optional().describe("Optional system ID (defaults to current world system, e.g., 'dnd5e')"),
      folderName: z.string().optional().describe("Optional Compendium sidebar folder name to organize related packs together"),
      folderColor: z.string().optional().describe("Optional hex color for newly created Compendium sidebar folder")
    },
    async (params) => jsonResult(await bridge.request("compendiums.create_pack", params))
  );

  server.tool(
    "foundry_upsert_compendium_actor",
    "Create or replace an Actor directly inside an unlocked world Compendium pack, with optional compendium folders, dnd5e/Dark Matter statblock shorthand, clickable actions, and embedded Compendium items/spells.",
    {
      packId: z.string().describe("Target world compendium collection ID or exact label (e.g., 'world.darkmatter-generated' or 'DarkMatter Generated')"),
      documentId: z.string().optional().describe("Optional existing compendium Actor ID to replace"),
      name: z.string(),
      type: z.string().optional().describe("Actor type (defaults to 'npc')"),
      img: z.string().optional().describe("Foundry Data/ or core icon path for portrait/token"),
      folderPath: z.string().optional().describe("Nested folder path inside the compendium (e.g., 'Generic Races' or 'Missing NPCs')"),
      folderColor: z.string().optional().describe("Optional hex color for newly created compendium folder"),
      shorthand: dnd5eShorthandSchema,
      system: z.record(z.unknown()).optional().describe("Raw Foundry system data overrides"),
      prototypeToken: z.record(z.unknown()).optional(),
      actions: z.array(dnd5eActionSchema).optional().describe("Friendly dnd5e v5 actions, attacks, saves, heals, reactions, and traits"),
      compendiumItemUuids: z.array(z.string()).optional().describe("Existing Compendium Item/Spell UUIDs to embed onto this actor"),
      items: z.array(z.record(z.unknown())).optional().describe("Optional raw embedded Item objects"),
      overwrite: z.boolean().optional().describe("Replace if an actor with the same name already exists in the pack (default true)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag for easy audit/revert (e.g., 'darkmatter-5e-v1')"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ shorthand, actions, ...rest }) => {
      const normalizedShorthand = shorthand
        ? {
            ...shorthand,
            biography: shorthand.biography ? markdownToFoundryHtml(shorthand.biography) : undefined
          }
        : undefined;

      return jsonResult(
        await bridge.request("compendiums.upsert_actor", {
          ...rest,
          shorthand: normalizedShorthand,
          actions: normalizeActionsMarkdown(actions)
        })
      );
    }
  );

  server.tool(
    "foundry_upsert_compendium_item",
    "Create or replace a draggable dnd5e / Dark Matter Item (loot, consumable, weapon, equipment, tool, relic) directly inside an unlocked world Item Compendium pack, returning its clickable @UUID reference.",
    {
      packId: z.string().describe("Target world Item compendium collection ID or exact label (e.g., 'world.darkmatter-generated-loot')"),
      documentId: z.string().optional().describe("Optional existing compendium Item ID to replace"),
      name: z.string(),
      type: z.enum(["loot", "consumable", "weapon", "equipment", "tool", "container"]).default("loot"),
      img: z.string().optional().describe("Foundry Data/ or core icon path"),
      folderPath: z.string().optional().describe("Nested folder path inside the Item compendium (e.g., 'Loot/Relics & Plot Items')"),
      folderColor: z.string().optional().describe("Optional hex color for newly created compendium folder"),
      description: z.string().optional().describe("Markdown or HTML item description"),
      quantity: z.number().int().min(1).optional(),
      weight: z.union([z.number(), z.record(z.unknown())]).optional().describe("Weight in lbs (number) or Foundry weight object"),
      price: z.union([z.number(), z.record(z.unknown())]).optional().describe("Value in gp/credits (number) or { value, denomination }"),
      rarity: z.enum(["", "common", "uncommon", "rare", "veryRare", "legendary", "artifact"]).optional(),
      subtype: z.string().optional().describe("Item subtype (e.g., 'potion', 'trinket', 'art', 'gear', 'simpleM', 'martialR', 'ammo')"),
      properties: z.array(z.string()).optional().describe("Item properties (e.g., ['mgc', 'fin', 'thr'])"),
      uses: z
        .object({
          max: z.union([z.number(), z.string()]),
          period: z.string().optional(),
          autoDestroy: z.boolean().optional()
        })
        .optional(),
      action: dnd5eActionSchema.optional().describe("Optional clickable dnd5e v5 activity (e.g., healing roll, grenade save, weapon attack)"),
      system: z.record(z.unknown()).optional().describe("Optional raw Foundry system overrides"),
      overwrite: z.boolean().optional().describe("Replace if an item with the same name already exists in the pack (default true)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ description, action, ...rest }) => {
      const descriptionHtml = description ? markdownToFoundryHtml(description) : "";
      const normalizedAction = action
        ? {
            ...action,
            descriptionHtml: action.description ? markdownToFoundryHtml(action.description) : descriptionHtml
          }
        : undefined;
      return jsonResult(
        await bridge.request("compendiums.upsert_item", {
          ...rest,
          descriptionHtml,
          action: normalizedAction
        })
      );
    }
  );

  server.tool(
    "foundry_upsert_compendium_scene",
    "Save or update a world Scene inside an unlocked world Scene Compendium pack (e.g., 'world.darkmatter-ship-interiors') while preserving its UUID on overwrite and optionally stripping tokens/notes/regions for clean reusable templates.",
    {
      packId: z.string().describe("Target world Scene compendium collection ID or exact label (e.g., 'world.darkmatter-ship-interiors')"),
      sceneId: z.string().optional().describe("Source world Scene ID or name (defaults to active/viewed scene)"),
      documentId: z.string().optional().describe("Optional existing compendium Scene ID to update"),
      name: z.string().optional().describe("Optional template name override (defaults to source scene name)"),
      folderPath: z.string().optional().describe("Nested folder path inside the Scene compendium (e.g., 'Hegemony/Corvette')"),
      folderColor: z.string().optional().describe("Optional hex color for newly created compendium folder"),
      stripTokens: z.boolean().optional().describe("Remove tokens from the archived template (default true)"),
      stripNotes: z.boolean().optional().describe("Remove map notes from the archived template (default false)"),
      stripRegions: z.boolean().optional().describe("Remove region triggers/teleports from the archived template (default false)"),
      overwrite: z.boolean().optional().describe("Update existing entry with same ID/name while keeping UUID (default true)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async (params) => jsonResult(await bridge.request("compendiums.upsert_scene", params))
  );

  server.tool(
    "foundry_delete_compendium_document",
    "Delete a document from an unlocked world Compendium pack.",
    {
      packId: z.string(),
      documentId: z.string()
    },
    async (params) => jsonResult(await bridge.request("compendiums.delete_doc", params))
  );

  server.tool(
    "foundry_import_from_compendium",
    "Import a Compendium document (Actor, Item, JournalEntry, Scene, etc.) into the Foundry world and optionally place it in a sidebar folder.",
    {
      uuid: z.string().optional().describe("Compendium UUID returned by foundry_search_compendium"),
      packId: z.string().optional(),
      documentId: z.string().optional(),
      folderPath: z.string().optional().describe("Destination sidebar folder path (auto-created if missing)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag for safe rollback"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async (params) => jsonResult(await bridge.request("compendiums.import", params))
  );
}
