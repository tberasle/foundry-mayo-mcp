import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { guessMimeType } from "../image-utils.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

const damagePartSchema = z.object({
  number: z.number().optional(),
  denomination: z.number().optional(),
  bonus: z.union([z.string(), z.number()]).optional(),
  formula: z.string().optional().describe("Custom damage formula (e.g., '2d8 + 4')"),
  type: z.string().optional().describe("Damage type (e.g., 'radiant', 'bludgeoning', 'piercing', 'slashing', 'necrotic', 'fire', 'lightning', 'thunder', 'acid', 'psychic', 'force', 'poison', 'cold', 'healing')"),
  types: z.array(z.string()).optional()
});

export const dnd5eActionSchema = z.object({
  name: z.string(),
  kind: z
    .enum(["mwak", "rwak", "msak", "rsak", "save", "heal", "trait", "action", "bonus", "reaction", "legendary"])
    .default("trait")
    .describe("Action category: melee/ranged weapon/spell attack, saving throw, heal, passive trait, or activated feature"),
  description: z.string().optional().describe("Markdown or plain-text description of the trait/action"),
  img: z.string().optional(),
  itemType: z.enum(["weapon", "feat"]).optional(),
  weaponType: z.string().optional().describe("e.g., 'simpleM', 'martialM', 'simpleR', 'martialR', 'natural'"),
  activation: z.string().optional().describe("Override activation type: 'action', 'bonus', 'reaction', 'legendary', 'special'"),
  activationCost: z.number().optional(),
  ability: z.string().optional().describe("Attack ability: 'str', 'dex', 'int', 'wis', 'cha'"),
  toHit: z.union([z.number(), z.string()]).optional().describe("Explicit flat attack bonus (e.g., 6 for +6 to hit)"),
  reach: z.number().optional().describe("Melee reach in ft (default 5)"),
  range: z.number().optional().describe("Normal range in ft (e.g., 50)"),
  longRange: z.number().optional().describe("Long range in ft (e.g., 200)"),
  damage: z.union([damagePartSchema, z.array(damagePartSchema)]).optional(),
  healing: damagePartSchema.optional(),
  saveAbility: z.union([z.string(), z.array(z.string())]).optional().describe("e.g., 'dex', 'con', 'wis'"),
  saveDc: z.number().optional(),
  onSave: z.enum(["half", "none", "full"]).optional(),
  recharge: z.union([z.number(), z.string()]).optional().describe("Recharge minimum d6 roll (e.g., 5 for Recharge 5-6)"),
  uses: z
    .object({
      max: z.union([z.number(), z.string()]),
      period: z.string().optional().describe("e.g., 'lr', 'sr', 'day', 'recharge'"),
      formula: z.string().optional()
    })
    .optional()
});

const traitListSchema = z.union([
  z.array(z.string()),
  z.string(),
  z.object({
    value: z.array(z.string()).optional(),
    custom: z.string().optional(),
    bypasses: z.array(z.string()).optional()
  })
]);

export const dnd5eShorthandSchema = z
  .object({
    abilities: z
      .record(z.union([z.number(), z.record(z.unknown())]))
      .optional()
      .describe("Ability scores (e.g., { str: 14, dex: 16, con: 12, int: 15, wis: 10, cha: 13 })"),
    saves: z
      .array(z.string())
      .optional()
      .describe("Proficient saving throws (e.g., ['con', 'int', 'wis', 'cha'])"),
    skills: z
      .record(z.union([z.number(), z.record(z.unknown())]))
      .optional()
      .describe("Skill proficiencies (1=prof, 2=expertise). Supports Dark Matter skills: dat/data, pil/piloting, tec/technology"),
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
    creatureType: z.union([z.string(), z.record(z.unknown())]).optional().describe("e.g., 'humanoid', 'construct', 'aberration', 'plant', 'monstrosity', 'ooze'"),
    subtype: z.string().optional().describe("e.g., 'vect', 'amoeboid', 'avia-ra', 'nautilid', 'skathári', 'human'"),
    alignment: z.string().optional(),
    di: traitListSchema.optional().describe("Damage immunities"),
    dr: traitListSchema.optional().describe("Damage resistances"),
    dv: traitListSchema.optional().describe("Damage vulnerabilities"),
    ci: traitListSchema.optional().describe("Condition immunities"),
    languages: z
      .union([
        z.array(z.string()),
        z.string(),
        z.object({
          value: z.array(z.string()).optional(),
          custom: z.string().optional(),
          telepathy: z.number().optional(),
          telepathyUnits: z.string().optional()
        })
      ])
      .optional(),
    spellcasting: z
      .union([
        z.string(),
        z.object({
          ability: z.string().optional(),
          level: z.number().optional(),
          slots: z.record(z.number()).optional()
        })
      ])
      .optional(),
    biography: z.string().optional().describe("Markdown or HTML biography / GM notes"),
    senses: z.record(z.unknown()).optional()
  })
  .optional()
  .describe("Friendly shorthand fields auto-mapped for dnd5e / Dark Matter 5e");

