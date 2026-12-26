import { mcpGeneratedFlags, resolveOrCreateFolder, resolveScene, resolveSceneCoordinates } from "../utils.mjs";
import { resolveNotePreset } from "../formatters.mjs";

export const noteHandlers = {
  "notes.list": async ({ sceneId } = {}) => {
    const scene = resolveScene(sceneId);
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      notes: scene.notes.map((n) => ({
        id: n.id,
        text: n.text || n.label || "",
        entryId: n.entryId ?? null,
        pageId: n.pageId ?? null,
        entryName: n.entryId ? game.journal.get(n.entryId)?.name ?? null : null,
        x: n.x,
        y: n.y,
        icon: n.texture?.src ?? null,
        iconSize: n.iconSize,
        fontSize: n.fontSize,
        global: n.global
      }))
    };
  },

  /**
   * Auto map note placement & labeling:
   * - Creates or appends to a JournalEntry with one JournalEntryPage per landmark
   * - Converts normalized (0..1), grid (col, row), or pixel coordinates to exact Foundry canvas coords
   *   accounting for Foundry's canvas padding offset
   * - Places linked Note pins onto the target Scene
   */
  "notes.place": async ({
    sceneId,
    journalId,
    journalName,
    journalFolderPath,
    notes = [],
    coordMode = "normalized",
    defaultIcon = "icons/svg/book.svg",
    defaultIconSize = 40,
    defaultFontSize = 36,
    defaultGlobal = false,
    replacePages = false,
    linkToScene = false,
    batch,
    source
  } = {}) => {
    if (!Array.isArray(notes) || notes.length === 0) {
      throw new Error("notes array must contain at least one landmark.");
    }
    const scene = resolveScene(sceneId);

    // Resolve or create the parent JournalEntry if any note has description content or no explicit entryId
    let journal = null;
    if (journalId) {
      const jKey = String(journalId);
      journal =
        game.journal.get(jKey) ??
        game.journal.find((j) => j.name.toLowerCase() === jKey.toLowerCase()) ??
        null;
      if (!journal) {
        throw new Error(`JournalEntry not found for journalId: "${journalId}"`);
      }
    }
    const needsJournal = notes.some((n) => !n.entryId);

    if (!journal && needsJournal) {
      let folderId = null;
      if (journalFolderPath) {
        const folder = await resolveOrCreateFolder(journalFolderPath, "JournalEntry", { createMissing: true, batch, source });
        folderId = folder?.id ?? null;
      }
      const targetName = journalName || `${scene.name} — Map Notes`;
      journal = game.journal.find((j) => j.name === targetName && (!folderId || j.folder?.id === folderId));
      if (!journal) {
        journal = await JournalEntry.create({
          name: targetName,
          folder: folderId,
          flags: mcpGeneratedFlags({ batch, source: source ?? "map-notes" })
        });
      }
    }

    const existingPages = Array.isArray(journal?.pages?.contents)
      ? journal.pages.contents
      : Array.isArray(journal?.pages)
        ? journal.pages
        : [];
    const existingPagesByName = new Map();
    if (journal && replacePages && existingPages.length > 0) {
      const oldPageIds = existingPages.map((p) => p.id).filter(Boolean);
      if (oldPageIds.length > 0) {
        await journal.deleteEmbeddedDocuments("JournalEntryPage", oldPageIds);
      }
    } else if (journal && !replacePages) {
      for (const p of existingPages) {
        if (p?.name) {
          const key = String(p.name).toLowerCase();
          if (!existingPagesByName.has(key)) existingPagesByName.set(key, p);
        }
      }
    }

    const noteDocs = [];
    const createdPages = [];
    const pendingPages = [];
    const pendingPageNoteIndices = [];
    const pendingPageIndexByName = new Map();
    const pendingPageUpdatesById = new Map();

    for (const item of notes) {
      let entryId = item.entryId ?? journal?.id ?? null;
      let pageId = item.pageId ?? null;

      // Queue linked JournalEntryPage for upsert/creation if description HTML or label is provided
      if (journal && !pageId && !item.entryId && (item.contentHtml || item.label)) {
        const pageName = item.label || "Map Location";
        const pageKey = pageName.toLowerCase();
        const matchedPage = !replacePages ? existingPagesByName.get(pageKey) : null;
        if (matchedPage?.id) {
          pageId = matchedPage.id;
          entryId = journal.id;
          if (item.contentHtml) {
            pendingPageUpdatesById.set(matchedPage.id, {
              _id: matchedPage.id,
              page: matchedPage,
              content: item.contentHtml
            });
          }
        } else if (pendingPageIndexByName.has(pageKey)) {
          const pIdx = pendingPageIndexByName.get(pageKey);
          pendingPageNoteIndices[pIdx].push(noteDocs.length);
          if (item.contentHtml) {
            pendingPages[pIdx].text.content = item.contentHtml;
          }
        } else {
          const pIdx = pendingPages.length;
          pendingPageIndexByName.set(pageKey, pIdx);
          pendingPageNoteIndices.push([noteDocs.length]);
          pendingPages.push({
            name: pageName,
            type: "text",
            text: {
              content: item.contentHtml || `<p>${item.label || ""}</p>`,
              format: 1
            }
          });
        }
      }

      const pos = resolveSceneCoordinates(scene, {
        x: item.x,
        y: item.y,
        coordMode: item.coordMode ?? coordMode,
        relativeToImage: item.relativeToImage ?? true
      });

      const { icon, iconTint, iconSize } = resolveNotePreset(item, { defaultIcon, defaultIconSize });

      const supportsNoteLevels = Boolean(
        globalThis.CONFIG?.Note?.documentClass?.schema?.fields &&
          "levels" in globalThis.CONFIG.Note.documentClass.schema.fields
      );
      const noteLevels =
        Array.isArray(item.levels) && item.levels.length > 0
          ? item.levels
          : supportsNoteLevels && scene.levels?.size && scene.initialLevel
            ? [scene.initialLevel]
            : undefined;

      noteDocs.push({
        entryId,
        pageId,
        x: pos.x,
        y: pos.y,
        text: item.label ?? "",
        texture: {
          src: icon,
          tint: iconTint
        },
        iconSize,
        fontSize: item.fontSize ?? defaultFontSize,
        textColor: item.textColor || "#FFFFFF",
        global: item.global ?? defaultGlobal,
        ...(noteLevels ? { levels: noteLevels } : {}),
        flags: mcpGeneratedFlags({ batch, source: source ?? "map-note" })
      });
    }

    const pendingPageUpdates = Array.from(pendingPageUpdatesById.values());
    if (journal && pendingPageUpdates.length > 0) {
      if (typeof journal.updateEmbeddedDocuments === "function") {
        await journal.updateEmbeddedDocuments(
          "JournalEntryPage",
          pendingPageUpdates.map((u) => ({ _id: u._id, "text.content": u.content }))
        );
      } else {
        for (const u of pendingPageUpdates) {
          if (typeof u.page.update === "function") {
            await u.page.update({ "text.content": u.content });
          }
        }
      }
    }

    if (journal && pendingPages.length > 0) {
      const createdPageDocs = await journal.createEmbeddedDocuments("JournalEntryPage", pendingPages);
      for (let i = 0; i < createdPageDocs.length; i++) {
        const pageDoc = createdPageDocs[i];
        const noteIndices = pendingPageNoteIndices[i] ?? [];
        if (pageDoc) {
          for (const noteIdx of noteIndices) {
            noteDocs[noteIdx].pageId = pageDoc.id;
            noteDocs[noteIdx].entryId = journal.id;
          }
          createdPages.push({ id: pageDoc.id, name: pageDoc.name });
        }
      }
    }

    const createdNotes = await scene.createEmbeddedDocuments("Note", noteDocs);

    if (linkToScene && journal) {
      await scene.update({ journal: journal.id });
    }

    return {
      sceneId: scene.id,
      sceneName: scene.name,
      journal: journal ? { id: journal.id, name: journal.name } : null,
      createdPages,
      notes: createdNotes.map((n) => ({
        id: n.id,
        text: n.text || n.label || "",
        entryId: n.entryId,
        pageId: n.pageId,
        x: n.x,
        y: n.y
      }))
    };
  },

  "notes.update": async ({ sceneId, noteId, updates, x, y, coordMode } = {}) => {
    const scene = resolveScene(sceneId);
    const note = scene.notes.get(noteId);
    if (!note) throw new Error(`Note "${noteId}" not found on scene "${scene.name}"`);

    const payload = foundry.utils.deepClone(updates ?? {});
    if (x !== undefined && y !== undefined) {
      const pos = resolveSceneCoordinates(scene, { x, y, coordMode: coordMode ?? "normalized" });
      payload.x = pos.x;
      payload.y = pos.y;
    }
    await note.update(payload);
    return {
      id: note.id,
      text: note.text || note.label || "",
      x: note.x,
      y: note.y
    };
  },

  "notes.delete": async ({ sceneId, noteIds } = {}) => {
    const scene = resolveScene(sceneId);
    const ids = Array.isArray(noteIds) ? noteIds : [noteIds].filter(Boolean);
    const deleted = await scene.deleteEmbeddedDocuments("Note", ids);
    return { deletedCount: deleted.length, deletedIds: deleted.map((d) => d.id) };
  }
};
