import { MODULE_ID } from "./utils.mjs";
import { recordSessionEvent } from "./session-logger.mjs";
import { broadcastApi } from "./broadcast-engine.mjs";

const SOCKET_CHANNEL = `module.${MODULE_ID}`;
const HAZARD_DEBOUNCE = new Map();
const CONSOLE_PROMPTS = new Set();
const HAZARD_DEBOUNCE_MS = 2500;

export const REGION_PRESETS = Object.freeze([
  "story-trigger",
  "hazard-zone",
  "indoor-shelter",
  "console-switch",
  "level-link"
]);

export const REGION_PRESET_COLORS = Object.freeze({
  "story-trigger": "#a855f7",
  "hazard-zone": "#ef4444",
  "indoor-shelter": "#22c55e",
  "console-switch": "#06b6d4",
  "level-link": "#f59e0b"
});

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isPrimaryGM() {
  if (!globalThis.game?.user?.isGM) return false;
  const activeGM = globalThis.game.users?.activeGM;
  return !activeGM || activeGM.id === globalThis.game.user.id;
}

function isPartyToken(tokenDoc) {
  if (!tokenDoc) return false;
  if (tokenDoc.disposition === 1) return true;
  const actor = tokenDoc.actor ?? globalThis.game?.actors?.get?.(tokenDoc.actorId);
  if (!actor) return false;
  return Boolean(actor.hasPlayerOwner);
}

function getGmUserIds() {
  return (globalThis.game?.users?.contents ?? []).filter((u) => u?.isGM).map((u) => u.id);
}

function showLocalScrollingText({ x, y, text, color = "#f8fafc" } = {}) {
  if (!text) return;
  const iface = globalThis.canvas?.interface;
  if (typeof iface?.createScrollingText !== "function") return;
  try {
    iface.createScrollingText(
      { x: Number(x ?? 0), y: Number(y ?? 0) },
      String(text),
      {
        anchor: globalThis.CONST?.TEXT_ANCHOR_POINTS?.CENTER ?? 0,
        direction: globalThis.CONST?.TEXT_ANCHOR_POINTS?.TOP ?? 1,
        fill: String(color || "#f8fafc"),
        stroke: "#000000",
        strokeThickness: 4,
        fontSize: 24,
        duration: 2800
      }
    );
  } catch (err) {
    console.warn(`[${MODULE_ID}] Scrolling text failed:`, err);
  }
}

function getTokenCenter(tokenDoc, scene) {
  if (tokenDoc?.center && Number.isFinite(tokenDoc.center.x) && Number.isFinite(tokenDoc.center.y)) {
    return { x: Number(tokenDoc.center.x), y: Number(tokenDoc.center.y) };
  }
  const gs = Number(scene?.grid?.size ?? 100);
  return {
    x: Number(tokenDoc?.x ?? 0) + (Number(tokenDoc?.width ?? 1) * gs) / 2,
    y: Number(tokenDoc?.y ?? 0) + (Number(tokenDoc?.height ?? 1) * gs) / 2
  };
}

/**
 * Pure builder translating a declarative Wave 2 Region preset into Foundry v14
 * RegionBehavior payloads + module flags.
 */