export function normalizeActionsMarkdown(actions?: Array<z.infer<typeof dnd5eActionSchema>>) {
  if (!Array.isArray(actions)) return undefined;
  return actions.map((a) => ({
    ...a,
    descriptionHtml: a.description ? markdownToFoundryHtml(a.description) : undefined
  }));
}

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
    "Get details of one or more Actors (full document, post-session PC/ship state, or compact NPC statblock).",
    {
      actorId: z.string().optional().describe("Actor ID or exact name"),
      actorIds: z.array(z.string()).max(25).optional().describe("Batch read multiple Actor IDs or exact names in one call"),
      view: z
        .enum(["full", "state", "statblock"])
        .optional()
        .describe("Detail level: 'full' (default), 'state' (post-session PC/ship HP, conditions, currency, spell slots, resources, and all items with qty/uses/equipped/attuned), or 'statblock' (compact NPC combat summary)")
    },
    async ({ actorId, actorIds, view }) => {
      if (Array.isArray(actorIds) && actorIds.length > 0) {
        const calls = actorIds.map((id) => ({
          action: "actors.get",
          params: { actorId: id, ...(view ? { view } : {}) }
        }));
        return jsonResult(await bridge.request("batch.execute", { calls }));
      }
      if (!actorId) throw new Error("actorId or actorIds is required.");
      return jsonResult(await bridge.request("actors.get", { actorId, ...(view ? { view } : {}) }));
    }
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
    "Create a new Actor in the Foundry world with dnd5e / Dark Matter shorthand, clickable actions, and optional Compendium items or local portrait upload.",
    {
      name: z.string(),
      type: z.string().optional().describe("Actor type (defaults to 'npc' in dnd5e)"),
      img: z.string().optional().describe("Existing Foundry Data/ image path for portrait/token"),
      portraitLocalFilePath: z
        .string()
        .optional()
        .describe("Optional local image file on your PC to auto-upload and assign as the actor portrait and token texture"),
      folderPath: z.string().optional().describe("Sidebar folder path (e.g., 'NPCs/Station Alpha')"),
      shorthand: dnd5eShorthandSchema,
      system: z.record(z.unknown()).optional().describe("Raw system-specific data overrides"),
      prototypeToken: z.record(z.unknown()).optional(),
      actions: z.array(dnd5eActionSchema).optional().describe("Friendly dnd5e v5 actions, attacks, saves, reactions, and traits"),
      compendiumItemUuids: z.array(z.string()).optional().describe("Compendium Item/Spell UUIDs to embed on the actor"),
      items: z.array(z.record(z.unknown())).optional().describe("Optional raw embedded Item documents to create on the actor"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ portraitLocalFilePath, shorthand, actions, ...rest }) => {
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
          shorthand: normalizedShorthand,
          actions: normalizeActionsMarkdown(actions)
        })
      );
    }
  );

  server.tool(
    "foundry_update_actor",
    "Update an existing Actor's fields, stats, biography, folder, prototype token, or optionally replace embedded actions/items.",
    {
      actorId: z.string().describe("Actor ID or exact name"),
      name: z.string().optional(),
      img: z.string().optional(),
      folderPath: z.string().optional(),
      shorthand: dnd5eShorthandSchema,
      system: z.record(z.unknown()).optional(),
      prototypeToken: z.record(z.unknown()).optional(),
      actions: z.array(dnd5eActionSchema).optional().describe("Optional dnd5e v5 actions/traits (used when replaceItems is true)"),
      compendiumItemUuids: z.array(z.string()).optional().describe("Optional Compendium Item/Spell UUIDs (used when replaceItems is true)"),
      items: z.array(z.record(z.unknown())).optional().describe("Optional raw embedded Item documents (used when replaceItems is true)"),
      replaceItems: z.boolean().optional().describe("If true, delete existing embedded Items and recreate from actions/compendiumItemUuids/items (default false)")
    },
    async ({ shorthand, actions, ...rest }) => {
      const normalizedShorthand = shorthand
        ? {
            ...shorthand,
            biography: shorthand.biography ? markdownToFoundryHtml(shorthand.biography) : undefined
          }
        : undefined;
      return jsonResult(
        await bridge.request("actors.update", {
          ...rest,
          shorthand: normalizedShorthand,
          actions: normalizeActionsMarkdown(actions)
        })
      );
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
