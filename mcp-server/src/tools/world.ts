import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerWorldTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_status",
    "Check connection status to the Foundry VTT v14 GM session and return world, system (e.g., dnd5e / Dark Matter), active scene, online users, and document counts.",
    {
      includeModules: z
        .boolean()
        .optional()
        .describe("Include full list of active Foundry modules (default false; returns activeModuleCount instead)")
    },
    async (params) => {
      const session = bridge.getSessionInfo();
      if (!session.foundryConnected) {
        return jsonResult({
          connected: false,
          session,
          hint: "Open your Foundry VTT world in Chrome as GM with the Foundry Mayo MCP Bridge module enabled and API key configured."
        });
      }
      const status = await bridge.request("world.status", params);
      const { foundryMeta: _dupMeta, ...compactSession } = session;
      return jsonResult({
        connected: true,
        session: compactSession,
        world: status
      });
    }
  );

  server.tool(
    "foundry_get_recap",
    "Read a snapshot of what has happened in the campaign: recent chat/rolls, active combat tracker, active scene tokens & notes, and recent journals/scenes.",
    {
      chatLimit: z.number().int().min(1).max(100).optional().describe("Number of recent chat messages to include (default 25)"),
      journalLimit: z.number().int().min(1).max(50).optional().describe("Number of recent journals to list (default 10)"),
      sceneLimit: z.number().int().min(1).max(50).optional().describe("Number of recent scenes to list (default 10)")
    },
    async (params) => jsonResult(await bridge.request("world.recap", params))
  );

  server.tool(
    "foundry_list_chat",
    "Read recent Foundry chat messages and dice rolls with lossless plain-text formatting and structured roll/dice/whisper metadata.",
    {
      limit: z.number().int().min(1).max(200).optional().describe("Max messages to return (default 30)"),
      speaker: z.string().optional().describe("Filter by speaker name substring"),
      includeWhispers: z.boolean().optional().describe("Include GM whispers (default true)"),
      since: z
        .union([z.string(), z.number()])
        .optional()
        .describe("Only messages on or after this ISO timestamp or epoch ms"),
      contentMode: z
        .enum(["text", "html"])
        .optional()
        .describe("Content format: 'text' (default, lossless HTML-to-plain-text) or 'html' (raw HTML)"),
      dedupeCards: z
        .boolean()
        .optional()
        .describe("Losslessly deduplicate identical repeated dnd5e item/spell rule card text (default true; preserves first full card and all rolls/metadata)")
    },
    async (params) => jsonResult(await bridge.request("chat.list", params))
  );

  server.tool(
    "foundry_list_changed",
    "List all Foundry world documents modified on or after a timestamp (using _stats.modifiedTime, including embedded JournalEntryPages and Actor Items) so /post-session catches every mid-week edit.",
    {
      since: z
        .union([z.string(), z.number()])
        .describe("ISO timestamp or epoch ms (e.g., last 'Session N Processed' marker timestamp)"),
      types: z
        .array(z.enum(["Scene", "Actor", "Item", "JournalEntry", "RollTable", "Playlist", "Macro", "Folder"]))
        .optional()
        .describe("Document types to check (default: Scene, Actor, Item, JournalEntry, RollTable, Playlist)"),
      includePages: z
        .boolean()
        .optional()
        .describe("Check individual JournalEntryPage modified timestamps (default true)"),
      limit: z.number().int().min(1).max(500).optional().describe("Max documents to return (default 200)")
    },
    async (params) => jsonResult(await bridge.request("world.list_changed", params))
  );

  server.tool(
    "foundry_send_chat",
    "Post a chat message or GM whisper to Foundry VTT chat.",
    {
      content: z.string().describe("Message content (HTML or plain text)"),
      alias: z.string().optional().describe("Optional speaker alias"),
      flavor: z.string().optional().describe("Optional flavor text above the message"),
      whisperToGM: z.boolean().optional().describe("Whisper only to GM users (default false)")
    },
    async (params) => jsonResult(await bridge.request("chat.send", params))
  );

  server.tool(
    "foundry_get_combat",
    "Get the current active combat encounter, round, turn order, and combatants.",
    {},
    async () => jsonResult(await bridge.request("combat.get"))
  );

  server.tool(
    "foundry_manage_combat",
    "Control the Foundry combat tracker (create, start, nextTurn, previousTurn, nextRound, rollAll, rollNPC, end).",
    {
      operation: z.enum(["create", "start", "nextTurn", "previousTurn", "nextRound", "rollAll", "rollNPC", "end"])
    },
    async (params) => jsonResult(await bridge.request("combat.manage", params))
  );

  server.tool(
    "foundry_roll_dice",
    "Roll dice using Foundry VTT's dice engine (e.g., '1d20 + 5', '2d20kh + 3', '4d6dl').",
    {
      formula: z.string().describe("Foundry roll formula"),
      flavor: z.string().optional().describe("Optional roll description"),
      postToChat: z.boolean().optional().describe("Post roll card to Foundry chat (default true)"),
      whisperToGM: z.boolean().optional().describe("Whisper roll card only to GM (default false)")
    },
    async (params) => jsonResult(await bridge.request("dice.roll", params))
  );

  server.tool(
    "foundry_list_generated",
    "Audit and list all Foundry documents tagged as MCP-generated (flags['foundry-mayo-mcp'].generated = true) across the World and unlocked World Compendiums (Actors, Items/Loot, RollTables, Playlists, Scenes, Journals, Macros, Folders), leaving human-created content untouched.",
    {
      types: z
        .array(z.enum(["Scene", "Actor", "Item", "JournalEntry", "RollTable", "Playlist", "Macro", "Folder", "Region"]))
        .optional()
        .describe("Optional document types to scan (defaults to all; Regions are scanned when batch is set or 'Region' is listed)"),
      batch: z.string().optional().describe("Optional batch tag filter (e.g., 'system-sirocco-reach' or 'darkmatter-5e-v1')"),
      packId: z.string().optional().describe("Optional single world Compendium pack ID or label to inspect"),
      includeCompendiums: z
        .boolean()
        .optional()
        .describe("Also scan all unlocked world Compendiums (including DarkMatter Generated & DarkMatter Generated Loot); defaults to true when batch is specified")
    },
    async (params) => jsonResult(await bridge.request("world.list_generated", params))
  );

  server.tool(
    "foundry_cleanup_generated",
    "Safely preview (dryRun: true default) or delete ONLY MCP-generated documents tagged with flags['foundry-mayo-mcp'].generated = true across World documents and unlocked World Compendiums (including generated Loot items, Actors, RollTables, Playlists, Scenes, Journals, Folders). Never touches human-entered content.",
    {
      types: z.array(z.enum(["Scene", "Actor", "Item", "JournalEntry", "RollTable", "Playlist", "Macro", "Folder", "Region"])).optional(),
      batch: z.string().optional().describe("Optional batch tag filter so you can revert a single generation batch end-to-end"),
      packId: z.string().optional().describe("Optional single world Compendium pack ID or label"),
      includeCompendiums: z
        .boolean()
        .optional()
        .describe("Also clean up matching MCP-tagged entries in unlocked world Compendiums (defaults to true when batch is specified)"),
      dryRun: z.boolean().optional().describe("Preview matches without deleting (default true)"),
      confirm: z
        .string()
        .optional()
        .describe("Required safety interlock when dryRun is false: must be exact string 'DELETE_GENERATED'")
    },
    async (params) => jsonResult(await bridge.request("world.cleanup_generated", params))
  );

  server.tool(
    "foundry_get_session_log",
    "Read, bookmark, or prune the Foundry Session Activity Log (scene activations, ship/crew teleports, combat starts/ends/defeats, PC/ship item & currency changes, and RollTable draws). Stores up to 2,000 events in Foundry (configurable up to 10,000) for post-session reconstruction alongside audio transcripts.",
    {
      operation: z
        .enum(["get", "mark", "clear"])
        .optional()
        .describe("Action to perform: 'get' (default) reads events + summary, 'mark' inserts a session boundary bookmark, 'clear' prunes old entries (beforeIso) or clears all (confirm: 'CLEAR_LOG')"),
      since: z.union([z.string(), z.number()]).optional().describe("Filter events on or after this ISO timestamp or epoch ms (operation='get')"),
      until: z.union([z.string(), z.number()]).optional().describe("Filter events on or before this ISO timestamp or epoch ms (operation='get')"),
      types: z
        .array(z.string())
        .optional()
        .describe("Optional event type prefix filters, e.g. ['scene', 'transit', 'combat', 'item', 'currency', 'rolltable', 'marker']"),
      limit: z.number().int().min(1).max(2000).optional().describe("Max events to return (default 200, max 2000)"),
      view: z
        .enum(["both", "summary", "events"])
        .optional()
        .describe("Payload view for operation='get': 'summary' (compact rolled-up timeline + otherEventCounts, omits duplicate raw events), 'events' (raw events only), or 'both' (default)"),
      includeSummary: z.boolean().optional().describe("Include rolled-up timeline summary when view='both' (default true)"),
      label: z.string().optional().describe("Bookmark title for operation='mark' (e.g., 'Session 5 End')"),
      notes: z.string().optional().describe("Optional notes attached to the bookmark (operation='mark')"),
      beforeIso: z.string().optional().describe("Prune only events older than this ISO timestamp (operation='clear')"),
      confirm: z.string().optional().describe("Required safety string 'CLEAR_LOG' when clearing the entire log without beforeIso")
    },
    async (params) => jsonResult(await bridge.request("world.session_log", params))
  );

  server.tool(
    "foundry_batch",
    "Execute up to 50 Foundry bridge actions in a single round-trip (eliminates sequential multi-turn overhead). Each call uses the bridge action name (e.g., 'actors.get', 'journals.get', 'journals.upsert_page', 'regions.link_scenes', 'tokens.update').",
    {
      calls: z
        .array(
          z.object({
            action: z.string().describe("Bridge action name (e.g., 'actors.get', 'journals.get', 'scenes.update', 'tokens.move')"),
            params: z.record(z.unknown()).optional().describe("Action parameters")
          })
        )
        .min(1)
        .max(50),
      stopOnError: z.boolean().optional().describe("Abort remaining calls on first error (default false)")
    },
    async (params) => jsonResult(await bridge.request("batch.execute", params))
  );
}
