import { getSystemAdapter } from "../adapters/index.mjs";
import { getFolderPath, MODULE_ID } from "../utils.mjs";
import {
  collectChangedDocuments,
  formatChatMessage,
  parseSinceMs
} from "../formatters.mjs";
import {
  clearSessionLog,
  flushSessionLogNow,
  getSessionLogEntries,
  recordSessionEvent
} from "../session-logger.mjs";

export const worldHandlers = {
  "world.status": async ({ includeModules = false } = {}) => {
    const adapter = getSystemAdapter();
    const activeScene = game.scenes.active;
    const viewedScene = canvas?.scene ?? game.scenes.viewed;
    const activeModules = Array.from(game.modules.values())
      .filter((m) => m.active)
      .map((m) => ({ id: m.id, title: m.title, version: m.version }));

    return {
      world: {
        id: game.world.id,
        title: game.world.title,
        description: game.world.description ?? ""
      },
      foundryVersion: game.version,
      system: {
        id: game.system.id,
        title: game.system.title,
        version: game.system.version,
        adapter: adapter.id
      },
      user: {
        id: game.user.id,
        name: game.user.name,
        isGM: game.user.isGM
      },
      onlineUsers: game.users
        .filter((u) => u.active)
        .map((u) => ({ id: u.id, name: u.name, isGM: u.isGM, character: u.character?.name ?? null })),
      activeScene: activeScene ? { id: activeScene.id, name: activeScene.name } : null,
      viewedScene: viewedScene ? { id: viewedScene.id, name: viewedScene.name } : null,
      counts: {
        scenes: game.scenes.size,
        actors: game.actors.size,
        journals: game.journal.size,
        items: game.items.size,
        folders: game.folders.size,
        macros: game.macros.size,
        rollTables: game.tables.size,
        playlists: game.playlists.size,
        compendiums: game.packs.size,
        chatMessages: game.messages.size
      },
      settings: {
        defaultUploadRoot: game.settings.get(MODULE_ID, "defaultUploadRoot"),
        allowScriptExecution: game.settings.get(MODULE_ID, "allowScriptExecution")
      },
      activeModuleCount: activeModules.length,
      ...(includeModules ? { activeModules } : {})
    };
  },

  "world.recap": async ({ chatLimit = 25, journalLimit = 10, sceneLimit = 10 } = {}) => {
    const messages = game.messages.contents.slice(-Math.min(Math.max(Number(chatLimit) || 25, 1), 100));
    const recentChat = messages.map((m) => ({
      id: m.id,
      timestamp: m.timestamp,
      isoTime: new Date(m.timestamp).toISOString(),
      speaker: m.speaker?.alias || m.author?.name || "Unknown",
      flavor: m.flavor || "",
      content: (m.content || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500),
      rolls: (m.rolls ?? []).map((r) => ({ formula: r.formula, total: r.total })),
      isWhisper: (m.whisper?.length ?? 0) > 0
    }));

    const combat = game.combat
      ? {
          id: game.combat.id,
          started: game.combat.started,
          round: game.combat.round,
          turn: game.combat.turn,
          currentCombatant: game.combat.combatant?.name ?? null,
          combatants: game.combat.combatants.map((c) => ({
            id: c.id,
            name: c.name,
            actorId: c.actorId,
            initiative: c.initiative,
            defeated: c.isDefeated,
            hidden: c.hidden
          }))
        }
      : null;

    const viewedScene = canvas?.scene ?? game.scenes.active ?? game.scenes.viewed;
    const activeSceneSummary = viewedScene
      ? {
          id: viewedScene.id,
          name: viewedScene.name,
          active: viewedScene.active,
          background: viewedScene.levels?.size
            ? (viewedScene.levels.get(viewedScene.initialLevel) ?? viewedScene.levels.contents[0])?.background?.src ?? null
            : viewedScene.background?.src ?? null,
          tokens: viewedScene.tokens.map((t) => ({
            id: t.id,
            name: t.name,
            actorId: t.actorId,
            x: t.x,
            y: t.y,
            hidden: t.hidden
          })),
          notes: viewedScene.notes.map((n) => ({
            id: n.id,
            text: n.text || n.label || "",
            entryId: n.entryId,
            pageId: n.pageId,
            x: n.x,
            y: n.y
          }))
        }
      : null;

    const recentJournals = game.journal.contents
      .slice(-Math.min(Number(journalLimit) || 10, 50))
      .map((j) => ({
        id: j.id,
        name: j.name,
        folder: j.folder?.name ?? null,
        pages: j.pages.map((p) => ({ id: p.id, name: p.name, type: p.type }))
      }));

    const scenes = game.scenes.contents
      .slice(-Math.min(Number(sceneLimit) || 10, 50))
      .map((s) => ({
        id: s.id,
        name: s.name,
        active: s.active,
        navigation: s.navigation,
        folder: s.folder?.name ?? null
      }));

    return {
      worldTitle: game.world.title,
      system: `${game.system.title} (${game.system.id} ${game.system.version})`,
      activeScene: activeSceneSummary,
      combat,
      recentChat,
      recentJournals,
      scenes
    };
  },

  "chat.list": async ({ limit = 30, speaker, includeWhispers = true, since, contentMode = "text" } = {}) => {
    let msgs = game.messages.contents;
    if (!includeWhispers) {
      msgs = msgs.filter((m) => !m.whisper?.length);
    }
    const sinceMs = parseSinceMs(since);
    if (sinceMs !== null) {
      msgs = msgs.filter((m) => Number(m.timestamp ?? 0) >= sinceMs);
    }
    if (speaker) {
      const q = String(speaker).toLowerCase();
      msgs = msgs.filter((m) => (m.speaker?.alias || m.author?.name || "").toLowerCase().includes(q));
    }
    const slice = msgs.slice(-Math.min(Math.max(Number(limit) || 30, 1), 200));
    const resolveUserName = (id) => game.users.get(id)?.name ?? id;
    return slice.map((m) => formatChatMessage(m, { contentMode, resolveUserName }));
  },

  "world.list_changed": async ({ since, types, includePages = true, limit = 200 } = {}) => {
    const sinceMs = parseSinceMs(since);
    if (sinceMs === null) {
      throw new Error("since is required (ISO-8601 string or epoch ms).");
    }
    return collectChangedDocuments({
      collections: {
        Scene: () => game.scenes.contents,
        Actor: () => game.actors.contents,
        Item: () => game.items.contents,
        JournalEntry: () => game.journal.contents,
        RollTable: () => game.tables.contents,
        Playlist: () => game.playlists.contents,
        Macro: () => game.macros.contents,
        Folder: () => game.folders.contents
      },
      sinceMs,
      types,
      includePages,
      limit,
      getFolderPath,
      resolveUserName: (id) => game.users.get(id)?.name ?? id
    });
  },

  "chat.send": async ({ content, alias, flavor, whisperToGM = false } = {}) => {
    if (!content) throw new Error("content is required");
    const msgData = {
      content: String(content),
      flavor: flavor ? String(flavor) : undefined,
      speaker: alias ? { alias: String(alias) } : undefined
    };
    if (whisperToGM) {
      msgData.whisper = game.users.filter((u) => u.isGM).map((u) => u.id);
    }
    const created = await ChatMessage.create(msgData);
    return { id: created.id, timestamp: created.timestamp };
  },

  "combat.get": async () => {
    const combat = game.combat;
    if (!combat) return { active: false, combat: null };
    return {
      active: true,
      combat: {
        id: combat.id,
        sceneId: combat.scene?.id ?? null,
        started: combat.started,
        round: combat.round,
        turn: combat.turn,
        currentCombatant: combat.combatant
          ? { id: combat.combatant.id, name: combat.combatant.name, actorId: combat.combatant.actorId }
          : null,
        combatants: combat.combatants.map((c) => ({
          id: c.id,
          name: c.name,
          actorId: c.actorId,
          tokenId: c.tokenId,
          initiative: c.initiative,
          defeated: c.isDefeated,
          hidden: c.hidden
        }))
      }
    };
  },

  "combat.manage": async ({ operation } = {}) => {
    const combat = game.combat;
    if (!combat && operation !== "create") {
      throw new Error("No active combat encounter.");
    }
    switch (operation) {
      case "create": {
        const created = await Combat.create({ scene: canvas?.scene?.id ?? game.scenes.active?.id ?? null });
        return { id: created.id, started: created.started };
      }
      case "start":
        await combat.startCombat();
        return { round: combat.round, turn: combat.turn };
      case "nextTurn":
        await combat.nextTurn();
        return { round: combat.round, turn: combat.turn, current: combat.combatant?.name ?? null };
      case "previousTurn":
        await combat.previousTurn();
        return { round: combat.round, turn: combat.turn, current: combat.combatant?.name ?? null };
      case "nextRound":
        await combat.nextRound();
        return { round: combat.round, turn: combat.turn };
      case "rollAll":
        await combat.rollAll();
        return { round: combat.round, turn: combat.turn };
      case "rollNPC":
        await combat.rollNPC();
        return { round: combat.round, turn: combat.turn };
      case "end":
        await combat.delete();
        return { ended: true };
      default:
        throw new Error(`Unsupported combat operation: "${operation}"`);
    }
  },

  "dice.roll": async ({ formula, flavor, postToChat = true, whisperToGM = false } = {}) => {
    if (!formula) throw new Error("formula is required");
    const roll = new Roll(String(formula));
    await roll.evaluate();
    let messageId = null;
    if (postToChat) {
      const msg = await roll.toMessage({
        flavor: flavor ? String(flavor) : undefined,
        whisper: whisperToGM ? game.users.filter((u) => u.isGM).map((u) => u.id) : undefined
      });
      messageId = msg?.id ?? null;
    }
    return {
      formula: roll.formula,
      total: roll.total,
      result: roll.result,
      messageId
    };
  },

  "world.list_generated": async ({ types, batch, packId, includeCompendiums } = {}) => {
    const allowedTypes =
      Array.isArray(types) && types.length > 0
        ? types
        : ["Scene", "Actor", "Item", "JournalEntry", "RollTable", "Playlist", "Macro", "Folder"];
    const collections = {
      Scene: () => game.scenes.contents,
      Actor: () => game.actors.contents,
      Item: () => game.items.contents,
      JournalEntry: () => game.journal.contents,
      RollTable: () => game.tables.contents,
      Playlist: () => game.playlists.contents,
      Macro: () => game.macros.contents,
      Folder: () => game.folders.contents
    };

    const matchesBatch = (doc) => {
      const flag = doc.flags?.[MODULE_ID];
      if (!flag?.generated) return false;
      if (batch && String(flag.batch ?? "") !== String(batch)) return false;
      return true;
    };

    const results = [];
    const scanPack = async (pack) => {
      if (types && types.length > 0 && !allowedTypes.includes(pack.documentName)) return;
      const docs = await pack.getDocuments();
      for (const doc of docs) {
        if (matchesBatch(doc)) {
          const flag = doc.flags[MODULE_ID];
          results.push({
            scope: "compendium",
            packId: pack.collection,
            type: doc.documentName,
            id: doc.id,
            uuid: doc.uuid,
            name: doc.name,
            folder: doc.folder?.name ?? null,
            batch: flag.batch ?? null,
            source: flag.source ?? null,
            createdAt: flag.createdAt ?? null
          });
        }
      }
    };

    if (packId) {
      const pack =
        game.packs.get(packId) ??
        game.packs.find((p) => p.metadata.label.toLowerCase() === String(packId).toLowerCase());
      if (!pack) throw new Error(`Compendium pack not found: "${packId}"`);
      await scanPack(pack);
      return { packId: pack.collection, count: results.length, documents: results };
    }

    for (const typeName of allowedTypes) {
      const getter = collections[typeName];
      if (!getter) continue;
      for (const doc of getter()) {
        if (matchesBatch(doc)) {
          const flag = doc.flags[MODULE_ID];
          results.push({
            scope: "world",
            type: typeName,
            id: doc.id,
            uuid: doc.uuid,
            name: doc.name,
            folder: typeName === "Folder" ? getFolderPath(doc) : doc.folder ? getFolderPath(doc.folder) : null,
            batch: flag.batch ?? null,
            source: flag.source ?? null,
            createdAt: flag.createdAt ?? null
          });
        }
      }
    }

    const shouldScanRegions =
      Array.isArray(types) && types.length > 0
        ? types.includes("Region")
        : Boolean(batch);
    if (shouldScanRegions && !packId) {
      for (const scene of game.scenes.contents) {
        for (const region of scene.regions?.contents ?? []) {
          if (matchesBatch(region)) {
            const flag = region.flags[MODULE_ID];
            results.push({
              scope: "embedded",
              type: "Region",
              sceneId: scene.id,
              sceneName: scene.name,
              id: region.id,
              uuid: region.uuid,
              name: region.name,
              batch: flag.batch ?? null,
              source: flag.source ?? null,
              createdAt: flag.createdAt ?? null
            });
          }
        }
      }
    }

    const shouldScanCompendiums = includeCompendiums ?? Boolean(batch);
    if (shouldScanCompendiums) {
      const worldPacks = game.packs.filter((p) => p.metadata.packageType === "world" && !p.locked);
      for (const pack of worldPacks) {
        await scanPack(pack);
      }
    }

    return {
      scope: shouldScanCompendiums ? "world+compendiums" : "world",
      count: results.length,
      documents: results
    };
  },

  "world.cleanup_generated": async ({ types, batch, packId, includeCompendiums, dryRun = true, confirm } = {}) => {
    const listed = await worldHandlers["world.list_generated"]({ types, batch, packId, includeCompendiums });
    if (dryRun) {
      return {
        dryRun: true,
        wouldDeleteCount: listed.count,
        documents: listed.documents,
        hint: "Re-run with dryRun: false and confirm: 'DELETE_GENERATED' to permanently delete ONLY these MCP-tagged documents."
      };
    }

    if (confirm !== "DELETE_GENERATED") {
      throw new Error("Safety interlock: pass confirm: 'DELETE_GENERATED' with dryRun: false to delete MCP-tagged documents.");
    }

    const deleted = [];
    const compItems = listed.documents.filter((d) => d.scope === "compendium");
    const embeddedRegions = listed.documents.filter((d) => d.scope === "embedded" && d.type === "Region");
    const worldItems = listed.documents.filter((d) => d.scope !== "compendium" && d.scope !== "embedded");

    for (const item of compItems) {
      const pack = game.packs.get(item.packId);
      if (!pack || pack.locked) continue;
      const doc = await pack.getDocument(item.id);
      if (doc?.flags?.[MODULE_ID]?.generated === true) {
        await doc.delete();
        deleted.push(item);
      }
    }

    // Delete embedded Regions on surviving scenes (skipping scenes being deleted in this same batch)
    const deletedSceneIds = new Set(worldItems.filter((d) => d.type === "Scene").map((d) => d.id));
    const regionsByScene = new Map();
    for (const reg of embeddedRegions) {
      if (deletedSceneIds.has(reg.sceneId)) continue;
      if (!regionsByScene.has(reg.sceneId)) regionsByScene.set(reg.sceneId, []);
      regionsByScene.get(reg.sceneId).push(reg);
    }
    for (const [sceneId, regs] of regionsByScene.entries()) {
      const scene = game.scenes.get(sceneId);
      if (!scene) continue;
      const verifiedIds = [];
      for (const reg of regs) {
        const doc = scene.regions?.get(reg.id);
        if (doc?.flags?.[MODULE_ID]?.generated === true) {
          verifiedIds.push(reg.id);
        }
      }
      if (verifiedIds.length > 0) {
        await scene.deleteEmbeddedDocuments("Region", verifiedIds);
        for (const reg of regs) {
          if (verifiedIds.includes(reg.id)) deleted.push(reg);
        }
      }
    }

    // Delete non-folder world documents first, then folders deepest-first
    const nonFolders = worldItems.filter((d) => d.type !== "Folder");
    const folders = worldItems
      .filter((d) => d.type === "Folder")
      .sort((a, b) => (b.folder?.split("/").length ?? 0) - (a.folder?.split("/").length ?? 0));

    const colMap = {
      Scene: () => game.scenes,
      Actor: () => game.actors,
      Item: () => game.items,
      JournalEntry: () => game.journal,
      RollTable: () => game.tables,
      Playlist: () => game.playlists,
      Macro: () => game.macros,
      Folder: () => game.folders
    };

    for (const item of [...nonFolders, ...folders]) {
      const doc = colMap[item.type]?.()?.get(item.id);
      if (doc?.flags?.[MODULE_ID]?.generated === true) {
        await doc.delete();
        deleted.push(item);
      }
    }

    return { dryRun: false, deletedCount: deleted.length, deleted };
  },

  "world.session_log": async ({
    operation = "get",
    since,
    until,
    types,
    limit = 200,
    includeSummary = true,
    label,
    notes,
    beforeIso,
    confirm
  } = {}) => {
    switch (operation) {
      case "get":
        return await getSessionLogEntries({ since, until, types, limit, includeSummary });
      case "mark": {
        if (!label) throw new Error("label is required for operation='mark' (e.g., 'Session 5 End').");
        const entry = recordSessionEvent("session.marker", {
          label: String(label),
          notes: notes ? String(notes) : "",
          summary: `Session marker: ${String(label)}`
        });
        await flushSessionLogNow();
        return { marked: true, entry };
      }
      case "clear":
        return await clearSessionLog({ beforeIso, confirm });
      default:
        throw new Error(`Unsupported session_log operation: "${operation}"`);
    }
  }
};
