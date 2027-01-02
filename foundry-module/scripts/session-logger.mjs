import { getFolderPath, MODULE_ID } from "./utils.mjs";
import { parseSinceMs } from "./formatters.mjs";

const SETTING_LOG = "sessionActivityLog";
const SETTING_MAX = "sessionLogMaxEntries";
const SETTING_ENABLED = "enableSessionLogging";

const DEFAULT_MAX_ENTRIES = 2000;
const FLUSH_DEBOUNCE_MS = 400;

let pendingEvents = [];
let flushTimer = null;
let flushPromise = null;
let lastActiveScene = null;
const actorSnapshots = new Map();

function snapshotActor(actor) {
  if (!actor?.id) return;
  const currency = actor.system?.currency ? foundry.utils.deepClone(actor.system.currency) : {};
  const hpRaw = actor.system?.attributes?.hp?.value;
  actorSnapshots.set(actor.id, {
    currency,
    hp: typeof hpRaw === "number" ? hpRaw : Number(hpRaw ?? 0)
  });
}

function isPrimaryGM() {
  if (!globalThis.game?.user?.isGM) return false;
  const activeGM = globalThis.game.users?.activeGM;
  return !activeGM || activeGM.id === globalThis.game.user.id;
}

function isLoggingEnabled() {
  try {
    return Boolean(game.settings.get(MODULE_ID, SETTING_ENABLED));
  } catch {
    return true;
  }
}

function getMaxEntries() {
  try {
    const val = Number(game.settings.get(MODULE_ID, SETTING_MAX));
    if (Number.isFinite(val) && val >= 100 && val <= 10000) return Math.floor(val);
  } catch {
    // ignore
  }
  return DEFAULT_MAX_ENTRIES;
}

function isTrackedPartyActor(actor) {
  if (!actor) return false;
  if (actor.type === "character" && actor.hasPlayerOwner) return true;
  if (
    (actor.type === "mage-hand-press-dark-matter.ship" || actor.type === "vehicle") &&
    actor.hasPlayerOwner
  ) {
    return true;
  }
  const configuredShip = String(game.settings.get(MODULE_ID, "partyShipActorId") ?? "").trim();
  if (configuredShip && (actor.id === configuredShip || actor.name.toLowerCase() === configuredShip.toLowerCase())) {
    return true;
  }
  const partyFolder = String(game.settings.get(MODULE_ID, "partyActorFolder") ?? "PCs").trim().toLowerCase();
  if (partyFolder && actor.folder) {
    const full = getFolderPath(actor.folder).toLowerCase();
    const leaf = (actor.folder.name ?? "").toLowerCase();
    if (full === partyFolder || leaf === partyFolder) return true;
  }
  return false;
}

function readStoredLog() {
  try {
    const raw = game.settings.get(MODULE_ID, SETTING_LOG);
    if (Array.isArray(raw)) return raw;
  } catch {
    // ignore
  }
  return [];
}

async function flushQueue() {
  if (flushPromise) return flushPromise;
  if (pendingEvents.length === 0) return;
  if (!isPrimaryGM()) {
    pendingEvents = [];
    return;
  }
  const batch = pendingEvents.splice(0, pendingEvents.length);
  flushPromise = (async () => {
    try {
      const existing = readStoredLog();
      const max = getMaxEntries();
      const merged = existing.concat(batch);
      const trimmed = merged.length > max ? merged.slice(merged.length - max) : merged;
      await game.settings.set(MODULE_ID, SETTING_LOG, trimmed);
    } catch (err) {
      console.warn(`[${MODULE_ID}] Failed to flush session activity log:`, err);
    } finally {
      flushPromise = null;
      if (pendingEvents.length > 0) {
        scheduleFlush();
      }
    }
  })();
  return flushPromise;
}

function scheduleFlush() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushQueue();
  }, FLUSH_DEBOUNCE_MS);
}

/**
 * Append a compact timestamped event to the world session activity log.
 * Only executes on the primary active GM client to prevent duplicate entries.
 */
