import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerLevelTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_configure_party_ship",
    "Configure the campaign's shared Party Ship Actor (e.g., 'Freelancer'), Party Ship interior template scene (e.g., 'Party Ship'), and active Party PCs folder (default 'PCs') for Foundry v14 Multi-Level Ship Decks and Smart Ship <-> Crew Transit.",
    {
      partyShipActorId: z
        .string()
        .optional()
        .describe("Party Ship Actor ID or exact name (e.g., 'Freelancer' — easily changeable anytime the party upgrades ships)"),
      partyShipSceneId: z
        .string()
        .optional()
        .describe("Master Party Ship interior template Scene ID or exact name (e.g., 'Party Ship')"),
      partyActorFolder: z
        .string()
        .optional()
        .describe("Actors sidebar folder containing active Party PCs (default 'PCs')"),
      grantSharedPlayerOwnership: z
        .boolean()
        .optional()
        .describe("Set Party Ship Actor default ownership to OWNER so all players share ship control & vision (default true)"),
      preparePartyShipScene: z
        .boolean()
        .optional()
        .describe("Ensure the dedicated Party Ship scene has player OBSERVER view permission and holds all active Party PC tokens (default true)"),
      shipImg: z.string().optional().describe("Optional Foundry Data/ portrait image path for the Party Ship Actor"),
      shipTokenImg: z.string().optional().describe("Optional Foundry Data/ top-down token image path for the Party Ship Actor")
    },
    async (params) => jsonResult(await bridge.request("levels.configure_party_ship", params))
  );

  server.tool(
    "foundry_setup_ship_deck",
    "Attach a native Foundry v14 Level 2 ('Ship Deck') onto a Space or Orbital Scene by cloning the master Party Ship interior (tiles, walls, lights, sounds, drawings), placing Party PC tokens on the Ship Deck, and placing the shared Party Ship Token on Level 1 ('Space'). Idempotent: re-running cleanly re-syncs the Ship Deck if the master Party Ship changes.",
    {
      sceneId: z.string().describe("Target Space or Orbital Scene ID or exact name"),
      sourceShipSceneId: z
        .string()
        .optional()
        .describe("Optional override source Ship Interior Scene ID or name (defaults to configured Party Ship template scene)"),
      removeShipDeck: z
        .boolean()
        .optional()
        .describe("If true, cleanly removes any cloned Level 2 'Ship Deck' (level, tiles, walls, lights, sounds, PC tokens) from this scene to keep it a pure single-level space scene"),
      placePartyPCs: z.boolean().optional().describe("Spawn/update Party PC tokens on Level 2 'Ship Deck' (default true)"),
      placePartyShipToken: z.boolean().optional().describe("Place shared Party Ship Token on Level 1 'Space' (default true)"),
      shipX: z.number().optional().describe("Party Ship Token X position on Space Level (default 0.2 normalized)"),
      shipY: z.number().optional().describe("Party Ship Token Y position on Space Level (default 0.5 normalized)"),
      shipCoordMode: z.enum(["normalized", "grid", "pixel"]).optional().describe("Coordinate mode for shipX/shipY (default 'normalized')"),
      shipTokenSize: z.number().int().min(1).max(10).optional().describe("Optional Party Ship Token width/height in grid squares"),
      deckElevation: z.number().optional().describe("Vertical elevation bottom for Level 2 Ship Deck (default 100)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async (params) => jsonResult(await bridge.request("levels.setup_ship_deck", params))
  );
}
