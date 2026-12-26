import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

const noteLandmarkSchema = z.object({
  label: z.string().describe("Pin label shown on the map and used as the linked JournalEntryPage title"),
  description: z
    .string()
    .optional()
    .describe("Rich room/landmark description in Markdown or HTML (automatically saved as a linked JournalEntryPage)"),
  x: z.number().describe("X coordinate (0.0..1.0 in normalized mode, column in grid mode, or pixels in pixel mode)"),
  y: z.number().describe("Y coordinate (0.0..1.0 in normalized mode, row in grid mode, or pixels in pixel mode)"),
  coordMode: z.enum(["normalized", "grid", "pixel"]).optional().describe("Override coordinate mode for this pin"),
  preset: z
    .enum(["start", "area", "loot", "hazard", "encounter", "secret"])
    .optional()
    .describe("GM 6-icon taxonomy preset (sets icon, iconTint, iconSize; explicit fields override)"),
  icon: z
    .string()
    .optional()
    .describe(
      "Valid Foundry core SVG icon path (e.g., 'icons/svg/book.svg', 'icons/svg/chest.svg', 'icons/svg/skull.svg', 'icons/svg/bones.svg', 'icons/svg/door-closed-outline.svg', 'icons/svg/up.svg', 'icons/svg/padlock.svg', 'icons/svg/lightning.svg', 'icons/svg/target.svg', 'icons/svg/hazard.svg')"
    ),
  iconTint: z.string().optional().describe("Hex tint color (e.g., '#ffd700')"),
  iconSize: z.number().int().optional(),
  fontSize: z.number().int().optional(),
  textColor: z.string().optional(),
  global: z.boolean().optional().describe("Always visible to players regardless of fog of war (default false)"),
  entryId: z.string().optional().describe("Optional existing JournalEntry ID to link instead of auto-creating"),
  pageId: z.string().optional().describe("Optional existing JournalEntryPage ID to link")
});

export function registerNoteTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_place_map_notes",
    "Auto-place labeled Map Note pins on a Foundry Scene and automatically create linked JournalEntry pages for each landmark description. Supports normalized (0.0-1.0) coordinates directly from image inspection and handles Foundry canvas padding automatically.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)"),
      journalId: z.string().optional().describe("Existing JournalEntry ID to append pages to"),
      journalName: z.string().optional().describe("Name for the auto-created JournalEntry (default: '<Scene Name> — Map Notes')"),
      journalFolderPath: z.string().optional().describe("Sidebar folder path for the JournalEntry (e.g., 'Campaign/Map Notes')"),
      coordMode: z
        .enum(["normalized", "grid", "pixel"])
        .optional()
        .describe("Coordinate system for x/y: 'normalized' (0..1 across the map image, default), 'grid' (col/row), or 'pixel'"),
      defaultIcon: z.string().optional().describe("Default Foundry SVG icon path (default 'icons/svg/book.svg')"),
      defaultIconSize: z.number().int().optional().describe("Default pin icon size in px (default 40)"),
      defaultFontSize: z.number().int().optional().describe("Default pin label font size (default 36)"),
      defaultGlobal: z.boolean().optional().describe("Default global visibility (default false)"),
      replacePages: z
        .boolean()
        .optional()
        .describe("If true, delete existing JournalEntryPages on the target map-notes journal before batch-creating the new pages (default false; upserts by page name)"),
      linkToScene: z
        .boolean()
        .optional()
        .describe("Bind the target journal as the Scene's native Journal Notes (default false)"),
      notes: z.array(noteLandmarkSchema).min(1).describe("Landmarks to label and pin onto the map"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ notes, ...rest }) => {
      const preparedNotes = notes.map((n) => ({
        ...n,
        contentHtml: n.description ? markdownToFoundryHtml(n.description) : undefined
      }));
      return jsonResult(
        await bridge.request("notes.place", {
          ...rest,
          notes: preparedNotes
        })
      );
    }
  );

  server.tool(
    "foundry_list_map_notes",
    "List all Map Note pins on a Foundry Scene.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)")
    },
    async (params) => jsonResult(await bridge.request("notes.list", params))
  );

  server.tool(
    "foundry_update_map_note",
    "Move or edit an existing Map Note pin on a scene.",
    {
      sceneId: z.string().optional(),
      noteId: z.string().describe("Embedded Note ID on the scene"),
      x: z.number().optional(),
      y: z.number().optional(),
      coordMode: z.enum(["normalized", "grid", "pixel"]).optional(),
      updates: z.record(z.unknown()).optional().describe("Additional Note document fields (e.g., text, iconSize, global)")
    },
    async (params) => jsonResult(await bridge.request("notes.update", params))
  );

  server.tool(
    "foundry_delete_map_note",
    "Delete one or more Map Note pins from a scene.",
    {
      sceneId: z.string().optional(),
      noteIds: z.array(z.string()).min(1)
    },
    async (params) => jsonResult(await bridge.request("notes.delete", params))
  );
}
