import { getFolderPath, resolveOrCreateFolder } from "../utils.mjs";

const COLLECTION_BY_TYPE = {
  Scene: () => game.scenes,
  Actor: () => game.actors,
  JournalEntry: () => game.journal,
  Item: () => game.items,
  RollTable: () => game.tables,
  Macro: () => game.macros,
  Playlist: () => game.playlists
};

export const folderHandlers = {
  "folders.list": async ({ type } = {}) => {
    let folders = game.folders.contents;
    if (type) {
      folders = folders.filter((f) => f.type === type);
    }
    return folders.map((f) => ({
      id: f.id,
      name: f.name,
      type: f.type,
      path: getFolderPath(f),
      parentId: f.folder?.id ?? null,
      color: f.color ?? null,
      sorting: f.sorting
    }));
  },

  "folders.create": async ({ path, type, color, batch, source } = {}) => {
    if (!path) throw new Error("path is required (e.g., 'Campaign/Act 1/Starports')");
    if (!type || !COLLECTION_BY_TYPE[type]) {
      throw new Error(`type must be one of: ${Object.keys(COLLECTION_BY_TYPE).join(", ")}`);
    }
    const folder = await resolveOrCreateFolder(path, type, { color, createMissing: true, batch, source });
    if (!folder) {
      throw new Error(`Invalid folder path: "${path}"`);
    }
    return {
      id: folder.id,
      name: folder.name,
      type: folder.type,
      path: getFolderPath(folder),
      parentId: folder.folder?.id ?? null
    };
  },

  "folders.move": async ({ documentType, documentId, folderId, folderPath } = {}) => {
    const getCollection = COLLECTION_BY_TYPE[documentType];
    if (!getCollection) {
      throw new Error(`documentType must be one of: ${Object.keys(COLLECTION_BY_TYPE).join(", ")}`);
    }
    const doc = getCollection().get(documentId);
    if (!doc) {
      throw new Error(`${documentType} with id "${documentId}" not found.`);
    }

    let targetFolderId = folderId ?? null;
    if (!targetFolderId && folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, documentType, { createMissing: true });
      targetFolderId = folder?.id ?? null;
    }

    await doc.update({ folder: targetFolderId });
    return {
      documentType,
      documentId: doc.id,
      name: doc.name,
      folderId: doc.folder?.id ?? null,
      folderPath: doc.folder ? getFolderPath(doc.folder) : null
    };
  },

  "folders.delete": async ({ folderId, folderPath, type, deleteSubfolders = false, deleteDocuments = false } = {}) => {
    let folder = folderId ? game.folders.get(folderId) : null;
    if (!folder && folderPath) {
      if (!type || !COLLECTION_BY_TYPE[type]) {
        throw new Error(`When deleting by folderPath, type must be one of: ${Object.keys(COLLECTION_BY_TYPE).join(", ")}`);
      }
      folder = await resolveOrCreateFolder(folderPath, type, { createMissing: false });
    }
    if (!folder) {
      throw new Error(`Folder not found: "${folderId ?? folderPath}"`);
    }

    const summary = {
      deleted: true,
      id: folder.id,
      name: folder.name,
      type: folder.type,
      path: getFolderPath(folder),
      deleteSubfolders: Boolean(deleteSubfolders),
      deleteDocuments: Boolean(deleteDocuments)
    };
    await folder.delete({
      deleteSubfolders: Boolean(deleteSubfolders),
      deleteDocuments: Boolean(deleteDocuments)
    });
    return summary;
  }
};
