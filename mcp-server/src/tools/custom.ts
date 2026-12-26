import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

export function registerCustomTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_macros",
    "List all Macros in the Foundry world.",
    {},
    async () => jsonResult(await bridge.request("macros.list"))
  );

  server.tool(
    "foundry_run_macro",
    "Execute an existing Foundry Macro by ID or name.",
    {
      macroId: z.string().optional(),
      macroName: z.string().optional(),
      args: z.record(z.unknown()).optional()
    },
    async (params) => jsonResult(await bridge.request("macros.run", params))
  );

  server.tool(
    "foundry_create_macro",
    "Create or update a Foundry script or chat Macro (with optional playerUsable permission so all players can put it on their hotbar).",
    {
      name: z.string(),
      command: z.string(),
      type: z.enum(["script", "chat"]).optional(),
      img: z.string().optional(),
      playerUsable: z.boolean().optional().describe("Grant OBSERVER ownership to all players so anyone can click it on their hotbar (default false)"),
      overwrite: z.boolean().optional().describe("Update existing macro with the same name instead of duplicating (default false)")
    },
    async (params) => jsonResult(await bridge.request("macros.create", params))
  );

  server.tool(
    "foundry_delete_macro",
    "Delete a Foundry Macro by ID or exact name.",
    {
      macroId: z.string().optional(),
      macroName: z.string().optional()
    },
    async (params) => jsonResult(await bridge.request("macros.delete", params))
  );

  server.tool(
    "foundry_execute_script",
    "Execute a custom async JavaScript snippet inside the Foundry v14 GM session (receives args, game, canvas, foundry, ui, fromUuid). Requires 'Allow Custom Script Execution' to be enabled in Foundry Module Settings.",
    {
      script: z.string().describe("Async JS body returning a JSON-serializable value (e.g., 'return game.scenes.size;')"),
      args: z.record(z.unknown()).optional().describe("Arguments object passed as 'args' into the script")
    },
    async (params) => jsonResult(await bridge.request("custom.execute_script", params))
  );
}
