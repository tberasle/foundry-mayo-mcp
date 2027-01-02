import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

const cueSchema = z.object({
  key: z.string().describe("Stable slug key (e.g., 'red-alert', 'power-cut', 'phase-2')"),
  label: z.string().optional().describe("Human-readable button label for the GM Scene Director"),
  description: z.string().optional().describe("Short GM cue summary"),
  color: z.string().optional().describe("Hex accent color (default '#ef4444')"),
  darkness: z.number().min(0).max(1).optional().describe("Target scene darkness level (0.0–1.0)"),
  animateDarkness: z.number().int().min(0).max(15000).optional().describe("Darkness transition duration in ms"),
  weather: z.string().optional().describe("Optional weather overlay change"),
  lights: z
    .array(
      z.object({
        tag: z.string().describe("Target AmbientLight cueTag (or '*' for all lights)"),
        hidden: z.boolean().optional(),
        color: z.string().nullable().optional(),
        alpha: z.number().min(0).max(1).optional(),
        bright: z.number().min(0).optional(),
        dim: z.number().min(0).optional(),
        animation: z.record(z.unknown()).optional()
      })
    )
    .optional(),
  doors: z
    .array(
      z.object({
        tag: z.string().describe("Target door Wall cueTag (or '*' for all doors)"),
        state: z.union([z.enum(["closed", "open", "locked"]), z.number().int().min(0).max(2)])
      })
    )
    .optional(),
  tokens: z
    .array(
      z.object({
        tag: z.string().describe("Target Token cueTag (exact tag match; never wildcarded)"),
        hidden: z.boolean()
      })
    )
    .optional(),
  sounds: z
    .array(
      z.object({
        tag: z.string().describe("Target AmbientSound cueTag (or '*' for all sounds)"),
        hidden: z.boolean().optional(),
        volume: z.number().min(0).max(1).optional()
      })
    )
    .optional(),
  regions: z
    .array(
      z.object({
        tag: z.string().describe("Target Region regionTag/cueTag"),
        disabled: z.boolean()
      })
    )
    .optional(),
  playlistTrack: z.string().optional().describe("Playlist sound name to switch to"),
  sfx: z.string().optional().describe("One-shot Foundry Data/ SFX audio path"),
  sfxVolume: z.number().min(0).max(1).optional(),
  transmission: z
    .object({
      template: z.string().optional(),
      title: z.string().optional(),
      sender: z.string().optional(),
      subtitle: z.string().optional(),
      portrait: z.string().optional(),
      body: z.string().optional()
    })
    .optional(),
  banner: z
    .object({
      title: z.string().optional(),
      subtitle: z.string().optional(),
      threat: z.string().optional(),
      color: z.string().optional(),
      durationMs: z.number().int().min(1200).max(15000).optional()
    })
    .optional(),
  gmWhisper: z.string().optional().describe("GM-only SAVE escalation whisper in Markdown or HTML")
});

export function registerCueTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_scene_cues",
    "Manage and fire tag-based Scene State Cues ('SAVE Director') on a Foundry Scene: list, upsert, trigger (auto-captures reversible baseline), reset (restores baseline + re-arms story triggers), delete, or openDirector (1-click GM HUD).",
    {
      operation: z
        .enum(["list", "upsert", "trigger", "reset", "delete", "openDirector"])
        .describe("Scene Cue action"),
      sceneId: z.string().optional().describe("Scene ID or exact name (defaults to active/viewed scene)"),
      cues: z.array(cueSchema).optional().describe("Cue definitions for operation='upsert'"),
      replace: z.boolean().optional().describe("Replace all existing cues on scene instead of merging by key (default false)"),
      cueKey: z.string().optional().describe("Cue key or label for operation='trigger' or 'delete'"),
      keys: z.array(z.string()).optional().describe("Cue keys for operation='delete'"),
      resetTriggers: z.boolean().optional().describe("Also re-arm one-shot story-trigger regions on reset (default true)")
    },
    async ({ cues, ...rest }) => {
      const preparedCues = Array.isArray(cues)
        ? cues.map((c) => ({
            ...c,
            ...(c.gmWhisper ? { gmWhisper: markdownToFoundryHtml(c.gmWhisper) } : {}),
            ...(c.transmission
              ? {
                  transmission: {
                    ...c.transmission,
                    ...(c.transmission.body ? { bodyHtml: markdownToFoundryHtml(c.transmission.body) } : {})
                  }
                }
              : {})
          }))
        : undefined;
      return jsonResult(
        await bridge.request("cues.manage", {
          ...rest,
          ...(preparedCues ? { cues: preparedCues } : {})
        })
      );
    }
  );
}