export function recordSessionEvent(type, data = {}) {
  if (!isPrimaryGM() || !isLoggingEnabled()) return null;
  const now = Date.now();
  const activeScene = game.scenes?.active ?? canvas?.scene ?? null;
  const entry = {
    id: foundry.utils?.randomID?.(8) ?? `${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    ts: now,
    iso: new Date(now).toISOString(),
    type: String(type),
    sceneId: data.sceneId ?? activeScene?.id ?? null,
    sceneName: data.sceneName ?? activeScene?.name ?? null,
    ...data
  };
  pendingEvents.push(entry);
  scheduleFlush();
  return entry;
}

export async function flushSessionLogNow() {
  while (flushPromise || pendingEvents.length > 0) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (flushPromise) {
      await flushPromise;
    } else if (pendingEvents.length > 0) {
      await flushQueue();
    }
  }
}

export async function getSessionLogEntries({
  since,
  until,
  types,
  limit = 200,
  includeSummary = true,
  view = "both"
} = {}) {
  await flushSessionLogNow();
  const all = readStoredLog();
  let filtered = all;

  if (since !== undefined && since !== null && String(since).trim() !== "") {
    const sinceMs = parseSinceMs(since);
    if (Number.isFinite(sinceMs)) {
      filtered = filtered.filter((e) => Number(e.ts) >= sinceMs);
    }
  }

  if (until !== undefined && until !== null && String(until).trim() !== "") {
    const untilMs = parseSinceMs(until);
    if (Number.isFinite(untilMs)) {
      filtered = filtered.filter((e) => Number(e.ts) <= untilMs);
    }
  }

  if (Array.isArray(types) && types.length > 0) {
    const prefixes = types.map((t) => String(t).toLowerCase());
    filtered = filtered.filter((e) => {
      const et = String(e.type ?? "").toLowerCase();
      return prefixes.some((p) => et === p || et.startsWith(`${p}.`) || et.includes(p));
    });
  }

  const maxLimit = Math.min(Math.max(Number(limit) || 200, 1), 2000);
  const events = filtered.slice(-maxLimit);
  const effView = view === "summary" || view === "events" ? view : "both";
  const wantEvents = effView !== "summary";
  const wantSummary = effView === "summary" || (effView === "both" && includeSummary);

  const result = {
    enabled: isLoggingEnabled(),
    maxCapacity: getMaxEntries(),
    totalStored: all.length,
    matchedCount: filtered.length,
    returnedCount: events.length,
    oldestStoredIso: all.length > 0 ? all[0].iso : null,
    newestStoredIso: all.length > 0 ? all[all.length - 1].iso : null,
    ...(wantEvents ? { events } : {})
  };

  if (wantSummary) {
    const scenesVisited = [];
    const transits = [];
    const combats = [];
    const itemChanges = [];
    const currencyChanges = [];
    const rollTableDraws = [];
    const markers = [];
    const otherEventCounts = {};
    const otherEvents = [];

    for (const e of events) {
      if (e.type === "scene.activate") {
        const last = scenesVisited[scenesVisited.length - 1];
        if (!last || last.sceneId !== e.sceneId) {
          scenesVisited.push({
            iso: e.iso,
            sceneId: e.sceneId,
            sceneName: e.sceneName,
            folder: e.folderPath ?? null
          });
        }
      } else if (e.type === "transit.execute") {
        transits.push({
          iso: e.iso,
          mode: e.transitMode,
          from: e.fromSceneName,
          to: e.toSceneName
        });
      } else if (e.type.startsWith("combat.")) {
        combats.push({ iso: e.iso, type: e.type, scene: e.sceneName, summary: e.summary });
      } else if (e.type.startsWith("actor.item_")) {
        itemChanges.push({
          iso: e.iso,
          action: e.type === "actor.item_added" ? "added" : "removed",
          actor: e.actorName,
          item: e.itemName,
          itemType: e.itemType
        });
      } else if (e.type === "actor.currency_changed") {
        currencyChanges.push({
          iso: e.iso,
          actor: e.actorName,
          changes: e.currencyDelta
        });
      } else if (e.type === "rolltable.draw") {
        rollTableDraws.push({
          iso: e.iso,
          table: e.tableName,
          result: e.resultText
        });
      } else if (e.type === "session.marker") {
        markers.push({ iso: e.iso, label: e.label, notes: e.notes ?? "" });
      } else {
        const et = String(e.type ?? "unknown");
        otherEventCounts[et] = (otherEventCounts[et] ?? 0) + 1;
        if (otherEvents.length < 50) {
          otherEvents.push({ iso: e.iso, type: et, summary: e.summary ?? null });
        }
      }
    }

    result.summary = {
      scenesVisited,
      transits,
      combats,
      itemChanges,
      currencyChanges,
      rollTableDraws,
      markers,
      ...(Object.keys(otherEventCounts).length > 0 ? { otherEventCounts, otherEvents } : {})
    };
  }

  return result;
}

export async function clearSessionLog({ beforeIso, confirm } = {}) {
  await flushSessionLogNow();
  const existing = readStoredLog();

  if (beforeIso) {
    const cutoffMs = Date.parse(String(beforeIso));
    if (!Number.isFinite(cutoffMs)) {
      throw new Error(`Invalid beforeIso timestamp: "${beforeIso}"`);
    }
    const kept = existing.filter((e) => Number(e.ts) >= cutoffMs);
    const removedCount = existing.length - kept.length;
    await game.settings.set(MODULE_ID, SETTING_LOG, kept);
    return { cleared: true, mode: "prune", beforeIso, removedCount, remainingCount: kept.length };
  }

  if (confirm !== "CLEAR_LOG") {
    throw new Error("Safety interlock: pass confirm: 'CLEAR_LOG' (or provide beforeIso to prune old archived entries).");
  }

  await game.settings.set(MODULE_ID, SETTING_LOG, []);
  return { cleared: true, mode: "full", removedCount: existing.length, remainingCount: 0 };
}

export function registerSessionLogSettings() {
  game.settings.register(MODULE_ID, SETTING_ENABLED, {
    name: "FOUNDRY_MAYO_MCP.Settings.SessionLogEnabledName",
    hint: "FOUNDRY_MAYO_MCP.Settings.SessionLogEnabledHint",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, SETTING_MAX, {
    name: "FOUNDRY_MAYO_MCP.Settings.SessionLogMaxName",
    hint: "FOUNDRY_MAYO_MCP.Settings.SessionLogMaxHint",
    scope: "world",
    config: true,
    type: Number,
    default: DEFAULT_MAX_ENTRIES,
    range: { min: 200, max: 10000, step: 200 }
  });

  game.settings.register(MODULE_ID, SETTING_LOG, {
    scope: "world",
    config: false,
    type: Array,
    default: []
  });
}

export function registerSessionLogHooks() {
  const initialActive = game.scenes?.active;
  if (initialActive) {
    lastActiveScene = { id: initialActive.id, name: initialActive.name };
  }
  for (const a of game.actors?.contents ?? []) {
    snapshotActor(a);
  }
  Hooks.on("createActor", (actor) => snapshotActor(actor));
  Hooks.on("deleteActor", (actor) => {
    if (actor?.id) actorSnapshots.delete(actor.id);
  });

  // 1. Scene activation tracking (scene-to-scene traversal timeline)
  Hooks.on("updateScene", (scene, changes) => {
    if (!changes || changes.active !== true) return;
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const prev = lastActiveScene;
    lastActiveScene = { id: scene.id, name: scene.name };
    recordSessionEvent("scene.activate", {
      sceneId: scene.id,
      sceneName: scene.name,
      folderPath: scene.folder ? getFolderPath(scene.folder) : null,
      prevSceneId: prev?.id ?? null,
      prevSceneName: prev?.name ?? null,
      summary: prev?.name ? `Scene activated: ${prev.name} -> ${scene.name}` : `Scene activated: ${scene.name}`
    });
  });

  // 2. Combat lifecycle & defeated combatants
  Hooks.on("combatStart", (combat) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const scene = combat.scene ?? game.scenes.active;
    const combatants = combat.combatants.map((c) => c.name);
    recordSessionEvent("combat.start", {
      combatId: combat.id,
      sceneId: scene?.id ?? null,
      sceneName: scene?.name ?? null,
      combatants,
      summary: `Combat started on ${scene?.name ?? "Unknown"} (${combatants.length} combatants)`
    });
  });

  Hooks.on("updateCombatant", (combatant, changes) => {
    if (!changes || changes.defeated !== true) return;
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const scene = combatant.combat?.scene ?? game.scenes.active;
    recordSessionEvent("combat.defeated", {
      combatId: combatant.combat?.id ?? null,
      sceneId: scene?.id ?? null,
      sceneName: scene?.name ?? null,
      actorId: combatant.actorId ?? null,
      tokenId: combatant.tokenId ?? null,
      actorName: combatant.name,
      summary: `Combatant defeated: ${combatant.name}`
    });
  });

  Hooks.on("deleteCombat", (combat) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const scene = combat.scene ?? game.scenes.active;
    const defeated = combat.combatants.filter((c) => c.isDefeated).map((c) => c.name);
    recordSessionEvent("combat.end", {
      combatId: combat.id,
      sceneId: scene?.id ?? null,
      sceneName: scene?.name ?? null,
      rounds: combat.round ?? 0,
      defeated,
      summary: `Combat ended on ${scene?.name ?? "Unknown"} after ${combat.round ?? 0} round(s)`
    });
  });

  // 3. PC / Party Ship inventory additions & removals (loot, shop buys, expended items)
  Hooks.on("createItem", (item) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const parent = item.parent;
    if (!parent || parent.documentName !== "Actor" || !isTrackedPartyActor(parent)) return;
    recordSessionEvent("actor.item_added", {
      actorId: parent.id,
      actorName: parent.name,
      itemId: item.id,
      itemName: item.name,
      itemType: item.type,
      quantity: item.system?.quantity ?? 1,
      summary: `${parent.name} gained ${item.name} (${item.type})`
    });
  });

  Hooks.on("deleteItem", (item) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const parent = item.parent;
    if (!parent || parent.documentName !== "Actor" || !isTrackedPartyActor(parent)) return;
    recordSessionEvent("actor.item_removed", {
      actorId: parent.id,
      actorName: parent.name,
      itemId: item.id,
      itemName: item.name,
      itemType: item.type,
      summary: `${parent.name} lost/used ${item.name} (${item.type})`
    });
  });

  // 4. PC / Party Ship currency changes + NPC/PC 0-HP defeat tracking
  Hooks.on("preUpdateActor", (actor, changes, options) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    if (changes?.system?.currency && isTrackedPartyActor(actor)) {
      const prevCurr = foundry.utils.deepClone(actor.system?.currency ?? {});
      options.__mayoPrevCurrency = prevCurr;
    }
    const newHp = changes?.system?.attributes?.hp?.value;
    if (typeof newHp === "number") {
      options.__mayoPrevHp = Number(actor.system?.attributes?.hp?.value ?? 0);
    }
  });

  Hooks.on("updateActor", (actor, changes, options) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) {
      snapshotActor(actor);
      return;
    }

    const snap = actorSnapshots.get(actor.id);

    if (changes?.system?.currency && isTrackedPartyActor(actor)) {
      const prev = options?.__mayoPrevCurrency ?? snap?.currency ?? {};
      const curr = actor.system?.currency ?? {};
      const delta = {};
      for (const key of Object.keys(changes.system.currency)) {
        const before = Number(prev[key] ?? 0);
        const after = Number(curr[key] ?? 0);
        if (before !== after) {
          delta[key] = { before, after, diff: after - before };
        }
      }
      if (Object.keys(delta).length > 0) {
        const parts = Object.entries(delta).map(([k, v]) => `${k}: ${v.before}->${v.after} (${v.diff >= 0 ? "+" : ""}${v.diff})`);
        recordSessionEvent("actor.currency_changed", {
          actorId: actor.id,
          actorName: actor.name,
          currencyDelta: delta,
          summary: `${actor.name} currency changed (${parts.join(", ")})`
        });
      }
    }

    const newHp = changes?.system?.attributes?.hp?.value;
    const prevHp = options?.__mayoPrevHp ?? snap?.hp;
    if (typeof newHp === "number" && newHp <= 0 && typeof prevHp === "number" && prevHp > 0) {
      recordSessionEvent("combat.zero_hp", {
        actorId: actor.id,
        actorName: actor.name,
        actorType: actor.type,
        summary: `${actor.name} dropped to 0 HP`
      });
    }

    snapshotActor(actor);
  });

  // 5. RollTable draws (captures Void-Jump encounter & rumor rolls automatically)
  Hooks.on("createChatMessage", (msg) => {
    if (!isPrimaryGM() || !isLoggingEnabled()) return;
    const tableId = msg.flags?.core?.RollTable;
    if (!tableId) return;
    const table = game.tables?.get(tableId);
    const plainText = (msg.content ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 280);
    recordSessionEvent("rolltable.draw", {
      tableId,
      tableName: table?.name ?? msg.flavor ?? "RollTable",
      resultText: plainText,
      summary: `Rolled on ${table?.name ?? "RollTable"}: ${plainText.slice(0, 120)}`
    });
  });
}