export function buildRegionPresetPayload(presetSpec, { scene, name } = {}) {
  if (!presetSpec || typeof presetSpec !== "object") {
    return { behaviors: [], flags: {}, color: null };
  }
  const kind = String(presetSpec.type ?? presetSpec.preset ?? "").trim();
  if (!REGION_PRESETS.includes(kind)) {
    throw new Error(`Unknown region preset "${kind}". Valid: ${REGION_PRESETS.join(", ")}`);
  }

  const color = REGION_PRESET_COLORS[kind] ?? "#38bdf8";
  const behaviors = [];
  const flags = {
    regionRole: kind
  };

  if (kind === "story-trigger") {
    flags.storyTrigger = {
      once: presetSpec.once !== false,
      onlyParty: presetSpec.onlyParty !== false,
      pause: Boolean(presetSpec.pause ?? false),
      scrollingText: presetSpec.scrollingText ? String(presetSpec.scrollingText) : "",
      textColor: presetSpec.textColor ? String(presetSpec.textColor) : "#f8fafc",
      gmWhisper: presetSpec.gmWhisper ? String(presetSpec.gmWhisper) : "",
      playerText: presetSpec.playerText ? String(presetSpec.playerText) : "",
      cueKey: presetSpec.cueKey ? String(presetSpec.cueKey) : "",
      revealTokenTags: Array.isArray(presetSpec.revealTokenTags)
        ? presetSpec.revealTokenTags.map(String).filter(Boolean)
        : [],
      sfx: presetSpec.sfx ? String(presetSpec.sfx) : "",
      sfxVolume: Number.isFinite(Number(presetSpec.sfxVolume)) ? Number(presetSpec.sfxVolume) : 0.45
    };
    flags.triggered = false;
    behaviors.push({
      type: "executeScript",
      name: presetSpec.behaviorName || `Story Trigger: ${name || "Zone"}`,
      disabled: Boolean(presetSpec.disabled ?? false),
      system: {
        events: Array.isArray(presetSpec.events) && presetSpec.events.length > 0 ? presetSpec.events : ["tokenMoveIn"],
        source: `await game.modules.get("${MODULE_ID}")?.api?.regions?.handleStoryTrigger({ scene, region, behavior, event });`
      }
    });
    return { behaviors, flags, color };
  }

  if (kind === "hazard-zone") {
    const mult = Number(presetSpec.movementMultiplier ?? (presetSpec.difficultTerrain ? 2 : 0));
    if (Number.isFinite(mult) && mult > 0 && mult !== 1) {
      behaviors.push({
        type: "modifyMovementCost",
        name: presetSpec.movementName || "Hazard Movement Cost",
        disabled: Boolean(presetSpec.disabled ?? false),
        system: {
          difficulties: {
            walk: mult,
            climb: mult,
            swim: mult,
            crawl: mult
          }
        }
      });
    }

    const hasScript = Boolean(
      presetSpec.gmWhisper ||
        presetSpec.hazardPrompt ||
        presetSpec.saveCheck ||
        presetSpec.scrollingText ||
        presetSpec.sfx
    );
    flags.hazardZone = {
      onlyParty: presetSpec.onlyParty !== false,
      hazardPrompt: presetSpec.hazardPrompt ? String(presetSpec.hazardPrompt) : "",
      saveCheck: presetSpec.saveCheck ? String(presetSpec.saveCheck) : "",
      gmWhisper: presetSpec.gmWhisper ? String(presetSpec.gmWhisper) : "",
      scrollingText: presetSpec.scrollingText ? String(presetSpec.scrollingText) : "",
      textColor: presetSpec.textColor ? String(presetSpec.textColor) : "#fca5a5",
      sfx: presetSpec.sfx ? String(presetSpec.sfx) : "",
      sfxVolume: Number.isFinite(Number(presetSpec.sfxVolume)) ? Number(presetSpec.sfxVolume) : 0.45
    };
    if (hasScript) {
      behaviors.push({
        type: "executeScript",
        name: presetSpec.behaviorName || `Hazard Zone: ${name || "Hazard"}`,
        disabled: Boolean(presetSpec.disabled ?? false),
        system: {
          events:
            Array.isArray(presetSpec.events) && presetSpec.events.length > 0
              ? presetSpec.events
              : ["tokenMoveIn"],
          source: `await game.modules.get("${MODULE_ID}")?.api?.regions?.handleHazardZone({ scene, region, behavior, event });`
        }
      });
    }
    return { behaviors, flags, color };
  }

  if (kind === "indoor-shelter") {
    behaviors.push({
      type: "suppressWeather",
      name: "Suppress Weather (Indoors)",
      disabled: Boolean(presetSpec.disabled ?? false),
      system: {}
    });
    if (presetSpec.darknessModifier !== undefined && Number.isFinite(Number(presetSpec.darknessModifier))) {
      behaviors.push({
        type: "adjustDarknessLevel",
        name: "Interior Darkness Adjustment",
        disabled: Boolean(presetSpec.disabled ?? false),
        system: {
          mode: Number(presetSpec.darknessMode ?? 0),
          modifier: Number(presetSpec.darknessModifier)
        }
      });
    }
    return { behaviors, flags, color };
  }

  if (kind === "console-switch") {
    flags.consoleSwitch = {
      targetRegionTag: presetSpec.targetRegionTag ? String(presetSpec.targetRegionTag) : "",
      targetRegionId: presetSpec.targetRegionId ? String(presetSpec.targetRegionId) : "",
      action: ["disable", "enable", "toggle"].includes(presetSpec.action) ? presetSpec.action : "toggle",
      cueKey: presetSpec.cueKey ? String(presetSpec.cueKey) : "",
      once: Boolean(presetSpec.once ?? false),
      choice: presetSpec.choice !== false,
      prompt: presetSpec.prompt ? String(presetSpec.prompt) : "",
      label: presetSpec.label ? String(presetSpec.label) : name || "Security Console",
      gmWhisper: presetSpec.gmWhisper ? String(presetSpec.gmWhisper) : "",
      sfx: presetSpec.sfx ? String(presetSpec.sfx) : "",
      sfxVolume: Number.isFinite(Number(presetSpec.sfxVolume)) ? Number(presetSpec.sfxVolume) : 0.45
    };
    flags.triggered = false;
    behaviors.push({
      type: "executeScript",
      name: presetSpec.behaviorName || `Console Switch: ${name || "Console"}`,
      disabled: Boolean(presetSpec.disabled ?? false),
      system: {
        events: ["tokenMoveIn"],
        source: `await game.modules.get("${MODULE_ID}")?.api?.regions?.handleConsoleSwitch({ scene, region, behavior, event });`
      }
    });
    return { behaviors, flags, color };
  }

  if (kind === "level-link") {
    let destLevelId = presetSpec.destinationLevelId ? String(presetSpec.destinationLevelId) : "";
    if (!destLevelId && presetSpec.destinationLevelName && scene?.levels?.contents) {
      const q = String(presetSpec.destinationLevelName).toLowerCase();
      const found = scene.levels.contents.find((l) => String(l.name ?? "").toLowerCase() === q);
      if (found) destLevelId = found.id;
    }
    if (!destLevelId) {
      throw new Error("level-link preset requires destinationLevelId or matching destinationLevelName.");
    }
    behaviors.push({
      type: "changeLevel",
      name: presetSpec.behaviorName || `Change Level -> ${presetSpec.destinationLevelName || destLevelId}`,
      disabled: Boolean(presetSpec.disabled ?? false),
      system: {
        destination: destLevelId,
        ...(presetSpec.choice !== undefined ? { choice: Boolean(presetSpec.choice) } : {})
      }
    });
    return { behaviors, flags, color };
  }

  return { behaviors, flags, color };
}

