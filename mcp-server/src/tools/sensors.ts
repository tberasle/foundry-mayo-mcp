import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerSensorTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_configure_ship_sensors",
    "Configure a player ship Actor's sensor profile (tier, mode, status, custom LY/AU/ft ranges, scanBonus) and sync active tokens on space scenes. Works for Freelancer and any future ship.",
    {
      actorId: z.string().describe("Ship Actor ID or exact name (e.g., 'Freelancer')"),
      tier: z
        .enum(["basic", "standard", "military", "scout", "deep-space"])
        .optional()
        .describe("Sensor suite tier preset controlling range multiplier and scan bonus"),
      mode: z
        .enum(["passive", "silent"])
        .optional()
        .describe("passive (1.0x normal) or silent (0.5x silent running)"),
      status: z
        .enum(["online", "damaged", "disabled"])
        .optional()
        .describe("Sensor system status override (online=1.0x, damaged=0.65x, disabled=0.3x)"),
      ranges: z
        .object({
          sector: z.number().positive().optional(),
          system: z.number().positive().optional(),
          orbit: z.number().positive().optional()
        })
        .optional()
        .describe("Optional baseline range overrides per scale (LY, AU, ft)"),
      scanBonus: z.number().optional().describe("Additional flat bonus on Active Sensor Sweeps"),
      contactMultiplier: z.number().positive().optional().describe("Outer-ring contact detection multiplier (default 1.75)"),
      activeMultiplier: z.number().positive().optional().describe("360° Active Ping multiplier (default 2.25)"),
      coneMultiplier: z.number().positive().optional().describe("60° Directional Cone multiplier (default 3.2)"),
      enabled: z.boolean().optional().describe("Explicitly opt this actor in/out of ship sensor scaling (default true)"),
      syncTokens: z.boolean().optional().describe("Immediately sync matching tokens on active/viewed space scenes (default true)")
    },
    async (params) => jsonResult(await bridge.request("sensors.configure_ship", params))
  );

  server.tool(
    "foundry_configure_space_vision",
    "Enable or disable dynamic ship-sensor fog-of-war vision on one space scene or batch-enable all space scenes (Sector LY, System AU, Orbit ft/mi). Leaves tactical 5 ft surface/interior maps untouched.",
    {
      sceneId: z.string().optional().describe("Target Scene ID or name (omit when allSpaceScenes=true)"),
      allSpaceScenes: z
        .boolean()
        .optional()
        .describe("If true, apply space vision settings to every detected space scene in the world"),
      excludeNames: z
        .array(z.string())
        .optional()
        .describe("Optional scene names to skip when allSpaceScenes=true"),
      enabled: z.boolean().optional().describe("Enable ship sensor fog-of-war (default true; false restores globalLight)"),
      scale: z
        .enum(["sector", "system", "orbit"])
        .optional()
        .describe("Optional explicit scale override instead of auto-detecting from grid units"),
      interference: z
        .number()
        .positive()
        .optional()
        .describe("Scene-wide sensor interference multiplier (e.g., 0.5 for dense nebula; default 1)"),
      starmapUnlocked: z
        .boolean()
        .optional()
        .describe("For sector scenes, whether the public starmap fog overlay starts unlocked (default false)"),
      starmapOverlaySrc: z
        .string()
        .optional()
        .describe("Optional Foundry Data/ image path for the public sector starmap fog overlay"),
      resetFog: z.boolean().optional().describe("Reset explored fog on the currently viewed canvas scene (default false)"),
      syncTokens: z.boolean().optional().describe("Sync player ship tokens on updated scenes (default true)")
    },
    async (params) => jsonResult(await bridge.request("sensors.configure_scene", params))
  );

  server.tool(
    "foundry_reveal_starmap",
    "Unlock or re-fog the public astrogation starmap fog overlay on a Sector Star Chart scene. When unlocked, public stars & jump lanes are fully visible while ships, hazards, and secrets stay hidden outside live sensor range.",
    {
      sceneId: z.string().optional().describe("Sector Star Chart Scene ID or name (defaults to viewed/active scene)"),
      unlocked: z.boolean().optional().describe("true to reveal public starmap overlay, false to re-fog (default true)"),
      overlaySrc: z.string().optional().describe("Optional override Foundry Data/ path to the public sector chart image"),
      announce: z.boolean().optional().describe("Post a player-visible Astrogation Chart chat message (default true)"),
      resetFog: z.boolean().optional().describe("Reset explored fog if scene is currently viewed (default false)")
    },
    async (params) => jsonResult(await bridge.request("sensors.reveal_starmap", params))
  );

  server.tool(
    "foundry_tag_sensor_contact",
    "Explicitly tag hidden hazard/ambush/anomaly token(s) as stealth contacts so Active Sensor Sweeps or close approach can reveal them. Untagged GM-hidden tokens are never auto-revealed.",
    {
      sceneId: z.string().optional().describe("Scene ID or name (defaults to viewed/active scene)"),
      tokenId: z.string().optional().describe("Single Token ID to tag"),
      tokenIds: z.array(z.string()).optional().describe("Multiple Token IDs to tag"),
      stealthDC: z.number().optional().describe("DC for Active Sensor Sweep checks to reveal this contact (default 14)"),
      category: z.string().optional().describe("Contact category shown on faint ghosts (e.g., 'hazard', 'ship', 'anomaly', 'minefield')"),
      label: z.string().optional().describe("Optional revealed contact label override"),
      autoRevealFactor: z
        .number()
        .positive()
        .optional()
        .describe("Fraction of passive sensor range at which close approach auto-reveals (default 0.35)"),
      hidden: z.boolean().optional().describe("Keep token hidden until detected (default true)")
    },
    async (params) => jsonResult(await bridge.request("sensors.tag_contact", params))
  );

  server.tool(
    "foundry_reset_space_fog",
    "Reset explored Fog of War on one space scene or all detected space scenes (Sector LY, System AU, Orbit ft/mi). Leaves tactical 5 ft maps untouched.",
    {
      sceneId: z.string().optional().describe("Optional single space scene ID or name (set allSpaceScenes=false)"),
      allSpaceScenes: z.boolean().optional().describe("Reset fog on every detected space scene (default true)"),
      excludeNames: z.array(z.string()).optional().describe("Optional scene names to skip")
    },
    async (params) => jsonResult(await bridge.request("sensors.reset_fog", params))
  );

  server.tool(
    "foundry_stagger_npc_ships",
    "Stagger token rotation on non-player ship tokens across space scenes so they do not all face straight down, while keeping underlying token artwork nose-down.",
    {
      sceneId: z.string().optional().describe("Optional single space scene ID or name (set allSpaceScenes=false)"),
      allSpaceScenes: z.boolean().optional().describe("Stagger NPC ships on all detected space scenes (default true)"),
      onlyZeroRotation: z.boolean().optional().describe("Only rotate NPC ship tokens currently facing 0° (default false)"),
      excludeNames: z.array(z.string()).optional().describe("Optional scene names to skip")
    },
    async (params) => jsonResult(await bridge.request("sensors.stagger_npc_ships", params))
  );
}
