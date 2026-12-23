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
    batch,
    source
  } = {}) => {
    if (!Array.isArray(notes) || notes.length === 0) {
      throw new Error("notes array must contain at least one landmark.");
    }
    const scene = resolveScene(sceneId);

    // Resolve or create the parent JournalEntry if any note has description content or no explicit entryId
    let journal = journalId ? game.journal.get(journalId) : null;
    const needsJournal = notes.some((n) => !n.entryId);

    if (!journal && needsJournal) {
      let folderId = null;
      if (journalFolderPath) {
        const folder = await resolveOrCreateFolder(journalFolderPath, "JournalEntry", { createMissing: true });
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

    const noteDocs = [];
    const createdPages = [];

    for (const item of notes) {
      let entryId = item.entryId ?? journal?.id ?? null;
      let pageId = item.pageId ?? null;

      // Create a linked JournalEntryPage for this landmark if description HTML is provided
      if (journal && !pageId && (item.contentHtml || item.label)) {
        const page = await journal.createEmbeddedDocuments("JournalEntryPage", [
          {
            name: item.label || "Map Location",
            type: "text",
            text: {
              content: item.contentHtml || `<p>${item.label || ""}</p>`,
              format: 1
            }
          }
        ]);
        if (page?.[0]) {
          pageId = page[0].id;
          entryId = journal.id;
          createdPages.push({ id: pageId, name: page[0].name });
        }
      }

      const pos = resolveSceneCoordinates(scene, {
        x: item.x,
        y: item.y,
        coordMode: item.coordMode ?? coordMode,
        relativeToImage: item.relativeToImage ?? true
      });

      const { icon, iconTint, iconSize } = resolveNotePreset(item, { defaultIcon, defaultIconSize });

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
        flags: mcpGeneratedFlags({ batch, source: source ?? "map-note" })
      });
    }

    const createdNotes = await scene.createEmbeddedDocuments("Note", noteDocs);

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
