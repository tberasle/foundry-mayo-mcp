import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

const regionPresetSchema = z
  .object({
    type: z
      .enum(["story-trigger", "hazard-zone", "indoor-shelter", "console-switch", "level-link"])
      .describe("Declarative v14 Region preset"),
    once: z.boolean().optional().describe("Trigger once per reset (default true for story-trigger, false for console-switch)"),
    onlyParty: z.boolean().optional().describe("Only fire for player-owned tokens (default true)"),
    pause: z.boolean().optional().describe("Pause game on enter (story-trigger)"),
    scrollingText: z.string().optional().describe("Floating canvas scrolling text on enter"),
    textColor: z.string().optional().describe("Hex color for scrollingText"),
    gmWhisper: z.string().optional().describe("GM-only whisper cue in Markdown/HTML"),
    playerText: z.string().optional().describe("Public read-aloud card in Markdown/HTML (story-trigger)"),
    cueKey: z.string().optional().describe("Optional Scene Cue key to trigger on activation"),
    revealTokenTags: z.array(z.string()).optional().describe("Optional token cueTags to unhide on enter"),
    sfx: z.string().optional().describe("Optional Foundry Data/ SFX audio path"),
    sfxVolume: z.number().min(0).max(1).optional(),
    movementMultiplier: z.number().min(0.25).max(10).optional().describe("Movement cost multiplier for hazard-zone (e.g. 2 for difficult terrain)"),
    difficultTerrain: z.boolean().optional().describe("Shorthand for movementMultiplier=2 (hazard-zone)"),
    hazardPrompt: z.string().optional().describe("Short hazard reminder for GM whisper"),
    saveCheck: z.string().optional().describe("Clickable save/check enricher (e.g., '[[/save ability=con dc=14]]')"),
    darknessModifier: z.number().min(-1).max(1).optional().describe("Optional indoor darkness adjustment (indoor-shelter)"),
    darknessMode: z.number().int().min(0).max(2).optional(),
    targetRegionTag: z.string().optional().describe("Linked regionTag to enable/disable/toggle (console-switch)"),
    targetRegionId: z.string().optional().describe("Linked region ID (console-switch)"),
    action: z.enum(["disable", "enable", "toggle"]).optional().describe("Action on target region (default 'toggle')"),
    choice: z.boolean().optional().describe("Prompt player before activating (console-switch / level-link)"),
    prompt: z.string().optional().describe("Confirmation prompt text (console-switch)"),
    label: z.string().optional().describe("Display label (console-switch)"),
    destinationLevelId: z.string().optional().describe("Target v14 Level ID (level-link)"),
    destinationLevelName: z.string().optional().describe("Target v14 Level name (level-link)"),
    disabled: z.boolean().optional()
  })
  .optional()
  .describe("Optional high-level Foundry v14 Region preset (story-trigger, hazard-zone, indoor-shelter, console-switch, level-link)");

const regionShapeSchema = z.object({
  type: z.enum(["rectangle", "ellipse", "polygon"]).optional().describe("Shape geometry type (default 'rectangle')"),
  coordMode: z
    .enum(["normalized", "grid", "pixel"])
    .optional()
    .describe("Coordinate mode: 'normalized' (0..1 across map image, default), 'grid' (col/row), or 'pixel'"),
  x: z.number().optional().describe("Center X (or top-left X if anchor='topLeft') for rectangle/ellipse"),
  y: z.number().optional().describe("Center Y (or top-left Y if anchor='topLeft') for rectangle/ellipse"),
  width: z.number().optional().describe("Width in normalized fraction (e.g. 0.08), grid squares, or pixels"),
  height: z.number().optional().describe("Height in normalized fraction (e.g. 0.08), grid squares, or pixels"),
  radiusX: z.number().optional().describe("Horizontal radius for ellipse"),
  radiusY: z.number().optional().describe("Vertical radius for ellipse"),
  rotation: z.number().optional().describe("Shape rotation in degrees"),
  anchor: z.enum(["center", "topLeft"]).optional().describe("Rectangle anchor mode (default 'center')"),
  hole: z.boolean().optional().describe("Carve this shape as a hole inside the region (default false)"),
  points: z
    .array(z.object({ x: z.number(), y: z.number() }))
    .optional()
    .describe("Vertices array for polygon shapes")
});

