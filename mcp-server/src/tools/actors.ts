import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { guessMimeType } from "../image-utils.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

const dnd5eShorthandSchema = z
  .object({
    abilities: z
      .record(z.union([z.number(), z.record(z.unknown())]))
      .optional()
      .describe("Ability scores for dnd5e/Dark Matter (e.g., { str: 14, dex: 16, con: 12, int: 15, wis: 10, cha: 13 })"),
    hp: z
      .union([
        z.number(),
        z.object({ value: z.number().optional(), max: z.number().optional(), formula: z.string().optional() })
      ])
      .optional(),
    ac: z.union([z.number(), z.record(z.unknown())]).optional(),
    speed: z.union([z.number(), z.record(z.unknown())]).optional(),
    cr: z.number().optional(),
    size: z.string().optional().describe("e.g., 'tiny', 'sm', 'med', 'lg', 'huge', 'grg'"),
    creatureType: z.string().optional().describe("e.g., 'humanoid', 'construct', 'aberration'"),
    alignment: z.string().optional(),
    biography: z.string().optional().describe("Markdown or HTML biography / GM notes"),
    senses: z.record(z.unknown()).optional()
  })
  .optional()
  .describe("Optional friendly shorthand fields (auto-mapped when running dnd5e / Dark Matter 5e; ignored by generic systems)");

export function registerActorTools(server: McpServer, bridge: FoundryBridge, defaultUploadDir: string) {
  server.tool(
    "foundry_list_actors",
    "List Actors (PCs, NPCs, ships, vehicles, etc.) in the Foundry world.",
    {
      type: z.string().optional().describe("Optional actor type filter (e.g., 'npc', 'character', 'vehicle')"),
      folderPath: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional()
    },
    async (params) => jsonResult(await bridge.request("actors.list", params))
  );

  server.tool(
    "foundry_get_actor",
    "Get full details of an Actor including system stats, items, and active effects.",
    {
      actorId: z.string().describe("Actor ID or exact name")
    },
    async (params) => jsonResult(await bridge.request("actors.get", params))
  );

  server.tool(
    "foundry_search_actors",
    "Search Actors by name substring.",
    {
      query: z.string(),
      type: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional()
    },
    async (params) => jsonResult(await bridge.request("actors.search", params))
  );

  server.tool(
    "foundry_create_actor",
    "Create a new Actor (works system-agnostically with raw 'system' data, and supports convenient shorthand fields for dnd5e / Dark Matter 5e). Optionally uploads a local portrait/token image from your PC.",
    {
      name: z.string(),
      type: z.string().optional().describe("Actor type (defaults to 'npc' in dnd5e or first valid system type)"),
      img: z.string().optional().describe("Existing Foundry Data/ image path for portrait/token"),
      portraitLocalFilePath: z
        .string()
        .optional()
        .describe("Optional local image file on your PC to auto-upload and assign as the actor portrait and token texture"),
      folderPath: z.string().optional().describe("Sidebar folder path (e.g., 'NPCs/Station Alpha')"),
      shorthand: dnd5eShorthandSchema,
      system: z.record(z.unknown()).optional().describe("Raw system-specific data overrides (e.g., Dark Matter 5e ship/skill/cyberware fields)"),
      prototypeToken: z.record(z.unknown()).optional(),
      items: z.array(z.record(z.unknown())).optional().describe("Optional embedded Item documents to create on the actor")
    },
    async ({ portraitLocalFilePath, shorthand, ...rest }) => {
      let imgPath = rest.img;
      let protoToken = rest.prototypeToken;

      if (portraitLocalFilePath) {
        if (!fs.existsSync(portraitLocalFilePath)) {
          throw new Error(`Portrait file not found: "${portraitLocalFilePath}"`);
        }
        const buf = fs.readFileSync(portraitLocalFilePath);
        const filename = path.basename(portraitLocalFilePath);
        const uploaded = await bridge.request<{ path: string }>("files.upload", {
          base64Data: buf.toString("base64"),
          filename,
          mimeType: guessMimeType(filename),
          targetDir: `${defaultUploadDir}/tokens`
        });
        imgPath = uploaded.path;
        protoToken = {
          ...(protoToken ?? {}),
          texture: { ...((protoToken?.texture as Record<string, unknown>) ?? {}), src: uploaded.path }
        };
      }

      const normalizedShorthand = shorthand
        ? {
            ...shorthand,
            biography: shorthand.biography ? markdownToFoundryHtml(shorthand.biography) : undefined
          }
        : undefined;

      return jsonResult(
        await bridge.request("actors.create", {
          ...rest,
          img: imgPath,
          prototypeToken: protoToken,
          shorthand: normalizedShorthand
        })
      );
    }
  );

  server.tool(
    "foundry_update_actor",
    "Update an existing Actor's fields, stats, biography, folder, or prototype token.",
    {
      actorId: z.string().describe("Actor ID or exact name"),
      name: z.string().optional(),
      img: z.string().optional(),
      folderPath: z.string().optional(),
      shorthand: dnd5eShorthandSchema,
      system: z.record(z.unknown()).optional(),
      prototypeToken: z.record(z.unknown()).optional()
    },
    async ({ shorthand, ...rest }) => {
      const normalizedShorthand = shorthand
        ? {
            ...shorthand,
            biography: shorthand.biography ? markdownToFoundryHtml(shorthand.biography) : undefined
          }
        : undefined;
      return jsonResult(await bridge.request("actors.update", { ...rest, shorthand: normalizedShorthand }));
    }
  );

  server.tool(
    "foundry_delete_actor",
    "Delete an Actor by ID.",
    {
      actorId: z.string()
    },
    async (params) => jsonResult(await bridge.request("actors.delete", params))
  );

  server.tool(
    "foundry_manage_actor_items",
    "List, add (inline or from a Compendium UUID), update, or delete Items/features/weapons/spells on an Actor.",
    {
      actorId: z.string().describe("Actor ID or exact name"),
      operation: z.enum(["list", "add", "update", "delete"]),
      compendiumUuid: z.string().optional().describe("Compendium Item UUID to add to the actor"),
      items: z.array(z.record(z.unknown())).optional().describe("Inline Item document objects to add"),
      itemId: z.union([z.string(), z.array(z.string())]).optional(),
      updates: z.record(z.unknown()).optional()
    },
    async (params) => jsonResult(await bridge.request("actors.items", params))
  );
}