async function executeStoryTriggerAsGM({ sceneId, regionId, tokenId }) {
  const scene = globalThis.game?.scenes?.get?.(sceneId);
  const region = scene?.regions?.get?.(regionId);
  if (!scene || !region) return { skipped: true };

  const cfg = region.flags?.[MODULE_ID]?.storyTrigger;
  if (!cfg) return { skipped: true };
  if (cfg.once && region.flags?.[MODULE_ID]?.triggered === true) {
    return { skipped: true, reason: "already-triggered" };
  }

  const tokenDoc = tokenId ? scene.tokens?.get?.(tokenId) : null;
  if (cfg.once) {
    await region.update({ [`flags.${MODULE_ID}.triggered`]: true });
  }

  if (cfg.pause && typeof globalThis.game?.togglePause === "function") {
    globalThis.game.togglePause(true, { broadcast: true });
  }

  if (cfg.scrollingText) {
    const pos = tokenDoc ? getTokenCenter(tokenDoc, scene) : { x: (scene.width ?? 2000) / 2, y: (scene.height ?? 2000) / 2 };
    globalThis.game?.socket?.emit?.(SOCKET_CHANNEL, {
      type: "region.scroll_text",
      payload: { sceneId: scene.id, x: pos.x, y: pos.y, text: cfg.scrollingText, color: cfg.textColor }
    });
    showLocalScrollingText({ x: pos.x, y: pos.y, text: cfg.scrollingText, color: cfg.textColor });
  }

  let revealedTokens = 0;
  if (Array.isArray(cfg.revealTokenTags) && cfg.revealTokenTags.length > 0) {
    const tagSet = new Set(cfg.revealTokenTags.map((t) => String(t).toLowerCase()));
    const toUnhide = (scene.tokens?.contents ?? [])
      .filter((t) => {
        const tag = String(t.flags?.[MODULE_ID]?.cueTag ?? "").toLowerCase();
        return tag && tagSet.has(tag) && t.hidden;
      })
      .map((t) => ({ _id: t.id, hidden: false }));
    if (toUnhide.length > 0) {
      await scene.updateEmbeddedDocuments("Token", toUnhide);
      revealedTokens = toUnhide.length;
    }
  }

  if (cfg.cueKey) {
    const cueApi = globalThis.game?.modules?.get?.(MODULE_ID)?.api?.cues;
    if (cueApi?.triggerCue) {
      await cueApi.triggerCue(scene, cfg.cueKey);
    }
  }

  if (cfg.sfx) {
    await broadcastApi.playSfx({ path: cfg.sfx, volume: cfg.sfxVolume ?? 0.45 });
  }

  if (cfg.playerText && typeof ChatMessage !== "undefined") {
    await ChatMessage.create({
      content: `<div class="mayo-callout mayo-callout-readaloud" style="border-left:3px solid #38bdf8;background:rgba(56,189,248,0.08);padding:8px 12px;border-radius:4px;">${cfg.playerText}</div>`,
      speaker: { alias: region.name || scene.name }
    });
  }

  if (cfg.gmWhisper && typeof ChatMessage !== "undefined") {
    const gmIds = getGmUserIds();
    await ChatMessage.create({
      whisper: gmIds,
      speaker: { alias: `Story Trigger — ${region.name}` },
      content: `<div class="mayo-callout mayo-callout-save" style="border-left:3px solid #a855f7;background:rgba(88,28,135,0.2);padding:8px 12px;border-radius:4px;"><div style="font-weight:700;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#d8b4fe;margin-bottom:4px;">GM STORY TRIGGER (${escapeHtml(tokenDoc?.name || "Party")})</div>${cfg.gmWhisper}</div>`
    });
  }

  recordSessionEvent("region.story_trigger", {
    sceneId: scene.id,
    sceneName: scene.name,
    regionId: region.id,
    regionName: region.name,
    tokenName: tokenDoc?.name ?? null,
    revealedTokens,
    cueKey: cfg.cueKey || null,
    summary: `Triggered "${region.name}" on ${scene.name}`
  });

  return { ok: true, triggered: true, revealedTokens, cueKey: cfg.cueKey || null };
}

