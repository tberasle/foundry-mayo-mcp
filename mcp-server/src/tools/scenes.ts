import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { getImageDimensions, guessMimeType, parseDd2vttFile } from "../image-utils.js";
import { jsonResult } from "./helpers.js";

const initialViewSchema = z
  .object({
    x: z.number().optional().describe("Initial camera focus X (0..1 normalized by default, or grid/pixel)"),
    y: z.number().optional().describe("Initial camera focus Y (0..1 normalized by default, or grid/pixel)"),
    scale: z.number().min(0.15).max(3).optional().describe("Initial camera zoom scale (e.g., 0.5–1.2)"),
    coordMode: z.enum(["normalized", "grid", "pixel"]).optional().describe("Coordinate mode for x/y (default 'normalized')")
  })
  .optional()
  .describe("Initial camera framing when opening the scene");

const arrivalBannerSchema = z
  .union([
    z.string(),
    z.boolean(),
    z.object({
      enabled: z.boolean().optional(),
      title: z.string().optional(),
      subtitle: z.string().optional(),
      threat: z.string().optional(),
      color: z.string().optional(),
      durationMs: z.number().int().min(1200).max(15000).optional(),
      sfx: z.string().optional()
    })
  ])
  .optional()
  .describe("Optional sci-fi arrival title card shown when transiting into this scene");