export function registerRegionTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_regions",
    "List all Scene Regions, their shapes, and attached behaviors (such as teleportToken) on a Foundry Scene.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)")
    },
    async (params) => jsonResult(await bridge.request("regions.list", params))
  );

  server.tool(
    "foundry_create_region",
    "Create a custom Scene Region on a Foundry v14 Scene with one or more rectangle/ellipse/polygon shapes (normalized, grid, or pixel coords) and optional behaviors.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)"),
      name: z.string().describe("Region display name"),
      color: z.string().optional().describe("Region boundary hex color (default '#38bdf8')"),
      visibility: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe("0=GM layer only (default), 1=visible to GMs always, 2=visible to everyone"),
      shapes: z.array(regionShapeSchema).min(1).describe("One or more geometric shapes defining the region"),
      preset: regionPresetSchema,
      regionTag: z.string().optional().describe("Stable symbolic tag for console-switch / Scene Cue targeting across syncs"),
      cueTag: z.string().optional().describe("Alias for regionTag"),
      behaviors: z.array(z.record(z.unknown())).optional().describe("Optional raw Foundry RegionBehavior objects"),
      levels: z.array(z.string()).optional().describe("Optional v14 Level IDs (defaults to scene's initialLevel)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ preset, ...rest }) => {
      const preparedPreset = preset
        ? {
            ...preset,
            ...(preset.gmWhisper ? { gmWhisper: markdownToFoundryHtml(preset.gmWhisper) } : {}),
            ...(preset.playerText ? { playerText: markdownToFoundryHtml(preset.playerText) } : {})
          }
        : undefined;
      return jsonResult(
        await bridge.request("regions.create", {
          ...rest,
          ...(preparedPreset ? { preset: preparedPreset } : {})
        })
      );
    }
  );

  server.tool(
    "foundry_update_region",
    "Update an existing Scene Region's properties (name, color, visibility, shapes, levels, flags) and/or embedded RegionBehaviors.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)"),
      regionId: z.string().describe("Region ID to update"),
      updates: z.record(z.unknown()).optional().describe("Region document update payload"),
      behaviorUpdates: z.array(z.record(z.unknown())).optional().describe("Array of RegionBehavior update payloads (each must include _id)")
    },
    async (params) => jsonResult(await bridge.request("regions.update", params))
  );

  server.tool(
    "foundry_delete_region",
    "Delete one or more Scene Regions from a Foundry Scene.",
    {
      sceneId: z.string().optional(),
      regionIds: z.array(z.string()).min(1)
    },
    async (params) => jsonResult(await bridge.request("regions.delete", params))
  );

  server.tool(
    "foundry_link_scenes",
    "Link two Foundry v14 Scenes (or two locations on the same Scene) with native Teleport Token Regions so players can automatically traverse between adjacent maps when moving into doorways, airlocks, or stairs.",
    {
      fromSceneId: z.string().describe("Source Scene ID or exact name"),
      fromName: z.string().optional().describe("Label for the source Region (default: 'To <Target Scene>')"),
      fromZone: regionShapeSchema.describe("Trigger/landing zone on the source scene (e.g., centered on the exit airlock)"),
      toSceneId: z.string().describe("Destination Scene ID or exact name"),
      toName: z.string().optional().describe("Label for the destination Region (default: 'To <Source Scene>')"),
      toZone: regionShapeSchema.describe("Landing/return zone on the destination scene (e.g., centered on the entry airlock)"),
      bidirectional: z
        .boolean()
        .optional()
        .describe("Create a two-way link so players can walk back and forth between both scenes (default true)"),
      choice: z
        .boolean()
        .optional()
        .describe("Show a confirmation prompt to players before teleporting (default false = automatic traversal)"),
      transitMode: z
        .enum(["standard", "ship-to-ship", "ship-to-crew", "crew-to-ship"])
        .optional()
        .describe(
          "Transit behavior: 'standard' (normal Foundry teleportToken), 'ship-to-ship' (System <-> Orbit shared Ship Token jump), 'ship-to-crew' (Orbit Ship Token -> disembarks Party PCs on Surface; auto-wires return as 'crew-to-ship'), or 'crew-to-ship' (Surface PC Token -> launches Party Ship Token into Orbit)"
        ),
      color: z.string().optional().describe("Hex color for both regions (default '#38bdf8')"),
      visibility: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe("Region visibility: 0=GM layer (default), 1=GM always, 2=visible to players too"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async (params) => jsonResult(await bridge.request("regions.link_scenes", params))
  );
}
