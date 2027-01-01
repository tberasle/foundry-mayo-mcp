import { getSystemAdapter } from "../adapters/index.mjs";
import { mcpGeneratedFlags, normalizeDataPath, resolveOrCreateFolder, resolveScene } from "../utils.mjs";
import {
  formatCompendiumSummary,
  getByPath,
  getDefaultCurrencyDenomination,
  stripFoundryBookkeeping
} from "../formatters.mjs";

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

function getCompendiumFolderPath(pack, folderRef) {
  if (!folderRef) return null;
  let cur = typeof folderRef === "string" ? pack?.folders?.get(folderRef) : folderRef;
  if (!cur) return typeof folderRef === "string" ? folderRef : null;
  const parts = [];
  let guard = 0;
  while (cur && guard++ < 20) {
    if (cur.name) parts.unshift(cur.name);
    const parent = cur.folder;
    cur = typeof parent === "string" ? pack?.folders?.get(parent) : parent;
  }
  return parts.length > 0 ? parts.join("/") : null;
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

  "compendiums.search": async ({ query, packId, type, limit = 50, fields, compact = false, includeImg = true } = {}) => {
    const q = String(query ?? "").toLowerCase();
    let packs = packId ? [resolvePack(packId)] : game.packs.contents;
    if (type) {
      packs = packs.filter((p) => p.documentName === type);
    }
    const extraFields = Array.isArray(fields) ? fields.filter(Boolean) : [];

    const results = [];
    const packLabels = {};
    for (const pack of packs) {
      const index = await pack.getIndex(extraFields.length > 0 ? { fields: extraFields } : undefined);
      for (const entry of index.contents) {
        if (!q || entry.name.toLowerCase().includes(q)) {
          const uuid = entry.uuid ?? `Compendium.${pack.collection}.${pack.documentName}.${entry._id}`;
          let row;
          if (compact) {
            packLabels[pack.collection] = pack.metadata.label;
            row = {
              uuid,
              name: entry.name,
              type: entry.type ?? pack.documentName,
              ...(includeImg && entry.img ? { img: entry.img } : {})
            };
          } else {
            row = {
              uuid,
              id: entry._id,
              name: entry.name,
              type: entry.type ?? pack.documentName,
              img: entry.img ?? null,
              packId: pack.collection,
              packLabel: pack.metadata.label
            };
          }
          if (extraFields.length > 0) {
            const fieldValues = {};
            for (const f of extraFields) {
              if (f === "folder") {
                fieldValues.folder = getCompendiumFolderPath(pack, entry.folder);
              } else {
                const val = getByPath(entry, f);
                if (val !== undefined) fieldValues[f] = val;
              }
            }
            if (Object.keys(fieldValues).length > 0) {
              row.fields = fieldValues;
            }
          }
          results.push(row);
          if (results.length >= limit) {
            return compact ? { count: results.length, truncated: true, packs: packLabels, results } : results;
          }
        }
      }
    }
    return compact ? { count: results.length, packs: packLabels, results } : results;
  },

  "compendiums.get": async ({ uuid, packId, documentId, includeItems = true, view = "full" } = {}) => {
    let doc = null;
    if (uuid) {
      doc = await fromUuid(uuid);
    } else if (packId && documentId) {
      const pack = resolvePack(packId);
      doc = await pack.getDocument(documentId);
    }
    if (!doc) throw new Error(`Compendium document not found: "${uuid ?? `${packId}/${documentId}`}"`);

    const obj = doc.toObject();
    if (view === "summary") {
      const pack = doc.pack ? game.packs.get(doc.pack) : null;
      return formatCompendiumSummary(obj, {
        documentName: doc.documentName,
        uuid: doc.uuid,
        id: doc.id,
        name: doc.name,
        packId: doc.pack ?? null,
        folder: getCompendiumFolderPath(pack, doc.folder)
      });
    }

    if (!includeItems && Array.isArray(obj.items)) {
      obj.items = obj.items.map((i) => ({ _id: i._id, name: i.name, type: i.type, img: i.img }));
    }
    return {
      view: "full",
      uuid: doc.uuid,
      id: doc.id,
      name: doc.name,
      documentName: doc.documentName,
      packId: doc.pack ?? null,
      data: stripFoundryBookkeeping(obj)
    };
  },

  "compendiums.create_pack": async ({ label, name, type = "Actor", system, folderName, folderColor } = {}) => {
    if (!label) throw new Error("label is required.");
    const slug =
      name ||
      String(label)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

    const expectedCollection = `world.${slug}`;
    let pack =
      game.packs.get(expectedCollection) ??
      game.packs.find(
        (p) =>
          p.metadata.packageType === "world" &&
          p.documentName === type &&
          p.metadata.label.toLowerCase() === String(label).toLowerCase()
      );

    let created = false;
    if (!pack) {
      const CompendiumCls = getCompendiumCollectionClass();
      pack = await CompendiumCls.createCompendium({
        label,
        name: slug,
        type,
        system: system || game.system.id
      });
      created = true;
    }

    let compendiumFolderId = pack.folder?.id ?? null;
    if (folderName) {
      const folder = await resolveOrCreateFolder(folderName, "Compendium", {
        color: folderColor,
        createMissing: true
      });
      if (folder && pack.folder?.id !== folder.id) {
        await pack.setFolder(folder.id);
        compendiumFolderId = folder.id;
      }
    }

    return {
      created,
      collection: pack.collection,
      label: pack.metadata.label,
      type: pack.documentName,
      locked: pack.locked,
      folderId: compendiumFolderId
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
      if (existingDoc && existingDoc.type === actorData.type) {
        const updatePayload = { ...actorData };
        delete updatePayload.items;
        await existingDoc.update(updatePayload);
        const existingItems = Array.isArray(existingDoc.items?.contents)
          ? existingDoc.items.contents
          : Array.isArray(existingDoc.items)
            ? existingDoc.items
            : [];
        const oldItemIds = existingItems.map((i) => i.id).filter(Boolean);
        if (oldItemIds.length > 0) {
          await existingDoc.deleteEmbeddedDocuments("Item", oldItemIds);
        }
        if (embeddedItems.length > 0) {
          await existingDoc.createEmbeddedDocuments("Item", embeddedItems);
        }
        doc = existingDoc;
        actionTaken = "updated";
      } else if (existingDoc) {
        await existingDoc.delete();
        actionTaken = "replaced";
      }
    }

    if (!doc) {
      doc = await Actor.create(actorData, { pack: pack.collection });
    }

    return {
      action: actionTaken,
      id: doc.id,
      uuid: doc.uuid,
      name: doc.name,
      packId: pack.collection,
      folderPath: folderPath ?? null,
      cr: doc.system?.details?.cr ?? null,
      hp: doc.system?.attributes?.hp?.max ?? null,
      ac: doc.system?.attributes?.ac?.value ?? doc.system?.attributes?.ac?.override ?? doc.system?.attributes?.ac?.flat ?? null,
      itemCount: doc.items?.size ?? 0
    };
  },

  "compendiums.upsert_item": async ({
    packId,
    documentId,
    name,
    type = "loot",
    img,
    folderPath,
    folderColor,
    descriptionHtml,
    quantity = 1,
    weight,
    price,
    rarity,
    subtype,
    properties,
    uses,
    action,
    system,
    overwrite = true,
    batch,
    source
  } = {}) => {
    if (!name) throw new Error("name is required.");
    const pack = resolvePack(packId);
    if (pack.documentName !== "Item") {
      throw new Error(`Compendium "${pack.collection}" is of type "${pack.documentName}", expected "Item".`);
    }
    if (pack.locked) {
      throw new Error(`Compendium "${pack.collection}" is locked. Unlock it first or target a world compendium.`);
    }

    let folderId = null;
    if (folderPath) {
      const folder = await resolveOrCreateCompendiumFolder(pack, folderPath, {
        color: folderColor,
        createMissing: true
      });
      folderId = folder?.id ?? null;
    }

    const defaultIcons = {
      loot: "icons/commodities/treasure/token-gold-gem-purple.webp",
      consumable: "icons/consumables/potions/bottle-conical-corked-cyan.webp",
      weapon: "icons/weapons/guns/pistol-auto-tech-teal.webp",
      equipment: "icons/equipment/neck/amulet-geometric-gold-red.webp",
      tool: "icons/tools/hand/wrench-steel-grey.webp",
      container: "icons/containers/chest/chest-reinforced-steel-brown.webp"
    };

    const sysData = {
      description: { value: descriptionHtml ?? "" },
      quantity: Number(quantity ?? 1),
      ...(weight !== undefined ? { weight: typeof weight === "number" ? { value: weight, units: "lb" } : weight } : {}),
      ...(price !== undefined
        ? { price: typeof price === "number" ? { value: price, denomination: getDefaultCurrencyDenomination() } : price }
        : {}),
      ...(rarity !== undefined ? { rarity: String(rarity) } : {}),
      ...(subtype ? { type: { value: String(subtype) } } : {}),
      ...(Array.isArray(properties) && properties.length > 0 ? { properties } : {})
    };

    if (uses && typeof uses === "object") {
      sysData.uses = {
        max: String(uses.max ?? 1),
        spent: 0,
        ...(uses.autoDestroy !== undefined ? { autoDestroy: Boolean(uses.autoDestroy) } : {}),
        ...(uses.period
          ? { recovery: [{ period: String(uses.period), type: "recoverAll" }] }
          : {})
      };
    }

    // Optional clickable dnd5e v5 activity (healing, save, attack, utility) built via adapter
    const adapter = getSystemAdapter();
    if (action && typeof adapter.buildItemsFromActions === "function") {
      const built = adapter.buildItemsFromActions([
        {
          ...action,
          name,
          descriptionHtml,
          itemType: type === "weapon" ? "weapon" : "feat"
        }
      ]);
      const first = built[0];
      if (first?.system?.activities) {
        sysData.activities = first.system.activities;
      }
      if (first?.system?.damage && !sysData.damage) {
        sysData.damage = first.system.damage;
      }
      if (first?.system?.range && !sysData.range) {
        sysData.range = first.system.range;
      }
    }

    const mergedSystem = foundry.utils.mergeObject(sysData, system ?? {}, { inplace: false });
    const itemData = {
      name,
      type,
      img: img || defaultIcons[type] || defaultIcons.loot,
      ...(folderId ? { folder: folderId } : {}),
      system: mergedSystem,
      flags: mcpGeneratedFlags({ batch, source: source || "compendium-item" })
    };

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
          uuid: existingEntry.uuid ?? `Compendium.${pack.collection}.Item.${existingEntry._id}`,
          name: existingEntry.name,
          packId: pack.collection
        };
      }
      const existingDoc = await pack.getDocument(existingEntry._id);
      if (existingDoc && existingDoc.type === itemData.type) {
        const updatePayload = foundry.utils.deepClone(itemData);
        // Remove stale activity keys so overwrites never duplicate clickable Attack/Save/Heal buttons
        if (updatePayload.system?.activities && typeof updatePayload.system.activities === "object") {
          const prevActs = existingDoc.system?.activities;
          const prevKeys =
            prevActs instanceof Map || typeof prevActs?.keys === "function"
              ? Array.from(prevActs.keys())
              : prevActs && typeof prevActs === "object"
                ? Object.keys(prevActs)
                : [];
          for (const oldKey of prevKeys) {
            if (!(oldKey in updatePayload.system.activities)) {
              updatePayload.system.activities[`-=${oldKey}`] = null;
            }
          }
        }
        await existingDoc.update(updatePayload);
        doc = existingDoc;
        actionTaken = "updated";
      } else if (existingDoc) {
        await existingDoc.delete();
        actionTaken = "replaced";
      }
    }

    if (!doc) {
      doc = await Item.create(itemData, { pack: pack.collection });
    }
    return {
      action: actionTaken,
      id: doc.id,
      uuid: doc.uuid,
      name: doc.name,
      type: doc.type,
      packId: pack.collection,
      folderPath: folderPath ?? null,
      img: doc.img
    };
  },

  "compendiums.upsert_scene": async ({
    packId,
    sceneId,
    documentId,
    name,
    folderPath,
    folderColor,
    stripTokens = true,
    stripNotes = false,
    stripRegions = false,
    overwrite = true,
    batch,
    source
  } = {}) => {
    const pack = resolvePack(packId);
    if (pack.documentName !== "Scene") {
      throw new Error(`Compendium "${pack.collection}" is of type "${pack.documentName}", expected "Scene".`);
    }
    if (pack.locked) {
      throw new Error(`Compendium "${pack.collection}" is locked. Unlock it first or target a world compendium.`);
    }
    const scene = resolveScene(sceneId);

    let folderId = null;
    if (folderPath) {
      const folder = await resolveOrCreateCompendiumFolder(pack, folderPath, {
        color: folderColor,
        createMissing: true
      });
      folderId = folder?.id ?? null;
    }

    const sceneData = foundry.utils.deepClone(scene.toObject());
    delete sceneData._id;
    sceneData.name = String(name || scene.name);
    sceneData.active = false;
    sceneData.navigation = false;
    sceneData.folder = folderId;
    if (stripTokens) sceneData.tokens = [];
    if (stripNotes) sceneData.notes = [];
    if (stripRegions) sceneData.regions = [];
    sceneData.flags = foundry.utils.mergeObject(
      sceneData.flags ?? {},
      mcpGeneratedFlags({ batch, source: source || "compendium-scene" }),
      { inplace: false }
    );

    const index = await pack.getIndex();
    let existingEntry = documentId ? index.get(documentId) : null;
    if (!existingEntry) {
      existingEntry = index.find((e) => e.name.toLowerCase() === sceneData.name.toLowerCase());
    }

    let actionTaken = "created";
    let doc;
    if (existingEntry) {
      if (!overwrite) {
        return {
          action: "skipped",
          id: existingEntry._id,
          uuid: existingEntry.uuid ?? `Compendium.${pack.collection}.Scene.${existingEntry._id}`,
          name: existingEntry.name,
          packId: pack.collection
        };
      }
      const existingDoc = await pack.getDocument(existingEntry._id);
      if (existingDoc) {
        await existingDoc.delete();
      }
      sceneData._id = existingEntry._id;
      doc = await Scene.create(sceneData, { pack: pack.collection, keepId: true });
      actionTaken = "updated";
    } else {
      doc = await Scene.create(sceneData, { pack: pack.collection });
    }

    return {
      action: actionTaken,
      id: doc.id,
      uuid: doc.uuid,
      name: doc.name,
      packId: pack.collection,
      folderPath: folderPath ?? null,
      wallCount: doc.walls?.size ?? sceneData.walls?.length ?? 0,
      lightCount: doc.lights?.size ?? sceneData.lights?.length ?? 0,
      soundCount: doc.sounds?.size ?? sceneData.sounds?.length ?? 0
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

  "compendiums.import": async ({ uuid, packId, documentId, folderPath, batch, source } = {}) => {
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
      const folder = await resolveOrCreateFolder(folderPath, docType, { createMissing: true, batch, source });
      folderId = folder?.id ?? null;
    }

    const collection = game.collections.get(docType);
    if (!collection) throw new Error(`No world collection for document type "${docType}"`);

    const data = doc.toObject();
    delete data._id;
    if (folderId) data.folder = folderId;
    if (batch !== undefined || source !== undefined) {
      data.flags = foundry.utils.mergeObject(
        data.flags ?? {},
        mcpGeneratedFlags({ batch, source: source ?? "compendium-import" }),
        { inplace: false }
      );
    }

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