export function registerSceneTools(server: McpServer, bridge: FoundryBridge, defaultUploadDir: string) {
  server.tool(
    "foundry_list_scenes",
    "List scenes in Foundry VTT with dimensions, grid size, folder, and counts of tokens/notes/walls/lights.",
    {
      folderPath: z.string().optional().describe("Filter by sidebar folder path substring"),
      query: z.string().optional().describe("Filter by scene name substring"),
      limit: z.number().int().min(1).max(500).optional().describe("Optional max scenes to return"),
      compact: z.boolean().optional().describe("Omit null/empty optional scene fields like weather/playlist/journal (default true)")
    },
    async ({ compact = true, ...rest }) => jsonResult(await bridge.request("scenes.list", { ...rest, compact }))
  );

  server.tool(
    "foundry_get_scene",
    "Get details of a scene (or the currently viewed/active scene if sceneId is omitted), including its imageRect, tokens, and map notes.",
    {
      sceneId: z.string().optional().describe("Scene ID or exact name (defaults to active/viewed scene)"),
      view: z.enum(["full", "summary"]).optional().describe("'full' (default) or 'summary' (omits tokens/notes/sounds/environment shader defaults while keeping counts, grid, and imageRect)"),
      include: z
        .array(z.enum(["tokens", "notes", "sounds", "environment"]))
        .optional()
        .describe("Optional explicit sections to include (overrides view)")
    },
    async (params) => jsonResult(await bridge.request("scenes.get", params))
  );

  server.tool(
    "foundry_create_scene_from_file",
    "All-in-one map import: reads a local image from your PC, auto-detects its pixel dimensions, uploads it to Foundry Data/ on your Pi, and creates a configured Foundry Scene.",
    {
      localFilePath: z.string().describe("Absolute path to the map image on your local PC (PNG, WebP, JPG, etc.)"),
      name: z.string().describe("Display name for the new Foundry Scene"),
      uploadDir: z.string().optional().describe(`Foundry Data/ folder to store the image (default: '${defaultUploadDir}/maps')`),
      filename: z.string().optional().describe("Optional uploaded filename override"),
      folderPath: z.string().optional().describe("Sidebar folder path for organizing the scene (e.g., 'Campaign/Act 1/Stations')"),
      gridSize: z.number().int().min(50).optional().describe("Pixels per grid square (default 100)"),
      gridType: z.number().int().min(0).max(5).optional().describe("0=gridless, 1=square (default), 2-5=hex"),
      gridDistance: z.number().optional().describe("Distance per grid square (default 5)"),
      gridUnits: z.string().optional().describe("Distance units (default 'ft')"),
      padding: z.number().min(0).max(0.5).optional().describe("Canvas padding fraction (default 0.25)"),
      navigation: z.boolean().optional().describe("Show in top navigation bar (default true)"),
      activate: z.boolean().optional().describe("Activate scene immediately (default false)"),
      tokenVision: z.boolean().optional().describe("Enable token vision (default true)"),
      fogExploration: z.boolean().optional().describe("Enable fog of war exploration (default true)"),
      fogOverlay: z.string().optional().describe("Optional Foundry Data/ fog-of-war overlay image (e.g., public sector chart)"),
      fogExploredColor: z.string().optional().describe("Optional hex color for explored fog"),
      fogUnexploredColor: z.string().optional().describe("Optional hex color for unexplored fog"),
      darkness: z.number().min(0).max(1).optional().describe("Darkness level 0.0 (day) to 1.0 (pitch black)"),
      globalLight: z.boolean().optional().describe("Enable global illumination (recommended true for outdoor daytime/twilight surface maps)"),
      weather: z.string().optional().describe("Optional Foundry weather effect ID (e.g., 'leaves', 'rain', 'rainStorm', 'snow', 'blizzard', 'fog', 'autumnLeaves')"),
      playlistId: z.string().optional().describe("Optional Playlist ID to auto-play on this scene"),
      playlistSoundId: z.string().optional().describe("Optional PlaylistSound ID inside playlistId"),
      journalId: z.string().optional().describe("Optional JournalEntry ID linked as the scene's Journal Notes"),
      journalEntryPageId: z.string().optional().describe("Optional JournalEntryPage ID opened by default for the scene's Journal Notes"),
      initial: initialViewSchema,
      arrivalBanner: arrivalBannerSchema,
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag"),
      templateScene: z.string().optional().describe("Optional existing scene ID or name to copy base settings from")
    },
    async ({ localFilePath, uploadDir, filename, ...sceneOpts }) => {
      if (!fs.existsSync(localFilePath)) {
        throw new Error(`Local map file not found: "${localFilePath}"`);
      }
      const stat = fs.statSync(localFilePath);
      const maxRawBytes = 45 * 1024 * 1024;
      if (stat.size > maxRawBytes) {
        throw new Error(
          `Map file "${localFilePath}" is ${(stat.size / (1024 * 1024)).toFixed(1)} MB; maximum raw upload size is 45 MB (base64 overhead must stay under the 64 MB WebSocket limit).`
        );
      }
      const buf = fs.readFileSync(localFilePath);
      const outName = filename || path.basename(localFilePath);
      const mimeType = guessMimeType(outName);
      const dims = getImageDimensions(buf);

      const uploaded = await bridge.request<{ path: string }>("files.upload", {
        base64Data: buf.toString("base64"),
        filename: outName,
        mimeType,
        targetDir: uploadDir || `${defaultUploadDir}/maps`
      });

      const scene = await bridge.request("scenes.create", {
        ...sceneOpts,
        background: uploaded.path,
        width: dims?.width,
        height: dims?.height
      });

      return jsonResult({
        uploaded,
        detectedDimensions: dims,
        scene
      });
    }
  );

  server.tool(
    "foundry_import_dd2vtt",
    "Import a Universal VTT (.dd2vtt or .uvtt) battlemap file from your PC: extracts and uploads the image, creates the Scene, and imports all walls, doors, and lights automatically.",
    {
      localFilePath: z.string().describe("Absolute path to the .dd2vtt or .uvtt file on your local PC"),
      name: z.string().describe("Scene name"),
      uploadDir: z.string().optional().describe(`Foundry Data/ folder for the extracted map image (default: '${defaultUploadDir}/maps')`),
      folderPath: z.string().optional().describe("Sidebar folder path for the Scene"),
      navigation: z.boolean().optional().describe("Show in navigation bar (default true)"),
      activate: z.boolean().optional().describe("Activate scene immediately (default false)")
    },
    async ({ localFilePath, name, uploadDir, folderPath, navigation, activate }) => {
      if (!fs.existsSync(localFilePath)) {
        throw new Error(`Local .dd2vtt/.uvtt file not found: "${localFilePath}"`);
      }
      const parsed = parseDd2vttFile(localFilePath);
      const safeStem = path.basename(localFilePath, path.extname(localFilePath)).replace(/[^a-zA-Z0-9._-]/g, "_");
      const filename = `${safeStem}${parsed.imageExt}`;

      const uploaded = await bridge.request<{ path: string }>("files.upload", {
        base64Data: parsed.imageBase64,
        filename,
        mimeType: parsed.imageMime,
        targetDir: uploadDir || `${defaultUploadDir}/maps`
      });

      const scene = await bridge.request("scenes.create", {
        name,
        background: uploaded.path,
        width: parsed.width,
        height: parsed.height,
        gridSize: parsed.gridSize,
        folderPath,
        navigation: navigation ?? true,
        activate: activate ?? false,
        walls: parsed.walls,
        lights: parsed.lights
      });

      return jsonResult({ uploaded, scene });
    }
  );

  server.tool(
    "foundry_create_scene",
    "Create a new Foundry Scene from an image path that already exists in Foundry Data/.",
    {
      name: z.string(),
      background: z.string().optional().describe("Relative Foundry Data/ path to background image"),
      width: z.number().int().optional(),
      height: z.number().int().optional(),
      gridSize: z.number().int().optional(),
      gridType: z.number().int().optional(),
      gridDistance: z.number().optional(),
      gridUnits: z.string().optional(),
      padding: z.number().optional(),
      navigation: z.boolean().optional(),
      activate: z.boolean().optional(),
      tokenVision: z.boolean().optional(),
      fogExploration: z.boolean().optional(),
      fogOverlay: z.string().optional(),
      fogExploredColor: z.string().optional(),
      fogUnexploredColor: z.string().optional(),
      darkness: z.number().min(0).max(1).optional(),
      globalLight: z.boolean().optional(),
      weather: z.string().optional(),
      playlistId: z.string().optional(),
      playlistSoundId: z.string().optional(),
      journalId: z.string().optional(),
      journalEntryPageId: z.string().optional(),
      initial: initialViewSchema,
      arrivalBanner: arrivalBannerSchema,
      batch: z.string().optional(),
      source: z.string().optional(),
      folderPath: z.string().optional(),
      templateScene: z.string().optional()
    },
    async (params) => jsonResult(await bridge.request("scenes.create", params))
  );

  server.tool(
    "foundry_update_scene",
    "Update properties on an existing Foundry Scene.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to active/viewed scene)"),
      folderPath: z.string().optional().describe("Optional new sidebar folder path"),
      updates: z.record(z.unknown()).describe("Foundry Scene update object (e.g., { name, navigation, 'grid.size': 100, journal, journalEntryPage })")
    },
    async (params) => jsonResult(await bridge.request("scenes.update", params))
  );

  server.tool(
    "foundry_delete_scene",
    "Delete a Foundry Scene by ID or name.",
    {
      sceneId: z.string()
    },
    async (params) => jsonResult(await bridge.request("scenes.delete", params))
  );

  server.tool(
    "foundry_activate_scene",
    "Activate a scene for all players (or viewOnly=true to switch only the GM view).",
    {
      sceneId: z.string(),
      viewOnly: z.boolean().optional().describe("Only switch the GM canvas view without moving players (default false)")
    },
    async (params) => jsonResult(await bridge.request("scenes.activate", params))
  );

  server.tool(
    "foundry_manage_walls_lights",
    "List, add (segments, compact watertight polylines, preset lights, or both in one call via addWallsAndLights), update doors, or delete walls and ambient lights on a scene.",
    {
      sceneId: z.string().optional(),
      operation: z.enum(["list", "addWalls", "addLights", "addWallsAndLights", "setDoorState", "deleteWalls", "deleteLights"]),
      filter: z
        .enum(["all", "walls", "doors", "lights"])
        .optional()
        .describe("Subset to return for operation='list' (default 'all')"),
      coordMode: z
        .enum(["normalized", "grid", "pixel"])
        .optional()
        .describe("Default coordinate mode for walls, polylines, and lights (default 'normalized')"),
      walls: z.array(z.record(z.unknown())).optional(),
      polylines: z
        .array(
          z.object({
            type: z
              .enum(["wall", "door", "locked-door", "secret-door", "window", "terrain-canopy", "terrain-cliff"])
              .optional(),
            points: z.array(z.array(z.number())).min(2),
            closed: z.boolean().optional(),
            coordMode: z.enum(["normalized", "grid", "pixel"]).optional(),
            door: z.number().int().min(0).max(2).optional(),
            ds: z.number().int().min(0).max(2).optional(),
            move: z.number().int().optional(),
            sight: z.number().int().optional(),
            light: z.number().int().optional(),
            sound: z.number().int().optional()
          })
        )
        .optional()
        .describe("Compact polyline walls/doors/windows/terrain; consecutive [x,y] pairs expand to watertight wall segments"),
      lights: z
        .array(z.record(z.unknown()))
        .optional()
        .describe("Lights array; each entry may include optional preset ('beacon-cyan' | 'beacon-amber' | 'streetlamp' | 'ceiling' | 'console-cyan' | 'console-magenta' | 'biolum-green' | 'biolum-violet' | 'campfire') with explicit field overrides"),
      wallId: z.string().optional(),
      doorState: z.number().int().min(0).max(2).optional().describe("0=closed, 1=open, 2=locked"),
      ids: z.array(z.string()).optional(),
      returnIds: z
        .boolean()
        .optional()
        .describe("Return full createdIds array for addWalls/addLights (default false; doorIds are always returned when doors are created)")
    },
    async (params) => jsonResult(await bridge.request("scenes.walls_lights", params))
  );

  server.tool(
    "foundry_manage_sounds",
    "List, add, update, or delete Foundry spatial AmbientSound loops on a scene (with normalized/grid/pixel coords, wall occlusion, distance easing, and MCP provenance tags).",
    {
      sceneId: z.string().optional().describe("Scene ID or exact name (defaults to active/viewed scene)"),
      operation: z.enum(["list", "addSounds", "updateSound", "deleteSounds"]),
      sounds: z
        .array(
          z.object({
            path: z.string().describe("Foundry Data/ path to audio file (e.g., 'modules/gAudioBundle-1/src/...')"),
            x: z.number().describe("X coordinate (0.0-1.0 when coordMode='normalized')"),
            y: z.number().describe("Y coordinate (0.0-1.0 when coordMode='normalized')"),
            coordMode: z.enum(["normalized", "grid", "pixel"]).optional().describe("Coordinate mode (default 'normalized')"),
            radius: z.number().min(1).optional().describe("Sound radius in scene grid units (default 40)"),
            volume: z.number().min(0).max(1).optional().describe("Playback volume 0.0-1.0 (default 0.25 for subtle non-invasive ambience)"),
            walls: z.boolean().optional().describe("Constrained/muffled by scene walls and closed doors (default true)"),
            easing: z.boolean().optional().describe("Smooth distance volume falloff (default true)"),
            repeat: z.boolean().optional().describe("Loop continuously (default true)"),
            hidden: z.boolean().optional().describe("Start muted/hidden (default false)"),
            darkness: z
              .object({
                min: z.number().min(0).max(1).optional(),
                max: z.number().min(0).max(1).optional()
              })
              .optional()
              .describe("Optional scene darkness range in which this sound plays"),
            effects: z.record(z.unknown()).optional().describe("Optional Foundry v14 sound effects (base/muffled filters)"),
            batch: z.string().optional(),
            source: z.string().optional()
          })
        )
        .optional()
        .describe("Array of spatial AmbientSound definitions for operation='addSounds'"),
      soundId: z.string().optional().describe("AmbientSound ID for operation='updateSound'"),
      updates: z.record(z.unknown()).optional().describe("Update fields for operation='updateSound'"),
      ids: z.array(z.string()).optional().describe("AmbientSound IDs to delete for operation='deleteSounds'"),
      onlyGenerated: z
        .boolean()
        .optional()
        .describe("For operation='deleteSounds' when ids is omitted: delete only MCP-tagged AmbientSounds on this scene"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async (params) => jsonResult(await bridge.request("scenes.sounds", params))
  );
}
