import { getSystemAdapter } from "../adapters/index.mjs";
import { mcpGeneratedFlags, normalizeDataPath, resolveOrCreateFolder } from "../utils.mjs";

function getCompendiumCollectionClass() {
  return foundry?.documents?.collections?.CompendiumCollection ?? globalThis.CompendiumCollection;
}

function resolvePack(packId) {
  if (!packId) throw new Error("packId is required.");
  const direct = game.packs.get(packId);
  if (direct) return direct;
  const byLabel = game.packs.find((p) => p.metadata.label.toLowerCase() === String(packId).toLowerCase());
  if (byLabel) return byLabel;
  throw new Error(`Compendium pack not found: "${packId}"`);
}

/**
 * Find or recursively create a nested folder path inside a specific Compendium pack.
 */
async function resolveOrCreateCompendiumFolder(pack, folderPath, { color, createMissing = true } = {}) {
  const normalized = normalizeDataPath(folderPath);
  if (!normalized) return null;

  const segments = normalized.split("/");
  let parentId = null;
  let currentFolder = null;

  for (let i = 0; i < segments.length; i++) {
    const name = segments[i];
    const existing = pack.folders.find(
      (f) => f.name === name && ((f.folder?.id ?? f.folder ?? null) === parentId)
    );
    if (existing) {
      currentFolder = existing;
      parentId = existing.id;
    } else {
      if (!createMissing) return null;
      const folderData = {
        name,
        type: pack.documentName,
        folder: parentId,
        flags: mcpGeneratedFlags({ source: "compendium-folder" })
      };
      if (color && i === segments.length - 1) {
        folderData.color = color;
      }
      currentFolder = await Folder.create(folderData, { pack: pack.collection });
      parentId = currentFolder.id;
    }
  }
  return currentFolder;
}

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

  "compendiums.search": async ({ query, packId, type, limit = 50 } = {}) => {
    const q = String(query ?? "").toLowerCase();
    let packs = packId ? [resolvePack(packId)] : game.packs.contents;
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

  "compendiums.get": async ({ uuid, packId, documentId, includeItems = true } = {}) => {
    let doc = null;
    if (uuid) {
      doc = await fromUuid(uuid);
    } else if (packId && documentId) {
      const pack = resolvePack(packId);
      doc = await pack.getDocument(documentId);
    }
    if (!doc) throw new Error(`Compendium document not found: "${uuid ?? `${packId}/${documentId}`}"`);

    const obj = doc.toObject();
    if (!includeItems && Array.isArray(obj.items)) {
      obj.items = obj.items.map((i) => ({ _id: i._id, name: i.name, type: i.type, img: i.img }));
    }
    return {
      uuid: doc.uuid,
      id: doc.id,
      name: doc.name,
      documentName: doc.documentName,
      packId: doc.pack ?? null,
      data: obj
    };
  },

  "compendiums.create_pack": async ({ label, name, type = "Actor", system } = {}) => {
    if (!label) throw new Error("label is required.");
    const slug =
      name ||
      String(label)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

    const expectedCollection = `world.${slug}`;
    const existing =
      game.packs.get(expectedCollection) ??
      game.packs.find(
        (p) =>
          p.metadata.packageType === "world" &&
          p.documentName === type &&
          p.metadata.label.toLowerCase() === String(label).toLowerCase()
      );

    if (existing) {
      return {
        created: false,
        collection: existing.collection,
        label: existing.metadata.label,
        type: existing.documentName,
        locked: existing.locked
      };
    }

    const CompendiumCls = getCompendiumCollectionClass();
    const pack = await CompendiumCls.createCompendium({
      label,
      name: slug,
      type,
      system: system || game.system.id
    });

    return {
      created: true,
      collection: pack.collection,
      label: pack.metadata.label,
      type: pack.documentName,
      locked: pack.locked
    };
  },

  "compendiums.upsert_actor": async ({
    packId,
    documentId,
    name,
    type,
    img,
    folderPath,
    folderColor,
    shorthand,
    system,
    prototypeToken,
    actions,
    compendiumItemUuids,
    items,
    overwrite = true,
    batch,
    source
  } = {}) => {
    if (!name) throw new Error("name is required.");
    const pack = resolvePack(packId);
    if (pack.documentName !== "Actor") {
      throw new Error(`Compendium "${pack.collection}" is of type "${pack.documentName}", expected "Actor".`);
    }
    if (pack.locked) {
      throw new Error(`Compendium "${pack.collection}" is locked. Unlock it first or target a world compendium.`);
    }

    const adapter = getSystemAdapter();
    let folderId = null;
    if (folderPath) {
      const folder = await resolveOrCreateCompendiumFolder(pack, folderPath, {
        color: folderColor,
        createMissing: true
      });
      folderId = folder?.id ?? null;
    }

    const actorData = adapter.buildActorData({
      name,
      type,
      img,
      folderId,
      shorthand,
      system,
      prototypeToken
    });
    actorData.flags = foundry.utils.mergeObject(
      actorData.flags ?? {},
      mcpGeneratedFlags({ batch, source: source || "compendium-actor" }),
      { inplace: false }
    );

    // Assemble embedded items from compendiumItemUuids + friendly actions + raw items
    const embeddedItems = [];
    if (Array.isArray(compendiumItemUuids)) {
      for (const itemUuid of compendiumItemUuids) {
        if (!itemUuid) continue;
        const itemDoc = await fromUuid(itemUuid);
        if (!itemDoc) {
          throw new Error(`Compendium item UUID not found: "${itemUuid}"`);
        }
        const itemObj = itemDoc.toObject();
        delete itemObj._id;
        embeddedItems.push(itemObj);
      }
    }
    if (Array.isArray(actions) && actions.length > 0 && typeof adapter.buildItemsFromActions === "function") {
      embeddedItems.push(...adapter.buildItemsFromActions(actions));
    }
    if (Array.isArray(items) && items.length > 0) {
      for (const rawItem of items) {
        const cloned = foundry.utils.deepClone(rawItem);
        delete cloned._id;
        embeddedItems.push(cloned);
      }
    }
    if (embeddedItems.length > 0) {
      actorData.items = embeddedItems;
    }

    // Check if an existing actor with same ID or name already exists in this pack
    const index = await pack.getIndex();
    let existingEntry = documentId ? index.get(documentId) : null;
    if (!existingEntry) {
      existingEntry = index.find((e) => e.name.toLowerCase() === String(name).toLowerCase());
    }

    let doc;
    let actionTaken = "created";

    if (existingEntry) {
      if (!overwrite) {
        return {
          action: "skipped",
          id: existingEntry._id,
          uuid: existingEntry.uuid ?? `Compendium.${pack.collection}.Actor.${existingEntry._id}`,
          name: existingEntry.name,
          packId: pack.collection
        };
      }
      const existingDoc = await pack.getDocument(existingEntry._id);
      if (existingDoc) {
        await existingDoc.delete();
        actionTaken = "replaced";
      }
    }

    doc = await Actor.create(actorData, { pack: pack.collection });

    return {
      action: actionTaken,
      id: doc.id,
      uuid: doc.uuid,
      name: doc.name,
      packId: pack.collection,
      folderPath: folderPath ?? null,
      cr: doc.system?.details?.cr ?? null,
      hp: doc.system?.attributes?.hp?.max ?? null,
      ac: doc.system?.attributes?.ac?.flat ?? doc.system?.attributes?.ac?.value ?? null,
      itemCount: doc.items?.size ?? 0
    };
  },

  "compendiums.delete_doc": async ({ packId, documentId } = {}) => {
    const pack = resolvePack(packId);
    if (pack.locked) {
      throw new Error(`Compendium "${pack.collection}" is locked.`);
    }
    const doc = await pack.getDocument(documentId);
    if (!doc) throw new Error(`Document "${documentId}" not found in "${pack.collection}".`);
    const name = doc.name;
    await doc.delete();
    return { deleted: true, packId: pack.collection, id: documentId, name };
  },

  "compendiums.import": async ({ uuid, packId, documentId, folderPath } = {}) => {
    let doc = null;
    if (uuid) {
      doc = await fromUuid(uuid);
    } else if (packId && documentId) {
      const pack = resolvePack(packId);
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
