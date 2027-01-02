import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

export function registerBroadcastTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_broadcast",
    "Deliver live diegetic story media to all players or targeted users/PCs: 'image' (v14 ImagePopout), 'transmission' (styled sci-fi chat card with targeted whispers & optional SFX), 'sfx' (one-shot audio cue), or 'banner' (non-blocking sci-fi arrival title card).",
    {
      operation: z.enum(["image", "transmission", "sfx", "banner"]).describe("Broadcast action to perform"),
      users: z
        .array(z.string())
        .optional()
        .describe("Optional target user IDs, usernames, PC actor names, or 'gm'/'players'/'all' (omit for all connected users)"),
      includeSelf: z.boolean().optional().describe("Also display/play on the GM client (default true)"),
      // Image operation
      src: z.string().optional().describe("Foundry Data/ image path (required for operation='image')"),
      caption: z.string().optional().describe("Image caption (operation='image')"),
      uuid: z.string().optional().describe("Optional linked Foundry document UUID (operation='image')"),
      // Transmission operation
      template: z
        .enum([
          "comms-hail",
          "datapad-log",
          "bounty-notice",
          "corporate-contract",
          "void-static",
          "smtv-broadcast",
          "plain"
        ])
        .optional()
        .describe("Diegetic chat card style for operation='transmission' (default 'comms-hail')"),
      sender: z.string().optional().describe("Sender / alias name (operation='transmission')"),
      portrait: z.string().optional().describe("Optional sender portrait path in Foundry Data/ (operation='transmission')"),
      body: z.string().optional().describe("Transmission message body in Markdown or HTML (operation='transmission')"),
      whisperToGM: z.boolean().optional().describe("Whisper transmission to GMs only (operation='transmission')"),
      // Banner & shared
      title: z.string().optional().describe("Title for 'image', 'transmission', or 'banner'"),
      subtitle: z.string().optional().describe("Subtitle / frequency / tagline for 'transmission' or 'banner'"),
      threat: z.string().optional().describe("Short monospace badge line above banner title (e.g., 'WARHORDE TERRITORY')"),
      color: z.string().optional().describe("Hex accent color for banner (default '#38bdf8')"),
      durationMs: z.number().int().min(1200).max(15000).optional().describe("Banner display duration in ms (default 4200)"),
      // SFX & optional audio accompaniment
      path: z.string().optional().describe("Foundry Data/ audio file path (required for operation='sfx')"),
      sfx: z.string().optional().describe("Optional one-shot Foundry Data/ audio cue paired with 'transmission' or 'banner'"),
      volume: z.number().min(0).max(1).optional().describe("Audio volume 0.0–1.0 (default 0.5 for sfx, 0.35–0.4 paired)")
    },
    async ({ body, volume, ...rest }) => {
      const payload: Record<string, unknown> = { ...rest };
      if (body !== undefined) {
        payload.bodyHtml = markdownToFoundryHtml(body);
      }
      if (volume !== undefined) {
        if (rest.operation === "sfx") {
          payload.volume = volume;
        } else {
          payload.sfxVolume = volume;
        }
      }
      return jsonResult(await bridge.request("broadcast.execute", payload));
    }
  );
}
