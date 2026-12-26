import { getSystemAdapter } from "../adapters/index.mjs";
import { getFolderPath, mcpGeneratedFlags, resolveOrCreateFolder } from "../utils.mjs";

async function buildEmbeddedActorItems(adapter, { compendiumItemUuids, actions, items } = {}) {
  const embedded = [];
  if (Array.isArray(compendiumItemUuids)) {
    for (const itemUuid of compendiumItemUuids) {
      if (!itemUuid) continue;
      const itemDoc = await fromUuid(itemUuid);
      if (!itemDoc) throw new Error(`Compendium item UUID not found: "${itemUuid}"`);
      const obj = itemDoc.toObject();
      delete obj._id;
      embedded.push(obj);
    }
  }
  if (Array.isArray(actions) && actions.length > 0 && typeof adapter.buildItemsFromActions === "function") {
    embedded.push(...adapter.buildItemsFromActions(actions));
  }
  if (Array.isArray(items) && items.length > 0) {
    embedded.push(...items);
  }
  return embedded;
}

export const actorHandlers = {
  "actors.list": async ({ type, folderPath, limit = 100 } = {}) => {
    const adapter = getSystemAdapter();
    let actors = game.actors.contents;
    if (type) {
      actors = actors.filter((a) => a.type === type);
    }
    if (folderPath) {
      const q = String(folderPath).replace(/^\/+|\/+$/g, "").toLowerCase();
      actors = actors.filter((a) => {
        if (!a.folder) return false;
        const fullPath = getFolderPath(a.folder).toLowerCase();
        const leafName = String(a.folder.name ?? "").toLowerCase();
        return fullPath === q || fullPath.startsWith(`${q}/`) || leafName === q;
      });
    }
    return actors.slice(0, limit).map((a) => adapter.summarizeActor(a));
  },

  "actors.get": async ({ actorId, view = "full" } = {}) => {
    const actor =
      game.actors.get(actorId) ??
      game.actors.find((a) => a.name.toLowerCase() === String(actorId).toLowerCase());
    if (!actor) throw new Error(`Actor not found: "${actorId}"`);
    return getSystemAdapter().detailActor(actor, { view });
  },

  "actors.search": async ({ query, type, limit = 25 } = {}) => {
    const adapter = getSystemAdapter();
    const q = String(query ?? "").toLowerCase();
    return game.actors.contents
      .filter((a) => (!type || a.type === type) && a.name.toLowerCase().includes(q))
      .slice(0, limit)
      .map((a) => adapter.summarizeActor(a));
  },

  "actors.create": async ({
    name,
    type,
    img,
    folderPath,
    shorthand,
    system,
    prototypeToken,
    actions,
    compendiumItemUuids,
    items,
    batch,
    source
  } = {}) => {
    if (!name) throw new Error("name is required");
    const adapter = getSystemAdapter();

    let folderId = null;
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, "Actor", { createMissing: true, batch, source });
      folderId = folder?.id ?? null;
    }

    // Validate & build embedded items BEFORE creating the actor so bad UUIDs leave no orphan actor
    const embedded = await buildEmbeddedActorItems(adapter, { compendiumItemUuids, actions, items });

    const actorData = adapter.buildActorData({
      name,
      type,
      img,
      folderId,
      shorthand,
      system,
      prototypeToken
    });
    actorData.flags = foundry.utils.mergeObject(actorData.flags ?? {}, mcpGeneratedFlags({ batch, source: source || "actor" }), { inplace: false });

    const actor = await Actor.create(actorData);

    let itemsCreated = 0;
    if (embedded.length > 0) {
      const createdItems = await actor.createEmbeddedDocuments("Item", embedded);
      itemsCreated = createdItems.length;
    }

    return {
      ...adapter.summarizeActor(actor),
      itemsCreated
    };
  },

  "actors.update": async ({
    actorId,
    name,
    img,
    folderPath,
    shorthand,
    system,
    prototypeToken,
    actions,
    compendiumItemUuids,
    items,
    replaceItems = false
  } = {}) => {
    const actor =
      game.actors.get(actorId) ??
      game.actors.find((a) => a.name.toLowerCase() === String(actorId).toLowerCase());
    if (!actor) throw new Error(`Actor not found: "${actorId}"`);

    const adapter = getSystemAdapter();
    let folderId;
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, "Actor", { createMissing: true });
      folderId = folder?.id ?? null;
    }

    const update = adapter.buildActorUpdate({ name, img, folderId, shorthand, system, prototypeToken });
    await actor.update(update);

    let itemsReplaced = null;
    if (replaceItems) {
      // Build & validate new embedded items BEFORE deleting existing items
      const embedded = await buildEmbeddedActorItems(adapter, { compendiumItemUuids, actions, items });
      const existingItems = Array.isArray(actor.items?.contents)
        ? actor.items.contents
        : Array.isArray(actor.items)
          ? actor.items
          : [];
      const oldIds = existingItems.map((i) => i.id).filter(Boolean);
      if (oldIds.length > 0) {
        await actor.deleteEmbeddedDocuments("Item", oldIds);
      }
      if (embedded.length > 0) {
        const created = await actor.createEmbeddedDocuments("Item", embedded);
        itemsReplaced = created.length;
      } else {
        itemsReplaced = 0;
      }
    }

    return {
      ...adapter.summarizeActor(actor),
      ...(itemsReplaced !== null ? { itemsReplaced } : {})
    };
  },

  "actors.delete": async ({ actorId } = {}) => {
    const actor = game.actors.get(actorId);
    if (!actor) throw new Error(`Actor "${actorId}" not found.`);
    const name = actor.name;
    await actor.delete();
    return { deleted: true, id: actorId, name };
  },

  "actors.items": async ({ actorId, operation, items, itemId, updates, compendiumUuid } = {}) => {
    const actor =
      game.actors.get(actorId) ??
      game.actors.find((a) => a.name.toLowerCase() === String(actorId).toLowerCase());
    if (!actor) throw new Error(`Actor not found: "${actorId}"`);

    switch (operation) {
      case "list":
        return actor.items.map((i) => ({ id: i.id, name: i.name, type: i.type, img: i.img }));
      case "add": {
        const docs = [];
        if (compendiumUuid) {
          const fromUuidDoc = await fromUuid(compendiumUuid);
          if (!fromUuidDoc) throw new Error(`Compendium item not found: "${compendiumUuid}"`);
          docs.push(fromUuidDoc.toObject());
        }
        if (Array.isArray(items)) {
          docs.push(...items);
        }
        const created = await actor.createEmbeddedDocuments("Item", docs);
        return { created: created.map((i) => ({ id: i.id, name: i.name, type: i.type })) };
      }
      case "update": {
        const item = actor.items.get(itemId);
        if (!item) throw new Error(`Item "${itemId}" not found on actor "${actor.name}"`);
        await item.update(updates ?? {});
        return { id: item.id, name: item.name };
      }
      case "delete": {
        const ids = Array.isArray(itemId) ? itemId : [itemId].filter(Boolean);
        const deleted = await actor.deleteEmbeddedDocuments("Item", ids);
        return { deletedCount: deleted.length };
      }
      default:
        throw new Error(`Unsupported actors.items operation: "${operation}"`);
    }
  }
};
