import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FoundryBridge } from "../ws-bridge.js";
import { markdownToFoundryHtml } from "../markdown.js";
import { jsonResult } from "./helpers.js";

export function registerJournalTools(server: McpServer, bridge: FoundryBridge) {
  server.tool(
    "foundry_list_journals",
    "List Journal Entries in Foundry VTT along with their folders, page counts, and optional page outlines.",
    {
      folderPath: z.string().optional().describe("Optional sidebar folder path substring filter"),
      query: z.string().optional().describe("Optional journal name substring filter"),
      limit: z.number().int().min(1).max(500).optional().describe("Optional max journals to return"),
      includePages: z.boolean().optional().describe("Include full page outline array per journal (default false; returns pageCount)"),
      includeOwnership: z.boolean().optional().describe("Include full per-user ownership map (default false; returns gmOnly boolean)")
    },
    async ({ includePages = false, includeOwnership = false, ...rest }) =>
      jsonResult(await bridge.request("journals.list", { ...rest, includePages, includeOwnership }))
  );

  server.tool(
    "foundry_get_journal",
    "Read one or more Journal Entries (or specific pages) by ID or exact name. Defaults to lossless plain-text ('text', preserves @UUID links); pass contentMode='html' when inspecting raw HTML for edits.",
    {
      journalId: z.string().optional().describe("Single JournalEntry ID or exact name"),
      journalIds: z.array(z.string()).max(20).optional().describe("Batch read multiple JournalEntry IDs or exact names in one call"),
      pageId: z.string().optional().describe("Return only this page ID"),
      pageIds: z.array(z.string()).optional().describe("Return only these page IDs"),
      pageName: z.string().optional().describe("Return only pages matching this name (exact or substring)"),
      includeContent: z.boolean().optional().describe("Include page body content (default true; false returns page outline only)"),
      contentMode: z
        .enum(["text", "html"])
        .optional()
        .describe("Content format: 'text' (default, lossless HTML-to-plain-text preserving @UUID links) or 'html' (raw Foundry HTML)")
    },
    async ({ journalId, journalIds, contentMode = "text", ...rest }) => {
      if (Array.isArray(journalIds) && journalIds.length > 0) {
        const calls = journalIds.map((id) => ({
          action: "journals.get",
          params: { journalId: id, contentMode, ...rest }
        }));
        return jsonResult(await bridge.request("batch.execute", { calls }));
      }
      if (!journalId) throw new Error("journalId or journalIds is required.");
      return jsonResult(await bridge.request("journals.get", { journalId, contentMode, ...rest }));
    }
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
    "Create a new Foundry Journal Entry with one or more pages (Markdown supports :::secret, :::readaloud, :::datapad, :::comms, :::save fences and [[/check]] enrichers).",
    {
      name: z.string().describe("Journal Entry title"),
      folderPath: z.string().optional().describe("Sidebar folder path (e.g., 'Campaign/Session Notes')"),
      ownership: z.record(z.number().int().min(0).max(3)).optional().describe("Optional JournalEntry ownership map"),
      gmOnly: z.boolean().optional().describe("Convenience shorthand for ownership: true={default:0}, false={default:2}"),
      pages: z
        .array(
          z.object({
            name: z.string().describe("Page title"),
            type: z.enum(["text", "image", "video", "pdf"]).optional().describe("Page type (default 'text')"),
            content: z.string().optional().describe("Page content in Markdown or HTML"),
            src: z.string().optional().describe("Media path in Foundry Data/ when type is 'image', 'video', or 'pdf'"),
            caption: z.string().optional(),
            sort: z.number().int().optional().describe("Optional page sort order (e.g., 0 to pin at top)"),
            ownership: z.record(z.number().int().min(0).max(3)).optional().describe("Optional per-page ownership override"),
            gmOnly: z.boolean().optional().describe("Per-page ownership shorthand: true={default:0}, false={default:2}")
          })
        )
        .optional(),
      batch: z.string().optional().describe("Optional MCP provenance batch tag"),
      source: z.string().optional().describe("Optional MCP provenance source tag")
    },
    async ({ pages, ownership, gmOnly, ...rest }) => {
      const resolvedOwnership = ownership ?? (gmOnly !== undefined ? { default: gmOnly ? 0 : 2 } : undefined);
      const preparedPages = (pages ?? []).map((p) => ({
        name: p.name,
        type: p.type ?? "text",
        contentHtml: p.content ? markdownToFoundryHtml(p.content) : "",
        src: p.src,
        caption: p.caption,
        ...(p.sort !== undefined ? { sort: p.sort } : {}),
        ...(p.ownership !== undefined ? { ownership: p.ownership } : {}),
        ...(p.gmOnly !== undefined ? { gmOnly: p.gmOnly } : {})
      }));
      return jsonResult(
        await bridge.request("journals.create", {
          ...rest,
          ...(resolvedOwnership !== undefined ? { ownership: resolvedOwnership } : {}),
          pages: preparedPages
        })
      );
    }
  );

  server.tool(
    "foundry_upsert_journal_page",
    "Create a new page or update an existing page inside a Foundry Journal Entry (accepts Markdown with :::secret/callout fences or HTML, plus per-page ownership).",
    {
      journalId: z.string().describe("JournalEntry ID or exact name"),
      pageId: z.string().optional().describe("Existing page ID to update"),
      pageName: z.string().describe("Page name (matched if pageId omitted; created if not found)"),
      content: z.string().optional().describe("Page content in Markdown or HTML"),
      type: z.enum(["text", "image", "video", "pdf"]).optional(),
      src: z.string().optional(),
      caption: z.string().optional(),
      sort: z.number().int().optional().describe("Optional page sort order (e.g., 0 to pin at top)"),
      ownership: z.record(z.number().int().min(0).max(3)).optional().describe("Optional per-page ownership override"),
      gmOnly: z.boolean().optional().describe("Per-page ownership shorthand: true={default:0}, false={default:2}")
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
    "Show a Journal Entry (or specific page) to all connected players or specific targeted users/PCs in Foundry.",
    {
      journalId: z.string().describe("JournalEntry ID or exact name"),
      pageId: z.string().optional(),
      users: z.array(z.string()).optional().describe("Optional target user IDs, usernames, or PC actor names (omit to show to all players)"),
      force: z.boolean().optional().describe("Force-open for players even without prior ownership (default true)")
    },
    async (params) => jsonResult(await bridge.request("journals.show", params))
  );
}
