import { resolveOrCreateFolder } from "../utils.mjs";

export const compendiumHandlers = {
  "compendiums.list": async ({ type } = {}) => {
    let packs = game.packs.contents;
    if (type) {
      packs = packs.filter((p) => p.documentName === type);
    }
    return packs.map((p) => ({
      collection: p.collection,
      label: p.metadata.label,
      type: p.documentName,
      packageName: p.metadata.packageName,
      packageType: p.metadata.packageType,
      locked: p.locked
    }));
  },

  "compendiums.search": async ({ query, packId, type, limit = 30 } = {}) => {
    const q = String(query ?? "").toLowerCase();
    let packs = packId ? [game.packs.get(packId)].filter(Boolean) : game.packs.contents;
    if (type) {
      packs = packs.filter((p) => p.documentName === type);
    }

    const results = [];
    for (const pack of packs) {
      const index = await pack.getIndex();
      for (const entry of index.contents) {
        if (!q || entry.name.toLowerCase().includes(q)) {
          results.push({
            uuid: entry.uuid ?? `Compendium.${pack.collection}.${pack.documentName}.${entry._id}`,
            id: entry._id,
            name: entry.name,
            type: entry.type ?? pack.documentName,
            img: entry.img ?? null,
            packId: pack.collection,
            packLabel: pack.metadata.label
          });
          if (results.length >= limit) return results;
        }
      }
    }
    return results;
  },

  "compendiums.import": async ({ uuid, packId, documentId, folderPath } = {}) => {
    let doc = null;
    if (uuid) {
      doc = await fromUuid(uuid);
    } else if (packId && documentId) {
      const pack = game.packs.get(packId);
      if (!pack) throw new Error(`Compendium pack not found: "${packId}"`);
      doc = await pack.getDocument(documentId);
    }
    if (!doc) throw new Error(`Compendium document not found: "${uuid ?? `${packId}/${documentId}`}"`);

    const docType = doc.documentName;
    let folderId = null;
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, docType, { createMissing: true });
      folderId = folder?.id ?? null;
    }

    const collection = game.collections.get(docType);
    if (!collection) throw new Error(`No world collection for document type "${docType}"`);

    const data = doc.toObject();
    delete data._id;
    if (folderId) data.folder = folderId;

    const imported = await collection.documentClass.create(data);
    return {
      id: imported.id,
      uuid: imported.uuid,
      name: imported.name,
      documentType: docType,
      folderId: imported.folder?.id ?? null
    };
  }
};