async function executeConsoleSwitchAsGM({ sceneId, regionId, tokenId }) {
  const scene = globalThis.game?.scenes?.get?.(sceneId);
  const region = scene?.regions?.get?.(regionId);
  if (!scene || !region) return { skipped: true };

  const cfg = region.flags?.[MODULE_ID]?.consoleSwitch;
  if (!cfg) return { skipped: true };
  if (cfg.once && region.flags?.[MODULE_ID]?.triggered === true) {
    return { skipped: true, reason: "already-triggered" };
  }
  if (cfg.once) {
    await region.update({ [`flags.${MODULE_ID}.triggered`]: true });
  }

  const targetRegions = [];
  if (cfg.targetRegionId) {
    const byId = scene.regions?.get?.(cfg.targetRegionId);
    if (byId) targetRegions.push(byId);
  }
  if (cfg.targetRegionTag) {
    const tagQ = cfg.targetRegionTag.toLowerCase();
    for (const r of scene.regions?.contents ?? []) {
      const rTag = String(r.flags?.[MODULE_ID]?.regionTag ?? r.flags?.[MODULE_ID]?.cueTag ?? "").toLowerCase();
      if (rTag === tagQ && !targetRegions.includes(r)) {
        targetRegions.push(r);
      }
    }
  }

  let toggledBehaviors = 0;
  for (const tr of targetRegions) {
    const bUpdates = (tr.behaviors?.contents ?? []).map((b) => ({
      _id: b.id,
      disabled: cfg.action === "disable" ? true : cfg.action === "enable" ? false : !b.disabled
    }));
    if (bUpdates.length > 0) {
      await tr.updateEmbeddedDocuments("RegionBehavior", bUpdates);
      toggledBehaviors += bUpdates.length;
    }
  }

  if (cfg.cueKey) {
    const cueApi = globalThis.game?.modules?.get?.(MODULE_ID)?.api?.cues;
    if (cueApi?.triggerCue) {
      await cueApi.triggerCue(scene, cfg.cueKey);
    }
  }

  if (cfg.sfx) {
    await broadcastApi.playSfx({ path: cfg.sfx, volume: cfg.sfxVolume ?? 0.45 });
  }

  if (typeof ChatMessage !== "undefined") {
    const tokenDoc = tokenId ? scene.tokens?.get?.(tokenId) : null;
    const gmIds = getGmUserIds();
    const detail = cfg.gmWhisper || `Toggled ${toggledBehaviors} behavior(s) across ${targetRegions.length} linked region(s).`;
    await ChatMessage.create({
      whisper: gmIds,
      speaker: { alias: cfg.label || region.name },
      content: `<div class="mayo-callout mayo-callout-datapad" style="border-left:3px solid #06b6d4;background:rgba(8,47,73,0.35);padding:8px 12px;border-radius:4px;"><strong>${escapeHtml(cfg.label || region.name)}</strong> activated by ${escapeHtml(tokenDoc?.name || "Crew")}: ${detail}</div>`
    });
  }

  recordSessionEvent("region.console_switch", {
    sceneId: scene.id,
    regionId: region.id,
    regionName: region.name,
    toggledBehaviors,
    cueKey: cfg.cueKey || null,
    summary: `Console switch "${region.name}" activated on ${scene.name}`
  });

  return { ok: true, toggledBehaviors, targetRegionCount: targetRegions.length, cueKey: cfg.cueKey || null };
}

