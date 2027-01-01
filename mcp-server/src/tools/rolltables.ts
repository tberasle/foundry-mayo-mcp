import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

export function registerRollTableTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_manage_rolltables",
    "List, inspect, create/replace, roll, or delete Foundry RollTables (for system rumors, cantina events, salvage finds, and random encounters), returning clickable @UUID[RollTable.<id>] links.",
    {
      operation: z.enum(["list", "get", "createOrUpdate", "roll", "delete"]),
      tableId: z.string().optional().describe("Existing RollTable ID or exact name"),
      name: z.string().optional().describe("RollTable name"),
      description: z.string().optional().describe("Markdown or HTML description of when to roll this table"),
      formula: z.string().optional().describe("Dice formula (auto-computed from result weights e.g. '1d6' if omitted)"),
      replacement: z.boolean().optional().describe("Draw with replacement (default true)"),
      displayRoll: z.boolean().optional().describe("Show roll formula in chat (default true)"),
      gmOnly: z.boolean().optional().describe("Hide from players (default true -> ownership default 0)"),
      img: z.string().optional().describe("Icon path (default 'icons/svg/d20-grey.svg')"),
      folderPath: z.string().optional().describe("Sidebar folder path (e.g., 'Generated Systems/Sirocco Reach')"),
      folderColor: z.string().optional(),
      results: z
        .array(
          z.object({
            name: z.string().optional().describe("Optional short title/label for this entry"),
            text: z.string().optional().describe("Markdown or HTML entry text (alias for description)"),
            description: z.string().optional().describe("Markdown or HTML entry text"),
            documentUuid: z.string().optional().describe("Optional Foundry/Compendium document UUID for document results"),
            weight: z.number().int().min(1).optional().describe("Relative weight (default 1)"),
            range: z.array(z.number().int()).min(2).max(2).optional().describe("Optional explicit [low, high] range"),
            img: z.string().optional()
          })
        )
        .optional()
        .describe("Ordered RollTable entries for operation='createOrUpdate'"),
      displayChat: z.boolean().optional().describe("Post rolled result to chat (operation='roll', default true)"),
      whisperToGM: z.boolean().optional().describe("Whisper rolled result to GM (operation='roll', default true)"),
      returnResults: z.boolean().optional().describe("Echo full results array back on operation='createOrUpdate' (default false)"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ returnResults, ...params }) => {
      const payload: Record<string, unknown> = {
        ...params,
        ...(params.operation === "createOrUpdate" ? { returnResults: returnResults ?? false } : {})
      };
      if (params.description) {
        payload.description = markdownToFoundryHtml(params.description);
      }
      if (Array.isArray(params.results)) {
        payload.results = params.results.map((r) => {
          const rawText = r.description ?? r.text;
          return {
            ...r,
            ...(rawText ? { description: markdownToFoundryHtml(rawText) } : {})
          };
        });
      }
      return jsonResult(await bridge.request("rolltables.manage", payload));
    }
  );
}
