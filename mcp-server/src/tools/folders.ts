import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { jsonResult } from "./helpers.js";

const FOLDER_TYPES = ["Scene", "Actor", "JournalEntry", "Item", "RollTable", "Macro", "Playlist"] as const;

export function registerFolderTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_folders",
    "List Foundry VTT sidebar folders with full nested paths.",
    {
      type: z.enum(FOLDER_TYPES).optional().describe("Optional document type filter")
    },
    async (params) => jsonResult(await bridge.request("folders.list", params))
  );

  server.tool(
    "foundry_create_folder",
    "Create a Foundry sidebar folder (automatically creating any missing parent folders in a nested path like 'Campaign/Act 1/Starports').",
    {
      path: z.string().describe("Folder name or nested path separated by '/'"),
      type: z.enum(FOLDER_TYPES).describe("Foundry document type this folder organizes"),
      color: z.string().optional().describe("Optional hex color (e.g., '#2b5f8c')"),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async (params) => jsonResult(await bridge.request("folders.create", params))
  );

  server.tool(
    "foundry_move_document",
    "Move an existing Scene, Actor, JournalEntry, Item, RollTable, or Macro into a Foundry sidebar folder (by folderId or nested folderPath).",
    {
      documentType: z.enum(FOLDER_TYPES),
      documentId: z.string().describe("ID of the document to move"),
      folderId: z.string().optional().describe("Target Folder ID"),
      folderPath: z.string().optional().describe("Target nested folder path (auto-created if missing)")
    },
    async (params) => jsonResult(await bridge.request("folders.move", params))
  );

  server.tool(
    "foundry_delete_folder",
    "Delete a Foundry sidebar folder by folderId or nested folderPath + type. Optionally delete subfolders and contained documents.",
    {
      folderId: z.string().optional().describe("Folder ID to delete"),
      folderPath: z.string().optional().describe("Folder name or nested path (requires type)"),
      type: z.enum(FOLDER_TYPES).optional().describe("Document type (required when deleting by folderPath)"),
      deleteSubfolders: z.boolean().optional().describe("Also delete child subfolders (default false)"),
      deleteDocuments: z.boolean().optional().describe("Also delete all documents inside the folder (default false)")
    },
    async (params) => jsonResult(await bridge.request("folders.delete", params))
  );
}
