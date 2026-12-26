import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

export function registerJournalTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_journals",
    "List Journal Entries in Foundry VTT along with their folders and page outlines.",
    {
      folderPath: z.string().optional().describe("Optional sidebar folder path substring filter")
    },
    async (params) => jsonResult(await bridge.request("journals.list", params))
  );

  server.tool(
    "foundry_get_journal",
    "Read a full Journal Entry and all of its pages by ID or exact name.",
    {
      journalId: z.string().describe("JournalEntry ID or exact name")
    },
    async (params) => jsonResult(await bridge.request("journals.get", params))
  );

  server.tool(
    "foundry_search_journals",
    "Search across all Foundry Journal Entries and page contents for a keyword or phrase.",
    {
      query: z.string(),
      limit: z.number().int().min(1).max(50).optional()
    },
    async (params) => jsonResult(await bridge.request("journals.search", params))
  );

  server.tool(
    "foundry_create_journal",
    "Create a new Foundry Journal Entry with one or more pages (Markdown is automatically converted to clean Foundry HTML).",
    {
      name: z.string().describe("Journal Entry title"),
      folderPath: z.string().optional().describe("Sidebar folder path (e.g., 'Campaign/Session Notes')"),
      pages: z
        .array(
          z.object({
            name: z.string().describe("Page title"),
            type: z.enum(["text", "image"]).optional().describe("Page type (default 'text')"),
            content: z.string().optional().describe("Page content in Markdown or HTML"),
            src: z.string().optional().describe("Image path in Foundry Data/ when type='image'"),
            caption: z.string().optional(),
            sort: z.number().int().optional().describe("Optional page sort order (e.g., 0 to pin at top)")
          })
        )
        .optional(),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ pages, ...rest }) => {
      const preparedPages = (pages ?? []).map((p) => ({
        name: p.name,
        type: p.type ?? "text",
        contentHtml: p.content ? markdownToFoundryHtml(p.content) : "",
        src: p.src,
        caption: p.caption,
        ...(p.sort !== undefined ? { sort: p.sort } : {})
      }));
      return jsonResult(await bridge.request("journals.create", { ...rest, pages: preparedPages }));
    }
  );

  server.tool(
    "foundry_upsert_journal_page",
    "Create a new page or update an existing page inside a Foundry Journal Entry (accepts Markdown or HTML).",
    {
      journalId: z.string().describe("JournalEntry ID or exact name"),
      pageId: z.string().optional().describe("Existing page ID to update"),
      pageName: z.string().describe("Page name (matched if pageId omitted; created if not found)"),
      content: z.string().optional().describe("Page content in Markdown or HTML"),
      type: z.enum(["text", "image"]).optional(),
      src: z.string().optional(),
      sort: z.number().int().optional().describe("Optional page sort order (e.g., 0 to pin at top)")
    },
    async ({ content, ...rest }) => {
      return jsonResult(
        await bridge.request("journals.upsert_page", {
          ...rest,
          contentHtml: content !== undefined ? markdownToFoundryHtml(content) : undefined
        })
      );
    }
  );

  server.tool(
    "foundry_update_journal",
    "Update a Journal Entry's metadata (name, folder, or ownership / gmOnly visibility).",
    {
      journalId: z.string().describe("JournalEntry ID or exact name"),
      name: z.string().optional().describe("Optional new Journal Entry title"),
      folderPath: z.string().optional().describe("Optional new sidebar folder path"),
      ownership: z.record(z.number().int().min(0).max(3)).optional().describe("Explicit Foundry ownership map (e.g. { default: 0 })"),
      gmOnly: z.boolean().optional().describe("Convenience shorthand mapped to { default: 0 } (true) or { default: 2 } (false) when ownership is omitted")
    },
    async ({ gmOnly, ownership, ...rest }) => {
      const resolvedOwnership = ownership ?? (gmOnly !== undefined ? { default: gmOnly ? 0 : 2 } : undefined);
      return jsonResult(
        await bridge.request("journals.update", {
          ...rest,
          ...(resolvedOwnership !== undefined ? { ownership: resolvedOwnership } : {})
        })
      );
    }
  );

  server.tool(
    "foundry_delete_journal",
    "Delete a Journal Entry by ID.",
    {
      journalId: z.string()
    },
    async (params) => jsonResult(await bridge.request("journals.delete", params))
  );

  server.tool(
    "foundry_show_journal",
    "Show a Journal Entry (or specific page) to connected players in Foundry.",
    {
      journalId: z.string(),
      pageId: z.string().optional()
    },
    async (params) => jsonResult(await bridge.request("journals.show", params))
  );
}