export const regionApi = {
  REGION_PRESETS,
  REGION_PRESET_COLORS,
  buildRegionPresetPayload,
  executeStoryTriggerAsGM,
  executeConsoleSwitchAsGM,

  async handleStoryTrigger({ scene, region, event } = {}) {
    if (!event?.user?.isSelf) return;
    const tokenDoc = event?.data?.token;
    const cfg = region?.flags?.[MODULE_ID]?.storyTrigger;
    if (!cfg || !tokenDoc) return;
    if (cfg.onlyParty && !isPartyToken(tokenDoc)) return;
    if (cfg.once && region.flags?.[MODULE_ID]?.triggered === true) return;

    const payload = { sceneId: scene.id, regionId: region.id, tokenId: tokenDoc.id };
    if (globalThis.game?.user?.isGM) {
      await executeStoryTriggerAsGM(payload);
    } else {
      globalThis.game?.socket?.emit?.(SOCKET_CHANNEL, { type: "region.story_trigger", payload });
    }
  },

  async handleHazardZone({ scene, region, event } = {}) {
    if (!event?.user?.isSelf) return;
    const tokenDoc = event?.data?.token;
    const cfg = region?.flags?.[MODULE_ID]?.hazardZone;
    if (!cfg || !tokenDoc) return;
    if (cfg.onlyParty && !isPartyToken(tokenDoc)) return;

    const key = `${scene.id}:${region.id}:${tokenDoc.id}`;
    const now = Date.now();
    if (now < (HAZARD_DEBOUNCE.get(key) ?? 0)) return;
    HAZARD_DEBOUNCE.set(key, now + HAZARD_DEBOUNCE_MS);

    if (cfg.scrollingText) {
      const pos = getTokenCenter(tokenDoc, scene);
      showLocalScrollingText({ x: pos.x, y: pos.y, text: cfg.scrollingText, color: cfg.textColor });
    }
    if (cfg.sfx && globalThis.game?.user?.isGM) {
      await broadcastApi.playSfx({ path: cfg.sfx, volume: cfg.sfxVolume ?? 0.45 });
    }

    const bodyParts = [];
    if (cfg.hazardPrompt) bodyParts.push(`<p>${cfg.hazardPrompt}</p>`);
    if (cfg.saveCheck) bodyParts.push(`<p><strong>Check / Save:</strong> ${cfg.saveCheck}</p>`);
    if (cfg.gmWhisper) bodyParts.push(cfg.gmWhisper);
    if (bodyParts.length > 0 && typeof ChatMessage !== "undefined") {
      await ChatMessage.create({
        whisper: getGmUserIds(),
        speaker: { alias: `Hazard — ${region.name}` },
        content: `<div class="mayo-callout" style="border-left:3px solid #ef4444;background:rgba(127,29,29,0.28);padding:8px 12px;border-radius:4px;"><div style="font-weight:700;font-size:11px;text-transform:uppercase;color:#fca5a5;margin-bottom:4px;">HAZARD ZONE (${escapeHtml(tokenDoc.name)})</div>${bodyParts.join("")}</div>`
      });
    }
  },

  async handleConsoleSwitch({ scene, region, event } = {}) {
    if (!event?.user?.isSelf) return;
    const tokenDoc = event?.data?.token;
    const cfg = region?.flags?.[MODULE_ID]?.consoleSwitch;
    if (!cfg || !tokenDoc || !isPartyToken(tokenDoc)) return;
    if (cfg.once && region.flags?.[MODULE_ID]?.triggered === true) return;

    const pKey = `${scene.id}:${region.id}`;
    if (CONSOLE_PROMPTS.has(pKey)) return;
    CONSOLE_PROMPTS.add(pKey);
    try {
      if (cfg.choice) {
        const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
        const promptText = cfg.prompt || `Interact with <strong>${escapeHtml(cfg.label || region.name)}</strong>?`;
        const ok = DialogV2?.confirm
          ? await DialogV2.confirm({
              window: { title: cfg.label || region.name },
              content: `<p>${promptText}</p>`,
              yes: { label: "Activate", icon: "fa-solid fa-terminal" },
              no: { label: "Cancel", icon: "fa-solid fa-xmark" },
              rejectClose: false,
              modal: false
            })
          : true;
        if (!ok) return;
      }

      const payload = { sceneId: scene.id, regionId: region.id, tokenId: tokenDoc.id };
      if (globalThis.game?.user?.isGM) {
        await executeConsoleSwitchAsGM(payload);
      } else {
        globalThis.game?.socket?.emit?.(SOCKET_CHANNEL, { type: "region.console_switch", payload });
      }
    } finally {
      CONSOLE_PROMPTS.delete(pKey);
    }
  },

  async resetStoryTriggers(scene) {
    if (!scene) return 0;
    const toReset = (scene.regions?.contents ?? []).filter(
      (r) => r.flags?.[MODULE_ID]?.triggered === true
    );
    for (const r of toReset) {
      await r.update({ [`flags.${MODULE_ID}.triggered`]: false });
    }
    return toReset.length;
  },

  registerSocketListener() {
    if (!globalThis.game?.socket?.on) return;
    globalThis.game.socket.on(SOCKET_CHANNEL, async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "region.scroll_text") {
        if (globalThis.canvas?.scene?.id && msg.payload?.sceneId && globalThis.canvas.scene.id !== msg.payload.sceneId) {
          return;
        }
        showLocalScrollingText(msg.payload);
        return;
      }
      if (!isPrimaryGM()) return;
      if (msg.type === "region.story_trigger") {
        await executeStoryTriggerAsGM(msg.payload);
      } else if (msg.type === "region.console_switch") {
        await executeConsoleSwitchAsGM(msg.payload);
      }
    });
  }
};
