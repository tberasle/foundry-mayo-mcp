import { getFolderPath, mcpGeneratedFlags, resolveOrCreateFolder } from "../utils.mjs";
import { htmlToPlainText } from "../formatters.mjs";

export const journalHandlers = {
  "journals.list": async ({
    folderPath,
    query,
    limit,
    includePages = true,
    includeOwnership = true
  } = {}) => {
    let entries = game.journal.contents;
    if (folderPath) {
      const q = folderPath.toLowerCase();
      entries = entries.filter((j) => getFolderPath(j.folder).toLowerCase().includes(q));
    }
    if (query) {
      const q = String(query).toLowerCase();
      entries = entries.filter((j) => String(j.name ?? "").toLowerCase().includes(q));
    }
    if (limit !== undefined && limit !== null) {
      entries = entries.slice(0, Math.min(Math.max(Number(limit) || 100, 1), 500));
    }
    return entries.map((j) => {
      const out = {
        id: j.id,
        uuid: j.uuid,
        name: j.name,
        folder: j.folder ? getFolderPath(j.folder) : null,
        folderId: j.folder?.id ?? null,
        pageCount: j.pages?.size ?? j.pages?.length ?? 0,
        gmOnly: (j.ownership?.default ?? 0) === 0
      };
      if (includeOwnership) out.ownership = j.ownership ?? null;
      if (includePages) {
        out.pages = j.pages.map((p) => ({ id: p.id, name: p.name, type: p.type, sort: p.sort }));
      }
      return out;
    });
  },

  "journals.get": async ({
    journalId,
    pageId,
    pageIds,
    pageName,
    includeContent = true,
    contentMode = "html"
  } = {}) => {
    const j =
      game.journal.get(journalId) ??
      game.journal.find((e) => e.name.toLowerCase() === String(journalId).toLowerCase());
    if (!j) throw new Error(`JournalEntry not found: "${journalId}"`);

    let pages = [...j.pages.contents].sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
    const totalPages = pages.length;

    const filterIds = new Set([
      ...(pageId ? [String(pageId)] : []),
      ...(Array.isArray(pageIds) ? pageIds.map(String) : [])
    ]);
    if (filterIds.size > 0) {
      pages = pages.filter((p) => filterIds.has(p.id));
    } else if (pageName) {
      const q = String(pageName).toLowerCase();
      const exact = pages.filter((p) => String(p.name ?? "").toLowerCase() === q);
      pages = exact.length > 0 ? exact : pages.filter((p) => String(p.name ?? "").toLowerCase().includes(q));
    }

    return {
      id: j.id,
      uuid: j.uuid,
      name: j.name,
      folder: j.folder ? getFolderPath(j.folder) : null,
      ownership: j.ownership ?? null,
      totalPages,
      pages: pages.map((p) => {
        const rawContent = p.text?.content ?? null;
        const pageOut = {
          id: p.id,
          name: p.name,
          type: p.type
        };
        if (includeContent) {
          pageOut.content =
            rawContent === null
              ? null
              : contentMode === "text"
                ? htmlToPlainText(rawContent)
                : rawContent;
        }
        if (p.src) pageOut.src = p.src;
        else if (includeContent && contentMode === "html") pageOut.src = null;
        return pageOut;
      })
    };
  },

  "journals.search": async ({ query, limit = 20 } = {}) => {
    if (!query) throw new Error("query is required");
    const q = String(query).toLowerCase();
    const matches = [];
    for (const j of game.journal.contents) {
      const titleMatch = j.name.toLowerCase().includes(q);
      const matchingPages = [];
      for (const p of j.pages.contents) {
        const plain = (p.text?.content ?? "").replace(/<[^>]+>/g, " ");
        if (p.name.toLowerCase().includes(q) || plain.toLowerCase().includes(q)) {
          const idx = plain.toLowerCase().indexOf(q);
          const snippet =
            idx >= 0
              ? plain.slice(Math.max(0, idx - 80), Math.min(plain.length, idx + 160)).trim()
              : plain.slice(0, 200).trim();
          matchingPages.push({ id: p.id, name: p.name, snippet });
        }
      }
      if (titleMatch || matchingPages.length > 0) {
        matches.push({
          id: j.id,
          name: j.name,
          folder: j.folder ? getFolderPath(j.folder) : null,
          matchingPages
        });
      }
      if (matches.length >= limit) break;
    }
    return matches;
  },

  "journals.create": async ({ name, folderPath, pages = [], ownership, batch, source } = {}) => {
    if (!name) throw new Error("name is required");
    let folderId = null;
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, "JournalEntry", { createMissing: true, batch, source });
      folderId = folder?.id ?? null;
    }

    const pageDocs = (pages ?? []).map((p, idx) => ({
      name: p.name || `Page ${idx + 1}`,
      type: p.type || "text",
      ...(p.sort !== undefined ? { sort: Number(p.sort) } : {}),
      ...(p.type === "image"
        ? { src: p.src, image: { caption: p.caption ?? "" } }
        : { text: { content: p.contentHtml ?? "", format: 1 } })
    }));

    const created = await JournalEntry.create({
      name,
      folder: folderId,
      pages: pageDocs,
      flags: mcpGeneratedFlags({ batch, source: source ?? "journal" }),
      ...(ownership ? { ownership } : {})
    });

    return {
      id: created.id,
      uuid: created.uuid,
      name: created.name,
      folder: created.folder ? getFolderPath(created.folder) : null,
      pages: created.pages.map((p) => ({ id: p.id, name: p.name, type: p.type }))
    };
  },

  "journals.upsert_page": async ({ journalId, pageId, pageName, contentHtml, type = "text", src, sort } = {}) => {
    const journal =
      game.journal.get(journalId) ??
      game.journal.find((e) => e.name.toLowerCase() === String(journalId).toLowerCase());
    if (!journal) throw new Error(`JournalEntry not found: "${journalId}"`);

    let existing = pageId ? journal.pages.get(pageId) : null;
    if (!existing && pageName) {
      existing = journal.pages.find((p) => p.name.toLowerCase() === String(pageName).toLowerCase());
    }

    if (existing) {
      const update = {};
      if (pageName) update.name = pageName;
      if (contentHtml !== undefined) update["text.content"] = contentHtml;
      if (src !== undefined) update.src = src;
      if (sort !== undefined) update.sort = Number(sort);
      await existing.update(update);
      return { action: "updated", journalId: journal.id, pageId: existing.id, name: existing.name };
    }

    const [created] = await journal.createEmbeddedDocuments("JournalEntryPage", [
      {
        name: pageName || "New Page",
        type,
        ...(sort !== undefined ? { sort: Number(sort) } : {}),
        ...(type === "image" ? { src } : { text: { content: contentHtml ?? "", format: 1 } })
      }
    ]);
    return { action: "created", journalId: journal.id, pageId: created.id, name: created.name };
  },

  "journals.update": async ({ journalId, name, folderPath, ownership } = {}) => {
    const j =
      game.journal.get(journalId) ??
      game.journal.find((e) => e.name.toLowerCase() === String(journalId).toLowerCase());
    if (!j) throw new Error(`JournalEntry not found: "${journalId}"`);

    const updates = {};
    if (name !== undefined) updates.name = String(name);
    if (folderPath !== undefined) {
      if (folderPath === null || folderPath === "") {
        updates.folder = null;
      } else {
        const folder = await resolveOrCreateFolder(folderPath, "JournalEntry", { createMissing: true });
        updates.folder = folder?.id ?? null;
      }
    }
    if (ownership && typeof ownership === "object") {
      updates.ownership = ownership;
    }
    if (Object.keys(updates).length > 0) {
      await j.update(updates);
    }

    return {
      id: j.id,
      uuid: j.uuid,
      name: j.name,
      folder: j.folder ? getFolderPath(j.folder) : null,
      ownership: j.ownership ?? null
    };
  },

  "journals.delete": async ({ journalId } = {}) => {
    const j = game.journal.get(journalId);
    if (!j) throw new Error(`JournalEntry "${journalId}" not found.`);
    const name = j.name;
    await j.delete();
    return { deleted: true, id: journalId, name };
  },

  "journals.show": async ({ journalId, pageId } = {}) => {
    const j = game.journal.get(journalId);
    if (!j) throw new Error(`JournalEntry "${journalId}" not found.`);
    const doc = pageId ? j.pages.get(pageId) ?? j : j;
    await Journal.show(doc);
    return { shown: true, journalId: j.id, pageId: pageId ?? null };
  }
};
