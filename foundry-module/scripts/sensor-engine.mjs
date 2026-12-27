import { MODULE_ID } from "./utils.mjs";
import { recordSessionEvent } from "./session-logger.mjs";

const SOCKET_CHANNEL = `module.${MODULE_ID}`;
const SWEEP_RESTORE_MS = 3500;
const ACTIVE_SWEEP_TIMERS = new Map();
let lastSectorMoveToastAt = 0;

export const SENSOR_TIER_PRESETS = Object.freeze({
  basic: Object.freeze({ multiplier: 0.75, scanBonus: 0, label: "Basic" }),
  standard: Object.freeze({ multiplier: 1.0, scanBonus: 0, label: "Standard" }),
  military: Object.freeze({ multiplier: 1.25, scanBonus: 2, label: "Military" }),
  scout: Object.freeze({ multiplier: 1.5, scanBonus: 4, label: "Scout / Recon" }),
  "deep-space": Object.freeze({ multiplier: 1.75, scanBonus: 5, label: "Deep-Space" })
});

export const DEFAULT_SCALE_RANGES = Object.freeze({
  sector: 40, // LY
  system: 20, // AU
  orbit: 5000 // ft
});

export const FOG_COLORS_LOCKED = Object.freeze({
  unexplored: "#050811",
  explored: "#a8c2dc"
});

export const FOG_COLORS_UNLOCKED = Object.freeze({
  unexplored: "#c8dff2",
  explored: "#e2effa"
});

const UPGRADED_SENSOR_REGEX =
  /advanced sensor|high-grade.*sensor|deep[- ]?space.*sensor|recon.*sensor|scout.*sensor|military.*sensor|long[- ]?range.*sensor/i;

const COMPASS_LABELS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function normalizeDeg(deg) {
  return ((Number(deg) % 360) + 360) % 360;
}

export function _clearSweepTimersForTests() {
  for (const timer of ACTIVE_SWEEP_TIMERS.values()) {
    clearTimeout(timer);
  }
  ACTIVE_SWEEP_TIMERS.clear();
}

/**
 * Converts a Foundry token's rotation into compass bearing (0°=N, 90°=E, 180°=S, 270°=W).
 * Dark Matter 5e ship tokens are nose-down (South) at rotation 0°.
 */
export function getTokenFacingBearing(tokenDoc, actor = tokenDoc?.actor) {
  const facingOffset = Number(actor?.flags?.[MODULE_ID]?.sensors?.facingOffset ?? 0) || 0;
  return normalizeDeg(Number(tokenDoc?.rotation ?? 0) + 180 + facingOffset);
}

/**
 * Deterministic golden-angle rotation stagger (rounded to 5°, avoiding straight-down 350°..10°)
 * so NPC ship tokens don't all point South while keeping their underlying token art nose-down.
 */
export function computeStaggeredShipRotation(index = 0, seed = "") {
  let hash = 0;
  const s = String(seed ?? "");
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  }
  const raw = (hash % 360) + Number(index) * 137.508;
  let deg = Math.round(raw / 5) * 5;
  deg = normalizeDeg(deg);
  if (deg >= 350 || deg <= 10) {
    deg = normalizeDeg(deg + 35);
  }
  return deg;
}

function compassLabel(bearingDeg) {
  const idx = Math.round(normalizeDeg(bearingDeg) / 45) % 8;
  return COMPASS_LABELS[idx];
}

function getSceneBackgroundSrc(scene) {
  if (scene?.levels?.size) {
    const level = scene.levels.get(scene.initialLevel) ?? scene.levels.contents[0];
    if (level?.background?.src) return level.background.src;
  }
  return scene?.background?.src ?? null;
}

function getTokenCenterPx(tokenDoc, gridSize) {
  if (tokenDoc?.center && Number.isFinite(tokenDoc.center.x) && Number.isFinite(tokenDoc.center.y)) {
    return { x: Number(tokenDoc.center.x), y: Number(tokenDoc.center.y) };
  }
  const hasSize = tokenDoc?.width !== undefined && tokenDoc?.height !== undefined;
  if (hasSize) {
    return {
      x: Number(tokenDoc.x ?? 0) + (Number(tokenDoc.width) * gridSize) / 2,
      y: Number(tokenDoc.y ?? 0) + (Number(tokenDoc.height) * gridSize) / 2
    };
  }
  return { x: Number(tokenDoc?.x ?? 0), y: Number(tokenDoc?.y ?? 0) };
}

function resolvePartyShipActorId() {
  try {
    return String(game?.settings?.get(MODULE_ID, "partyShipActorId") ?? "").trim();
  } catch {
    return "";
  }
}

export function isPlayerShipActor(actor) {
  if (!actor) return false;
  if (actor.flags?.[MODULE_ID]?.sensors?.enabled === true) return true;
  const configured = resolvePartyShipActorId();
  if (configured && (actor.id === configured || actor.name?.toLowerCase() === configured.toLowerCase())) {
    return true;
  }
  const isShipType = actor.type === "mage-hand-press-dark-matter.ship" || actor.type === "vehicle";
  return Boolean(isShipType && actor.hasPlayerOwner);
}

export function isPlayerShipToken(tokenDoc) {
  if (!tokenDoc) return false;
  const actor = tokenDoc.actor ?? (typeof game !== "undefined" ? game.actors?.get(tokenDoc.actorId) : null);
  return isPlayerShipActor(actor);
}

/**
 * Detects whether a Foundry Scene is a space map and returns its sensor scale:
 * "sector" (LY), "system" (AU), "orbit" (ft >= 100 or mi), or null for tactical/surface maps.
 */
export function detectSpaceSceneScale(scene) {
  if (!scene) return null;
  const flag = scene.flags?.[MODULE_ID]?.spaceVision;
  if (flag?.enabled === false) return null;
  if (flag?.scale === "sector" || flag?.scale === "system" || flag?.scale === "orbit") {
    return flag.scale;
  }
  const units = String(scene.grid?.units ?? "").trim().toLowerCase();
  const distance = Number(scene.grid?.distance ?? 0);
  if (units === "ly" || units === "lightyear" || units === "lightyears" || units === "light-year") {
    return "sector";
  }
  if (units === "au") {
    return "system";
  }
  if (units === "mi" || units === "mile" || units === "miles") {
    return "orbit";
  }
  if ((units === "ft" || units === "feet" || units === "foot") && distance >= 100) {
    return "orbit";
  }
  return null;
}

/**
 * Resolves a ship Actor's sensor profile from flags + installed Dark Matter equipment.
 */
export function resolveShipSensorProfile(actor) {
  const cfg = actor?.flags?.[MODULE_ID]?.sensors ?? {};
  const tierKey = SENSOR_TIER_PRESETS[cfg.tier] ? cfg.tier : "standard";
  const preset = SENSOR_TIER_PRESETS[tierKey];
  const mode = cfg.mode === "silent" ? "silent" : "passive";

  const items = Array.isArray(actor?.items)
    ? actor.items
    : actor?.items?.contents && Array.isArray(actor.items.contents)
      ? actor.items.contents
      : [];

  let status = cfg.status === "disabled" ? "disabled" : cfg.status === "damaged" ? "damaged" : "online";
  let equipmentMultiplier = 1.0;
  let equipmentBonus = 0;

  for (const item of items) {
    const name = String(item?.name ?? "");
    const identifier = String(item?.system?.identifier ?? "").toLowerCase();
    const isBaseSensors = identifier === "sensors" || /^sensors$/i.test(name.trim());
    if (isBaseSensors) {
      const hpVal = item?.system?.hp?.value;
      const itemDisabled =
        item?.flags?.[MODULE_ID]?.disabled === true ||
        (hpVal !== null && hpVal !== undefined && Number(hpVal) === 0);
      if (itemDisabled) {
        status = "disabled";
      }
    }

    const customBonus = Number(item?.flags?.[MODULE_ID]?.sensorBonus ?? 0);
    const customMult = Number(item?.flags?.[MODULE_ID]?.sensorMultiplier ?? 0);
    if (Number.isFinite(customMult) && customMult > equipmentMultiplier) {
      equipmentMultiplier = customMult;
    }
    if (Number.isFinite(customBonus) && customBonus > equipmentBonus) {
      equipmentBonus = customBonus;
    }

    if (UPGRADED_SENSOR_REGEX.test(name)) {
      if (equipmentMultiplier < 1.5) equipmentMultiplier = 1.5;
      if (equipmentBonus < 2) equipmentBonus = 2;
    }
  }

  const baseRanges = {
    sector: Number.isFinite(Number(cfg.ranges?.sector)) && Number(cfg.ranges.sector) > 0 ? Number(cfg.ranges.sector) : DEFAULT_SCALE_RANGES.sector,
    system: Number.isFinite(Number(cfg.ranges?.system)) && Number(cfg.ranges.system) > 0 ? Number(cfg.ranges.system) : DEFAULT_SCALE_RANGES.system,
    orbit: Number.isFinite(Number(cfg.ranges?.orbit)) && Number(cfg.ranges.orbit) > 0 ? Number(cfg.ranges.orbit) : DEFAULT_SCALE_RANGES.orbit
  };

  const statusMultiplier = status === "disabled" ? 0.3 : status === "damaged" ? 0.65 : 1.0;
  const modeMultiplier = mode === "silent" ? 0.5 : 1.0;
  const effectiveMultiplier = statusMultiplier * modeMultiplier * preset.multiplier * equipmentMultiplier;

  const contactMultiplier = Number.isFinite(Number(cfg.contactMultiplier)) && Number(cfg.contactMultiplier) > 0
    ? Number(cfg.contactMultiplier)
    : 1.75;
  const activeMultiplier = Number.isFinite(Number(cfg.activeMultiplier)) && Number(cfg.activeMultiplier) > 0
    ? Number(cfg.activeMultiplier)
    : 2.25;
  const coneMultiplier = Number.isFinite(Number(cfg.coneMultiplier)) && Number(cfg.coneMultiplier) > 0
    ? Number(cfg.coneMultiplier)
    : 3.2;

  const scanBonus =
    preset.scanBonus +
    equipmentBonus +
    (Number.isFinite(Number(cfg.scanBonus)) ? Number(cfg.scanBonus) : 0);

  return {
    tier: tierKey,
    status,
    mode,
    ranges: baseRanges,
    contactMultiplier,
    activeMultiplier,
    coneMultiplier,
    scanBonus,
    tierMultiplier: preset.multiplier,
    equipmentMultiplier,
    statusMultiplier,
    modeMultiplier,
    effectiveMultiplier
  };
}

/**
 * Computes effective sensor ranges for an Actor on a given Scene.
 * Returns null if the scene is not a space scene.
 */
export function computeEffectiveRanges(actor, scene) {
  const scale = detectSpaceSceneScale(scene);
  if (!scale) return null;

  const profile = resolveShipSensorProfile(actor);
  const rawInterference = Number(scene?.flags?.[MODULE_ID]?.spaceVision?.interference ?? 1);
  const interference = Number.isFinite(rawInterference) && rawInterference > 0 ? rawInterference : 1;

  const baseRange = profile.ranges[scale];
  const passiveRange = round2(baseRange * profile.effectiveMultiplier * interference);
  const contactRange = round2(
    profile.status === "disabled" ? passiveRange : passiveRange * profile.contactMultiplier
  );
  // Active sweeps override silent running penalty (pinging breaks stealth)
  const activeBase =
    baseRange * profile.statusMultiplier * profile.tierMultiplier * profile.equipmentMultiplier * interference;
  const activeRange = round2(profile.status === "disabled" ? passiveRange : activeBase * profile.activeMultiplier);
  const coneRange = round2(profile.status === "disabled" ? passiveRange : activeBase * profile.coneMultiplier);

  const units = String(scene?.grid?.units ?? "").trim() || (scale === "sector" ? "LY" : scale === "system" ? "AU" : "ft");

  return {
    scale,
    units,
    passiveRange,
    contactRange,
    activeRange,
    coneRange,
    mode: profile.mode,
    status: profile.status,
    tier: profile.tier,
    scanBonus: profile.scanBonus,
    interference,
    sweepsEnabled: scale !== "sector"
  };
}

/**
 * Pure check for whether a token move update should be blocked on a Sector Star Chart.
 */
export function shouldBlockSectorShipMovement({ isGM, settingEnabled, scene, tokenDoc, changes } = {}) {
  if (isGM) return false;
  if (!settingEnabled) return false;
  if (!scene || !tokenDoc || !changes) return false;
  if (changes.x === undefined && changes.y === undefined) return false;
  if (detectSpaceSceneScale(scene) !== "sector") return false;
  return isPlayerShipToken(tokenDoc);
}

/**
 * Builds a minimal TokenDocument update payload for ship sight, invisible illumination light,
 * and shipSensors detection mode. Returns null if token already matches.
 */
export function buildShipTokenVisionUpdate(tokenDoc, ranges, { overrideRange, overrideAngle, overrideRotation } = {}) {
  if (!tokenDoc || !ranges) return null;
  const targetRange = round2(overrideRange !== undefined ? overrideRange : ranges.passiveRange);
  const targetAngle = overrideAngle !== undefined ? Number(overrideAngle) : 360;
  const targetDim = round2(targetRange * 1.25);
  const targetContactRange = round2(
    overrideRange !== undefined ? Math.max(ranges.contactRange, targetRange) : ranges.contactRange
  );

  const updates = {};

  const curSight = tokenDoc.sight ?? {};
  const desiredSight = {
    enabled: true,
    range: targetRange,
    angle: targetAngle,
    visionMode: "basic",
    attenuation: 0.15
  };
  if (
    curSight.enabled !== desiredSight.enabled ||
    Number(curSight.range ?? -1) !== desiredSight.range ||
    Number(curSight.angle ?? 360) !== desiredSight.angle ||
    curSight.visionMode !== desiredSight.visionMode ||
    Number(curSight.attenuation ?? -1) !== desiredSight.attenuation
  ) {
    updates["sight.enabled"] = desiredSight.enabled;
    updates["sight.range"] = desiredSight.range;
    updates["sight.angle"] = desiredSight.angle;
    updates["sight.visionMode"] = desiredSight.visionMode;
    updates["sight.attenuation"] = desiredSight.attenuation;
  }

  const curLight = tokenDoc.light ?? {};
  const desiredLight = {
    bright: targetRange,
    dim: targetDim,
    angle: targetAngle,
    alpha: 0,
    color: null,
    attenuation: 0.35,
    luminosity: 0.5
  };
  if (
    Number(curLight.bright ?? -1) !== desiredLight.bright ||
    Number(curLight.dim ?? -1) !== desiredLight.dim ||
    Number(curLight.angle ?? 360) !== desiredLight.angle ||
    Number(curLight.alpha ?? -1) !== desiredLight.alpha ||
    (curLight.color ?? null) !== desiredLight.color ||
    Number(curLight.attenuation ?? -1) !== desiredLight.attenuation ||
    Number(curLight.luminosity ?? -1) !== desiredLight.luminosity
  ) {
    updates["light.bright"] = desiredLight.bright;
    updates["light.dim"] = desiredLight.dim;
    updates["light.angle"] = desiredLight.angle;
    updates["light.alpha"] = desiredLight.alpha;
    updates["light.color"] = desiredLight.color;
    updates["light.attenuation"] = desiredLight.attenuation;
    updates["light.luminosity"] = desiredLight.luminosity;
  }

  if (overrideRotation !== undefined && Number(tokenDoc.rotation ?? 0) !== normalizeDeg(overrideRotation)) {
    updates.rotation = normalizeDeg(overrideRotation);
  }

  const curModes = Array.isArray(tokenDoc.detectionModes) ? tokenDoc.detectionModes : [];
  const existingShipMode = curModes.find((m) => m?.id === "shipSensors");
  if (
    !existingShipMode ||
    existingShipMode.enabled !== true ||
    Number(existingShipMode.range ?? -1) !== targetContactRange
  ) {
    const nextModes = curModes.filter((m) => m?.id !== "shipSensors").map((m) => ({ ...m }));
    nextModes.push({ id: "shipSensors", enabled: true, range: targetContactRange });
    updates.detectionModes = nextModes;
  }

  return Object.keys(updates).length > 0 ? updates : null;
}

/**
 * Pure sweep evaluation for active/directional pings.
 * Only tokens explicitly tagged with flags[MODULE_ID].stealth are eligible for stealth reveal/ghosts;
 * untagged hidden GM tokens are NEVER revealed or leaked.
 */
export function evaluateSweepTargets({
  origin,
  sweepRadius,
  coneAngle = 360,
  coneBearing = 0,
  gridSize = 100,
  gridDistance = 1,
  units = "",
  rollTotal = null,
  tokens = [],
  hasLineOfSight = null,
  isPartyShip = (t) => t.disposition === 1
}) {
  const visibleContacts = [];
  const revealedStealth = [];
  const ghostContacts = [];
  const emAlertedHostiles = [];

  const normConeBearing = normalizeDeg(coneBearing);
  const fullCircle = Number(coneAngle) >= 359;
  const halfCone = Number(coneAngle) / 2;
  const emRadius = Number(sweepRadius) * 1.5;

  for (const token of tokens) {
    if (!token) continue;
    if (token.isOrigin) continue;
    if (isPartyShip(token)) continue;

    const center = getTokenCenterPx(token, gridSize);
    const dx = center.x - origin.x;
    const dy = center.y - origin.y;
    const distPx = Math.hypot(dx, dy);
    const distance = round2((distPx / gridSize) * gridDistance);
    const bearing = round2(normalizeDeg((Math.atan2(dx, -dy) * 180) / Math.PI));
    const compass = compassLabel(bearing);

    let inCone = true;
    if (!fullCircle) {
      let diff = Math.abs(bearing - normConeBearing) % 360;
      if (diff > 180) diff = 360 - diff;
      inCone = diff <= halfCone + 1e-6;
    }

    const stealth = token.flags?.[MODULE_ID]?.stealth;
    const isTaggedStealth = Boolean(stealth && typeof stealth === "object");

    // Hostile/non-party ships within 1.5x sweep radius detect our active emission
    const isNonPartyShip =
      token.actorType === "mage-hand-press-dark-matter.ship" ||
      token.actorType === "vehicle" ||
      token.actor?.type === "mage-hand-press-dark-matter.ship" ||
      token.actor?.type === "vehicle";
    if (isNonPartyShip && distance <= emRadius + 1e-6) {
      emAlertedHostiles.push({
        id: token.id,
        name: token.name,
        distance,
        bearing,
        compass,
        units
      });
    }

    // Untagged GM-hidden tokens are strictly off-limits
    if (token.hidden && !isTaggedStealth) {
      continue;
    }

    if (distance > sweepRadius + 1e-6 || !inCone) {
      continue;
    }

    if (typeof hasLineOfSight === "function" && !hasLineOfSight(origin, center)) {
      continue;
    }

    if (token.hidden && isTaggedStealth) {
      const dc = Number(stealth.dc ?? 14);
      const label = stealth.label || token.name || "Unidentified Contact";
      const category = stealth.category || "hazard";
      if (rollTotal !== null && Number(rollTotal) >= dc) {
        revealedStealth.push({
          id: token.id,
          name: token.name,
          label,
          category,
          dc,
          distance,
          bearing,
          compass,
          units
        });
      } else if (rollTotal !== null && Number(rollTotal) >= dc - 4) {
        ghostContacts.push({
          id: token.id,
          category,
          distance,
          bearing,
          compass,
          units
        });
      }
      continue;
    }

    visibleContacts.push({
      id: token.id,
      name: token.name,
      distance,
      bearing,
      compass,
      units
    });
  }

  return { visibleContacts, revealedStealth, ghostContacts, emAlertedHostiles };
}

function canExecuteGM() {
  if (!game?.user?.isGM) return false;
  const activeGM = game.users?.activeGM;
  return !activeGM || activeGM.id === game.user.id;
}

function getSetting(key, fallback) {
  try {
    return game?.settings?.get(MODULE_ID, key);
  } catch {
    return fallback;
  }
}

export async function syncShipTokenSensors(tokenDoc, scene = tokenDoc?.parent) {
  if (!tokenDoc || !scene) return null;
  if (!getSetting("enableShipSensors", true)) return null;
  if (!canExecuteGM()) return null;
  const actor = tokenDoc.actor ?? game?.actors?.get(tokenDoc.actorId);
  if (!isPlayerShipActor(actor)) return null;
  const ranges = computeEffectiveRanges(actor, scene);
  if (!ranges) return null;
  const updates = buildShipTokenVisionUpdate(tokenDoc, ranges);
  if (!updates) return null;
  await tokenDoc.update(updates, { [MODULE_ID]: { sensorSync: true } });
  return updates;
}

export async function syncSceneShipTokens(scene) {
  if (!scene || !canExecuteGM()) return 0;
  if (!detectSpaceSceneScale(scene)) return 0;
  let updated = 0;
  const tokens = scene.tokens?.contents ?? Array.from(scene.tokens ?? []);
  for (const tok of tokens) {
    if (isPlayerShipToken(tok)) {
      const res = await syncShipTokenSensors(tok, scene);
      if (res) updated += 1;
    }
  }
  return updated;
}

function isV14LevelsScene() {
  return Boolean(globalThis.CONFIG?.Level?.documentClass || Number(game?.version?.split(".")[0]) >= 14);
}

export async function configureSpaceSceneVision(
  scene,
  {
    enabled = true,
    scale,
    interference = 1,
    starmapUnlocked,
    starmapOverlaySrc,
    resetFog = false,
    syncTokens = true
  } = {}
) {
  if (!scene) throw new Error("Scene is required.");
  const detectedScale = scale || detectSpaceSceneScale({ ...scene, flags: { [MODULE_ID]: { spaceVision: { enabled: true } } } }) || "orbit";
  const prevFlag = scene.flags?.[MODULE_ID]?.spaceVision ?? {};
  const isSector = detectedScale === "sector";
  const nextOverlaySrc = starmapOverlaySrc ?? prevFlag.starmapOverlaySrc ?? (isSector ? getSceneBackgroundSrc(scene) : null);
  const nextUnlocked =
    starmapUnlocked !== undefined ? Boolean(starmapUnlocked) : Boolean(prevFlag.starmapUnlocked ?? false);

  const updates = {};
  const v14 = isV14LevelsScene();

  if (enabled) {
    updates.tokenVision = true;
    if (v14) {
      updates["fog.mode"] = globalThis.CONST?.SCENE_FOG_MODES?.EXPLORED ?? 1;
    } else {
      updates["fog.exploration"] = true;
    }
    updates["environment.globalLight.enabled"] = false;
    updates["environment.globalLight.bright"] = false;
    updates["environment.darknessLevel"] = 0;

    if (isSector && nextUnlocked && nextOverlaySrc) {
      updates["fog.overlay"] = nextOverlaySrc;
      updates["fog.colors.unexplored"] = FOG_COLORS_UNLOCKED.unexplored;
      updates["fog.colors.explored"] = FOG_COLORS_UNLOCKED.explored;
    } else {
      updates["fog.overlay"] = null;
      updates["fog.colors.unexplored"] = FOG_COLORS_LOCKED.unexplored;
      updates["fog.colors.explored"] = FOG_COLORS_LOCKED.explored;
    }
  } else {
    updates.tokenVision = false;
    if (v14) {
      updates["fog.mode"] = globalThis.CONST?.SCENE_FOG_MODES?.NONE ?? 0;
    } else {
      updates["fog.exploration"] = false;
    }
    updates["environment.globalLight.enabled"] = true;
    updates["environment.globalLight.bright"] = true;
    updates["fog.overlay"] = null;
  }

  updates[`flags.${MODULE_ID}.spaceVision`] = {
    enabled: Boolean(enabled),
    scale: detectedScale,
    interference: Number.isFinite(Number(interference)) && Number(interference) > 0 ? Number(interference) : 1,
    starmapUnlocked: nextUnlocked,
    starmapOverlaySrc: nextOverlaySrc || null
  };

  await scene.update(updates);

  if (resetFog && globalThis.canvas?.scene?.id === scene.id) {
    await globalThis.canvas?.fog?.reset?.();
  }

  let syncedTokens = 0;
  if (enabled && syncTokens) {
    syncedTokens = await syncSceneShipTokens(scene);
  }

  return {
    sceneId: scene.id,
    sceneName: scene.name,
    enabled: Boolean(enabled),
    scale: detectedScale,
    starmapUnlocked: nextUnlocked,
    starmapOverlaySrc: nextOverlaySrc || null,
    syncedTokens
  };
}

export async function setStarmapUnlocked(scene, unlocked, { overlaySrc, announce = true, resetFog = false } = {}) {
  if (!scene) throw new Error("Scene is required.");
  const prevFlag = scene.flags?.[MODULE_ID]?.spaceVision ?? {};
  const resolvedSrc = overlaySrc || prevFlag.starmapOverlaySrc || getSceneBackgroundSrc(scene);
  if (unlocked && !resolvedSrc) {
    throw new Error(`No starmap overlay image found for scene "${scene.name}". Pass overlaySrc explicitly.`);
  }

  const v14 = isV14LevelsScene();
  const updates = {
    tokenVision: true,
    "environment.globalLight.enabled": false,
    "environment.globalLight.bright": false,
    "environment.darknessLevel": 0,
    ...(v14
      ? { "fog.mode": globalThis.CONST?.SCENE_FOG_MODES?.EXPLORED ?? 1 }
      : { "fog.exploration": true }),
    "fog.overlay": unlocked ? resolvedSrc : null,
    "fog.colors.unexplored": unlocked ? FOG_COLORS_UNLOCKED.unexplored : FOG_COLORS_LOCKED.unexplored,
    "fog.colors.explored": unlocked ? FOG_COLORS_UNLOCKED.explored : FOG_COLORS_LOCKED.explored,
    [`flags.${MODULE_ID}.spaceVision`]: {
      ...prevFlag,
      enabled: true,
      scale: prevFlag.scale || detectSpaceSceneScale(scene) || "sector",
      starmapUnlocked: Boolean(unlocked),
      starmapOverlaySrc: resolvedSrc || null
    }
  };

  await scene.update(updates);

  if (resetFog && globalThis.canvas?.scene?.id === scene.id) {
    await globalThis.canvas?.fog?.reset?.();
  }

  recordSessionEvent("sensors.starmap", {
    sceneId: scene.id,
    sceneName: scene.name,
    unlocked: Boolean(unlocked),
    summary: unlocked
      ? `Unlocked public starmap overlay on ${scene.name}`
      : `Re-fogged starmap overlay on ${scene.name}`
  });

  if (announce && typeof ChatMessage !== "undefined") {
    const content = unlocked
      ? `<div style="border-left:3px solid #38bdf8;padding:6px 10px;"><strong>Astrogation Chart Uploaded</strong><br/>Public star positions and charted jump lanes for <em>${scene.name}</em> are now visible on your nav computer. Uncharted hazards and ships still require live sensor range.</div>`
      : `<div style="border-left:3px solid #64748b;padding:6px 10px;"><strong>Astrogation Chart Offline</strong><br/>Starmap overlay disabled on <em>${scene.name}</em>. Navigating by live ship sensors only.</div>`;
    await ChatMessage.create({ content });
  }

  return {
    sceneId: scene.id,
    sceneName: scene.name,
    starmapUnlocked: Boolean(unlocked),
    fogOverlay: unlocked ? resolvedSrc : null
  };
}

export async function setShipSensorMode(actor, mode) {
  if (!actor) throw new Error("Ship actor is required.");
  const normalized = mode === "silent" ? "silent" : "passive";
  await actor.update({ [`flags.${MODULE_ID}.sensors.mode`]: normalized });
  if (canExecuteGM()) {
    const scenes = [game?.scenes?.active, globalThis.canvas?.scene].filter(Boolean);
    const seen = new Set();
    for (const scene of scenes) {
      if (seen.has(scene.id)) continue;
      seen.add(scene.id);
      await syncSceneShipTokens(scene);
    }
  }
  return { actorId: actor.id, actorName: actor.name, mode: normalized };
}

export async function tagStealthContact(
  tokenDoc,
  { stealthDC = 14, category = "hazard", label, autoRevealFactor = 0.35, hidden = true } = {}
) {
  if (!tokenDoc) throw new Error("Token document is required.");
  const stealthData = {
    dc: Number(stealthDC),
    category: String(category || "hazard"),
    ...(label ? { label: String(label) } : {}),
    autoRevealFactor: Number.isFinite(Number(autoRevealFactor)) ? Number(autoRevealFactor) : 0.35
  };
  await tokenDoc.update({
    hidden: Boolean(hidden),
    [`flags.${MODULE_ID}.stealth`]: stealthData
  });
  return { tokenId: tokenDoc.id, tokenName: tokenDoc.name, hidden: Boolean(hidden), stealth: stealthData };
}

export async function enableSpaceVisionForAllSpaceScenes({ excludeNames = [], syncTokens = true } = {}) {
  const excludes = new Set((excludeNames ?? []).map((n) => String(n).toLowerCase()));
  const results = [];
  for (const scene of game?.scenes?.contents ?? []) {
    if (excludes.has(scene.name.toLowerCase())) continue;
    const scale = detectSpaceSceneScale(scene);
    if (!scale) continue;
    const res = await configureSpaceSceneVision(scene, {
      enabled: true,
      scale,
      syncTokens
    });
    results.push(res);
  }
  return results;
}

function resolveTargetSpaceScenes({ sceneId, allSpaceScenes = true, excludeNames = [] } = {}) {
  const excludes = new Set((excludeNames ?? []).map((n) => String(n).toLowerCase()));
  if (sceneId && !allSpaceScenes) {
    const scene = game?.scenes?.get(sceneId) ?? (globalThis.canvas?.scene?.id === sceneId ? globalThis.canvas.scene : null);
    if (!scene) throw new Error(`Scene not found: "${sceneId}"`);
    const scale = detectSpaceSceneScale(scene);
    return scale ? [{ scene, scale }] : [];
  }
  const out = [];
  for (const scene of game?.scenes?.contents ?? []) {
    if (excludes.has(scene.name.toLowerCase())) continue;
    const scale = detectSpaceSceneScale(scene);
    if (!scale) continue;
    out.push({ scene, scale });
  }
  return out;
}

export async function resetSpaceFog({ sceneId, allSpaceScenes = true, excludeNames = [] } = {}) {
  const targets = resolveTargetSpaceScenes({ sceneId, allSpaceScenes, excludeNames });
  const resetTs = Date.now();
  const scenes = [];
  for (const { scene, scale } of targets) {
    await scene.update({ "fog.reset": resetTs });
    if (globalThis.canvas?.scene?.id === scene.id) {
      await globalThis.canvas?.fog?.reset?.();
    }
    scenes.push({ id: scene.id, name: scene.name, scale });
  }
  recordSessionEvent("sensors.reset_fog", {
    count: scenes.length,
    scenes: scenes.map((s) => s.id),
    summary: `Reset space fog of war on ${scenes.length} scene(s)`
  });
  return { count: scenes.length, scenes };
}

function isNpcShipToken(tokenDoc) {
  if (!tokenDoc) return false;
  if (isPlayerShipToken(tokenDoc)) return false;
  const actor = tokenDoc.actor ?? (typeof game !== "undefined" ? game.actors?.get(tokenDoc.actorId) : null);
  const type = actor?.type ?? tokenDoc.actorType ?? "";
  if (type === "mage-hand-press-dark-matter.ship" || type === "vehicle") return true;
  if (!actor && tokenDoc.flags?.[MODULE_ID]?.isShip === true) return true;
  return false;
}

export async function staggerNpcShipRotations({
  sceneId,
  allSpaceScenes = true,
  onlyZeroRotation = false,
  excludeNames = []
} = {}) {
  const targets = resolveTargetSpaceScenes({ sceneId, allSpaceScenes, excludeNames });
  let scenesUpdated = 0;
  let tokensUpdated = 0;
  const details = [];

  for (const { scene } of targets) {
    const tokens = scene.tokens?.contents ?? Array.from(scene.tokens ?? []);
    const npcShips = tokens.filter((t) => isNpcShipToken(t));
    const updates = [];

    for (let i = 0; i < npcShips.length; i++) {
      const tok = npcShips[i];
      if (onlyZeroRotation && normalizeDeg(tok.rotation ?? 0) !== 0) continue;
      const rotation = computeStaggeredShipRotation(i, `${scene.id}:${tok.id}`);
      updates.push({ _id: tok.id, rotation });
    }

    if (updates.length > 0) {
      if (typeof scene.updateEmbeddedDocuments === "function") {
        await scene.updateEmbeddedDocuments("Token", updates);
      } else {
        for (const u of updates) {
          const tok = scene.tokens?.get?.(u._id) ?? npcShips.find((t) => t.id === u._id);
          await tok?.update?.({ rotation: u.rotation });
        }
      }
      scenesUpdated += 1;
      tokensUpdated += updates.length;
      details.push({
        sceneId: scene.id,
        sceneName: scene.name,
        updated: updates.map((u) => ({ tokenId: u._id, rotation: u.rotation }))
      });
    }
  }

  return { scenesUpdated, tokensUpdated, details };
}

export function playSensorPulseVfx({
  sceneId,
  x,
  y,
  radiusPx,
  coneAngle = 360,
  coneBearing = 0,
  color = 0x38bdf8,
  durationMs = 1600
} = {}) {
  const c = globalThis.canvas;
  const P = globalThis.PIXI;
  if (!c || !P || c.scene?.id !== sceneId) return;
  const layer = c.effects ?? c.interface;
  if (!layer?.addChild) return;

  const gfx = new P.Graphics();
  layer.addChild(gfx);
  const startTime = performance.now();
  const fullCircle = Number(coneAngle) >= 359;
  const centerRad = ((normalizeDeg(coneBearing) - 90) * Math.PI) / 180;
  const halfRad = ((Number(coneAngle) / 2) * Math.PI) / 180;

  const tick = (now) => {
    const t = Math.min(1, (now - startTime) / durationMs);
    const eased = 1 - Math.pow(1 - t, 3);
    const r = Math.max(8, radiusPx * eased);
    const alpha = (1 - t) * 0.85;

    gfx.clear();
    if (fullCircle) {
      gfx.lineStyle(Math.max(2, 6 * (1 - t)), color, alpha);
      gfx.beginFill(color, alpha * 0.1);
      gfx.drawCircle(x, y, r);
      gfx.endFill();
    } else {
      gfx.lineStyle(Math.max(2, 5 * (1 - t)), color, alpha);
      gfx.beginFill(color, alpha * 0.14);
      gfx.moveTo(x, y);
      gfx.arc(x, y, r, centerRad - halfRad, centerRad + halfRad);
      gfx.lineTo(x, y);
      gfx.endFill();
    }

    if (t < 1 && !gfx.destroyed) {
      requestAnimationFrame(tick);
    } else {
      gfx.parent?.removeChild(gfx);
      gfx.destroy();
    }
  };
  requestAnimationFrame(tick);
}

function buildSweepReportHtml({ shipName, patternLabel, sweepRadius, units, rollTotal, scanBonus, results }) {
  const lines = [
    `<div style="border-left:3px solid #38bdf8;padding:6px 10px;">`,
    `<strong>${shipName} — ${patternLabel}</strong>`,
    `<div style="font-size:12px;opacity:0.85;margin-bottom:6px;">Range: ${sweepRadius} ${units}${rollTotal !== null ? ` · Scan Check: <strong>${rollTotal}</strong>${scanBonus ? ` (incl. +${scanBonus} ship sensors)` : ""}` : ""}</div>`
  ];

  if (results.revealedStealth.length > 0) {
    lines.push(`<div><strong>Newly Revealed Contacts (${results.revealedStealth.length}):</strong></div><ul>`);
    for (const r of results.revealedStealth) {
      lines.push(`<li><strong>${r.label}</strong> (${r.category}) — ${r.distance} ${units} ${r.compass} (${r.bearing}°)</li>`);
    }
    lines.push(`</ul>`);
  }
  if (results.visibleContacts.length > 0) {
    lines.push(`<div><strong>Tracked Contacts (${results.visibleContacts.length}):</strong></div><ul>`);
    for (const c of results.visibleContacts) {
      lines.push(`<li>${c.name} — ${c.distance} ${units} ${c.compass} (${c.bearing}°)</li>`);
    }
    lines.push(`</ul>`);
  }
  if (results.ghostContacts.length > 0) {
    lines.push(`<div><strong>Faint Sensor Ghosts (${results.ghostContacts.length}):</strong></div><ul>`);
    for (const g of results.ghostContacts) {
      lines.push(`<li><em>Unidentified ${g.category} signature</em> — ~${g.distance} ${units} ${g.compass}</li>`);
    }
    lines.push(`</ul>`);
  }
  if (
    results.revealedStealth.length === 0 &&
    results.visibleContacts.length === 0 &&
    results.ghostContacts.length === 0
  ) {
    lines.push(`<div><em>No contacts detected within sweep envelope.</em></div>`);
  }
  lines.push(`</div>`);
  return lines.join("");
}

export async function performSensorSweep({
  sceneId,
  tokenId,
  pattern = "omni",
  coneBearing,
  rollerActorId,
  manualRollTotal
} = {}) {
  const scene = (sceneId ? game?.scenes?.get(sceneId) : null) ?? globalThis.canvas?.scene ?? game?.scenes?.active;
  if (!scene) throw new Error("No active scene for sensor sweep.");
  const tokenDoc =
    (tokenId ? scene.tokens?.get(tokenId) : null) ??
    scene.tokens?.find((t) => isPlayerShipToken(t));
  if (!tokenDoc) throw new Error("No player ship token found on this scene.");
  const shipActor = tokenDoc.actor ?? game?.actors?.get(tokenDoc.actorId);
  const ranges = computeEffectiveRanges(shipActor, scene);
  if (!ranges) throw new Error(`"${scene.name}" is not a space scene.`);
  if (ranges.scale === "sector") {
    ui?.notifications?.info("Active sensor sweeps are disabled on Sector Star Charts.");
    throw new Error("Active sensor sweeps are disabled on Sector Star Charts (available on System and Orbit maps only).");
  }

  if (!canExecuteGM()) {
    const activeGM = game?.users?.activeGM;
    if (!activeGM) {
      ui?.notifications?.warn("A GM must be connected to run a ship sensor sweep.");
      return null;
    }
    game.socket.emit(SOCKET_CHANNEL, {
      type: "sensor.sweep",
      payload: { sceneId: scene.id, tokenId: tokenDoc.id, pattern, coneBearing, rollerActorId, manualRollTotal }
    });
    ui?.notifications?.info("Transmitting active sensor sweep...");
    return { delegated: true };
  }

  const isCone = pattern === "cone";
  const coneAngle = isCone ? 60 : 360;
  const hasExplicitBearing =
    coneBearing !== undefined &&
    coneBearing !== null &&
    coneBearing !== "" &&
    Number.isFinite(Number(coneBearing));
  const resolvedBearing = hasExplicitBearing
    ? normalizeDeg(coneBearing)
    : getTokenFacingBearing(tokenDoc, shipActor);
  const facingOffset = Number(shipActor?.flags?.[MODULE_ID]?.sensors?.facingOffset ?? 0) || 0;
  const sweepRadius = isCone ? ranges.coneRange : ranges.activeRange;
  const gridSize = Number(scene.grid?.size ?? 100);
  const gridDistance = Number(scene.grid?.distance ?? 1) || 1;
  const radiusPx = (sweepRadius / gridDistance) * gridSize;
  const origin = getTokenCenterPx(tokenDoc, gridSize);

  let rollTotal = manualRollTotal !== undefined && manualRollTotal !== null ? Number(manualRollTotal) : null;
  const patternBonus = isCone ? 2 : 0;
  const totalBonus = ranges.scanBonus + patternBonus;
  if (rollTotal === null && rollerActorId && typeof Roll !== "undefined") {
    const roller = game.actors?.get(rollerActorId);
    const invMod = Number(roller?.system?.skills?.inv?.total ?? roller?.system?.abilities?.int?.mod ?? 0);
    const modSum = invMod + totalBonus;
    const roll = new Roll(`1d20${modSum >= 0 ? "+" : ""}${modSum}`);
    await roll.evaluate();
    rollTotal = Number(roll.total);
    if (typeof roll.toMessage === "function") {
      await roll.toMessage({
        flavor: `${shipActor?.name ?? tokenDoc.name} — ${isCone ? "Directional" : "Omnidirectional"} Sensor Sweep`
      });
    }
  } else if (rollTotal === null && typeof Roll !== "undefined" && totalBonus !== 0) {
    // No roller selected: still perform a raw sensor check only if caller requested; keep null for pure fog ping
  }

  const pulsePayload = {
    sceneId: scene.id,
    x: origin.x,
    y: origin.y,
    radiusPx,
    coneAngle,
    coneBearing: resolvedBearing,
    color: isCone ? 0xf59e0b : 0x38bdf8,
    durationMs: 1600
  };
  playSensorPulseVfx(pulsePayload);
  game?.socket?.emit?.(SOCKET_CHANNEL, { type: "sensor.pulse", payload: pulsePayload });

  // Temporarily expand token vision & light so fog explores across the sweep.
  // Capture prevRotation BEFORE updating, and avoid rotating the ship on normal live-facing cones.
  const prevRotation = Number(tokenDoc.rotation ?? 0);
  const overrideRotation =
    isCone && (hasExplicitBearing || facingOffset !== 0)
      ? normalizeDeg(resolvedBearing + 180)
      : undefined;
  const tempUpdate = buildShipTokenVisionUpdate(tokenDoc, ranges, {
    overrideRange: sweepRadius,
    overrideAngle: coneAngle,
    overrideRotation
  });
  if (tempUpdate) {
    await tokenDoc.update(tempUpdate, { [MODULE_ID]: { sensorSync: true } });
  }
  const timerKey = `${scene.id}:${tokenDoc.id}`;
  if (ACTIVE_SWEEP_TIMERS.has(timerKey)) {
    clearTimeout(ACTIVE_SWEEP_TIMERS.get(timerKey));
  }
  const timer = setTimeout(async () => {
    ACTIVE_SWEEP_TIMERS.delete(timerKey);
    try {
      const liveScene = game?.scenes?.get(scene.id);
      const liveToken = liveScene?.tokens?.get(tokenDoc.id);
      if (!liveToken) return;
      const freshRanges = computeEffectiveRanges(liveToken.actor ?? shipActor, liveScene);
      if (!freshRanges) return;
      const restore = buildShipTokenVisionUpdate(liveToken, freshRanges, {
        ...(overrideRotation !== undefined ? { overrideRotation: prevRotation } : {})
      });
      if (restore) await liveToken.update(restore, { [MODULE_ID]: { sensorSync: true } });
    } catch (err) {
      console.warn(`[${MODULE_ID}] Failed to restore ship sensors after sweep:`, err);
    }
  }, SWEEP_RESTORE_MS);
  ACTIVE_SWEEP_TIMERS.set(timerKey, timer);

  const tokens = (scene.tokens?.contents ?? Array.from(scene.tokens ?? [])).map((t) => ({
    id: t.id,
    name: t.name,
    x: t.x,
    y: t.y,
    width: t.width,
    height: t.height,
    hidden: t.hidden,
    disposition: t.disposition,
    flags: t.flags,
    actor: t.actor ?? game?.actors?.get(t.actorId),
    actorType: (t.actor ?? game?.actors?.get(t.actorId))?.type ?? "",
    isOrigin: t.id === tokenDoc.id
  }));

  const results = evaluateSweepTargets({
    origin,
    sweepRadius,
    coneAngle,
    coneBearing: resolvedBearing,
    gridSize,
    gridDistance,
    units: ranges.units,
    rollTotal,
    tokens,
    isPartyShip: (t) => isPlayerShipActor(t.actor)
  });

  if (getSetting("autoRevealTaggedContacts", true) && results.revealedStealth.length > 0) {
    for (const hit of results.revealedStealth) {
      const doc = scene.tokens?.get(hit.id);
      if (doc && doc.hidden) {
        await doc.update({ hidden: false });
      }
    }
  }

  recordSessionEvent("sensors.sweep", {
    sceneId: scene.id,
    sceneName: scene.name,
    shipName: shipActor?.name ?? tokenDoc.name,
    pattern,
    sweepRadius,
    rollTotal,
    revealed: results.revealedStealth.length,
    summary: `${shipActor?.name ?? tokenDoc.name} ${pattern} sweep on ${scene.name} (${sweepRadius} ${ranges.units})`
  });

  if (typeof ChatMessage !== "undefined") {
    const html = buildSweepReportHtml({
      shipName: shipActor?.name ?? tokenDoc.name,
      patternLabel: isCone ? `Directional Cone Sweep (60° @ ${resolvedBearing}°)` : "Omnidirectional Sensor Ping (360°)",
      sweepRadius,
      units: ranges.units,
      rollTotal,
      scanBonus: totalBonus,
      results
    });
    await ChatMessage.create({ content: html });

    if (results.emAlertedHostiles.length > 0) {
      const gmIds = (game?.users?.contents ?? []).filter((u) => u.isGM).map((u) => u.id);
      const list = results.emAlertedHostiles
        .map((h) => `<li><strong>${h.name}</strong> — ${h.distance} ${ranges.units} ${h.compass}</li>`)
        .join("");
      await ChatMessage.create({
        whisper: gmIds,
        content: `<div style="border-left:3px solid #ef4444;padding:6px 10px;"><strong>EM Emission Alert (GM)</strong><br/>Active sweep from <em>${shipActor?.name ?? tokenDoc.name}</em> may have been detected by:<ul>${list}</ul></div>`
      });
    }
  }

  return {
    sceneId: scene.id,
    tokenId: tokenDoc.id,
    pattern,
    coneBearing: resolvedBearing,
    sweepRadius,
    units: ranges.units,
    rollTotal,
    results
  };
}

export async function openSensorConsole({ tokenDoc } = {}) {
  const scene = globalThis.canvas?.scene ?? game?.scenes?.active;
  if (!scene) {
    ui?.notifications?.warn("No active scene viewed.");
    return;
  }
  const shipToken =
    tokenDoc ??
    globalThis.canvas?.tokens?.controlled?.find((t) => isPlayerShipToken(t.document))?.document ??
    scene.tokens?.find((t) => isPlayerShipToken(t));
  const shipActor = shipToken?.actor ?? game?.actors?.get(shipToken?.actorId);
  const scale = detectSpaceSceneScale(scene);
  const ranges = shipActor && scale ? computeEffectiveRanges(shipActor, scene) : null;
  const isSector = scale === "sector";
  const starmapUnlocked = Boolean(scene.flags?.[MODULE_ID]?.spaceVision?.starmapUnlocked);
  const gmOnlySectorMove = Boolean(getSetting("gmOnlySectorMovement", true));
  const isGM = Boolean(game?.user?.isGM);

  const pcOptions = (game?.actors?.contents ?? [])
    .filter((a) => a.type === "character" && a.hasPlayerOwner)
    .map((a) => `<option value="${a.id}">${a.name} (Inv ${Number(a.system?.skills?.inv?.total ?? 0) >= 0 ? "+" : ""}${Number(a.system?.skills?.inv?.total ?? 0)})</option>`)
    .join("");

  const tierOptions = Object.entries(SENSOR_TIER_PRESETS)
    .map(
      ([k, v]) =>
        `<option value="${k}" ${ranges?.tier === k ? "selected" : ""}>${v.label} (${v.multiplier}× / +${v.scanBonus})</option>`
    )
    .join("");

  const content = `
    <div style="display:flex;flex-direction:column;gap:8px;font-size:13px;">
      ${
        ranges
          ? isSector
            ? `<div><strong>Ship:</strong> ${shipActor?.name ?? "Unknown"} · <strong>Status:</strong> ${ranges.status.toUpperCase()} · <strong>Mode:</strong> ${ranges.mode.toUpperCase()}<br/>
               <strong>Scale:</strong> ${ranges.scale.toUpperCase()} (${ranges.units}) · <strong>Passive:</strong> ${ranges.passiveRange} · <strong>Contacts:</strong> ${ranges.contactRange}</div>
               <div style="font-size:12px;opacity:0.85;"><em>Active sensor sweeps are only available on System &amp; Orbit maps.</em></div>`
            : `<div><strong>Ship:</strong> ${shipActor?.name ?? "Unknown"} · <strong>Status:</strong> ${ranges.status.toUpperCase()} · <strong>Mode:</strong> ${ranges.mode.toUpperCase()}<br/>
               <strong>Scale:</strong> ${ranges.scale.toUpperCase()} (${ranges.units}) · <strong>Passive:</strong> ${ranges.passiveRange} · <strong>Contacts:</strong> ${ranges.contactRange} · <strong>Ping:</strong> ${ranges.activeRange} · <strong>Cone:</strong> ${ranges.coneRange}</div>`
          : `<div style="color:#fbbf24;">${scale ? "No player ship token found on this scene." : `"${scene.name}" is not detected as a space scene.`}</div>`
      }
      ${
        ranges
          ? isSector
            ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">
                 <button type="button" data-action="toggle-mode"><i class="fa-solid fa-volume-xmark"></i> ${ranges.mode === "silent" ? "Exit Silent Running" : "Silent Running"}</button>
               </div>`
            : `<label>Crew Operator (optional check): <select name="roller"><option value="">— Fog Ping Only (No Roll) —</option>${pcOptions}</select></label>
               <div style="font-size:12px;opacity:0.85;"><em>60° Cone sweeps fire in the ship's current facing — rotate the ship token to aim.</em></div>
               <div style="display:flex;gap:6px;flex-wrap:wrap;">
                 <button type="button" data-action="omni"><i class="fa-solid fa-radar"></i> 360° Ping</button>
                 <button type="button" data-action="cone"><i class="fa-solid fa-triangle-exclamation"></i> 60° Cone</button>
                 <button type="button" data-action="toggle-mode"><i class="fa-solid fa-volume-xmark"></i> ${ranges.mode === "silent" ? "Exit Silent Running" : "Silent Running"}</button>
               </div>`
          : ""
      }
      ${
        isGM
          ? `<hr style="margin:4px 0;opacity:0.3;"/>
             <div style="font-size:12px;opacity:0.9;"><strong>GM Controls</strong></div>
             <div style="display:flex;gap:6px;flex-wrap:wrap;">
               ${isSector ? `<button type="button" data-action="toggle-starmap">${starmapUnlocked ? "Re-Fog Starmap" : "Unlock Public Starmap"}</button>` : ""}
               ${isSector ? `<button type="button" data-action="toggle-gm-move">GM-Only Sector Movement: ${gmOnlySectorMove ? "ON" : "OFF"}</button>` : ""}
               <button type="button" data-action="enable-scene">Enable Vision (This Scene)</button>
               <button type="button" data-action="enable-all">Enable Vision (All Space Scenes)</button>
               <button type="button" data-action="reset-fog-scene">Reset Fog (This Scene)</button>
               <button type="button" data-action="reset-fog-all">Reset Fog (All Space)</button>
               <button type="button" data-action="stagger-npc-ships">Stagger NPC Ship Rotations</button>
               <button type="button" data-action="tag-stealth">Tag Selected as Stealth</button>
             </div>
             ${shipActor ? `<div style="display:flex;gap:6px;align-items:center;"><label>Sensor Tier: <select name="tier">${tierOptions}</select></label><button type="button" data-action="save-tier">Apply</button></div>` : ""}`
          : ""
      }
    </div>
  `;

  const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
  const bindActions = (el) => {
    const getVal = (name) => el.querySelector(`[name="${name}"]`)?.value ?? "";
    el.querySelectorAll("button[data-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const act = btn.dataset.action;
        if (act === "omni" || act === "cone") {
          try {
            const liveScene = globalThis.canvas?.scene ?? scene;
            const liveToken =
              globalThis.canvas?.tokens?.controlled?.find((t) => isPlayerShipToken(t.document))?.document ??
              (shipToken?.id ? liveScene.tokens?.get(shipToken.id) : null) ??
              liveScene.tokens?.find((t) => isPlayerShipToken(t));
            await performSensorSweep({
              sceneId: liveScene.id,
              tokenId: liveToken?.id,
              pattern: act,
              rollerActorId: getVal("roller") || undefined
            });
          } catch (err) {
            ui?.notifications?.warn(err?.message ?? String(err));
          }
        } else if (act === "toggle-gm-move") {
          const next = !Boolean(getSetting("gmOnlySectorMovement", true));
          await game.settings.set(MODULE_ID, "gmOnlySectorMovement", next);
          btn.textContent = `GM-Only Sector Movement: ${next ? "ON" : "OFF"}`;
          ui?.notifications?.info(`GM-only ship movement on Sector maps: ${next ? "ON" : "OFF"}.`);
        } else if (act === "toggle-mode" && shipActor) {
          const nextMode = ranges?.mode === "silent" ? "passive" : "silent";
          if (canExecuteGM()) {
            await setShipSensorMode(shipActor, nextMode);
          } else {
            game.socket.emit(SOCKET_CHANNEL, {
              type: "sensor.mode",
              payload: { actorId: shipActor.id, mode: nextMode }
            });
          }
          ui?.notifications?.info(`${shipActor.name}: Sensor mode → ${nextMode.toUpperCase()}`);
        } else if (act === "toggle-starmap") {
          await setStarmapUnlocked(scene, !starmapUnlocked);
        } else if (act === "enable-scene") {
          await configureSpaceSceneVision(scene, { enabled: true });
          ui?.notifications?.info(`Space vision enabled on ${scene.name}.`);
        } else if (act === "enable-all") {
          const res = await enableSpaceVisionForAllSpaceScenes();
          ui?.notifications?.info(`Space vision enabled on ${res.length} space scenes.`);
        } else if (act === "reset-fog-scene") {
          const res = await resetSpaceFog({ sceneId: scene.id, allSpaceScenes: false });
          ui?.notifications?.info(`Reset fog of war on ${res.count} space scene.`);
        } else if (act === "reset-fog-all") {
          const res = await resetSpaceFog({ allSpaceScenes: true });
          ui?.notifications?.info(`Reset fog of war on ${res.count} space scene(s).`);
        } else if (act === "stagger-npc-ships") {
          const res = await staggerNpcShipRotations({ allSpaceScenes: true });
          ui?.notifications?.info(`Staggered rotation on ${res.tokensUpdated} NPC ship(s) across ${res.scenesUpdated} space scene(s).`);
        } else if (act === "save-tier" && shipActor) {
          const tier = getVal("tier");
          await shipActor.update({ [`flags.${MODULE_ID}.sensors.tier`]: tier });
          await syncSceneShipTokens(scene);
          ui?.notifications?.info(`${shipActor.name}: Sensor tier → ${tier}`);
        } else if (act === "tag-stealth") {
          const selected = globalThis.canvas?.tokens?.controlled ?? [];
          if (selected.length === 0) {
            ui?.notifications?.warn("Select one or more tokens first.");
            return;
          }
          for (const t of selected) {
            await tagStealthContact(t.document, { stealthDC: 14, category: "hazard" });
          }
          ui?.notifications?.info(`Tagged ${selected.length} token(s) as stealth contacts (DC 14).`);
        }
      });
    });
  };

  if (DialogV2) {
    const dlg = new DialogV2({
      window: { title: "Ship Sensor Console" },
      content,
      buttons: [{ action: "close", label: "Close", default: true }],
      modal: false
    });
    await dlg.render(true);
    if (dlg.element) bindActions(dlg.element);
  } else if (typeof Dialog !== "undefined") {
    new Dialog({
      title: "Ship Sensor Console",
      content,
      buttons: { close: { label: "Close" } },
      render: (html) => bindActions(html[0] ?? html)
    }).render(true);
  }
}

function registerShipSensorsDetectionMode() {
  if (!globalThis.CONFIG?.Canvas?.detectionModes) return;
  const BaseDM = globalThis.foundry?.canvas?.perception?.DetectionMode ?? globalThis.DetectionMode;
  if (!BaseDM) return;
  if (globalThis.CONFIG.Canvas.detectionModes.shipSensors) return;

  class DetectionModeShipSensors extends BaseDM {
    static getDetectionFilter() {
      const Filter = globalThis.foundry?.canvas?.rendering?.filters?.OutlineOverlayFilter;
      if (Filter?.create) {
        return (this._detectionFilter ??= Filter.create({
          outlineColor: [0.22, 0.74, 0.97, 1],
          knockout: true,
          wave: true
        }));
      }
      return undefined;
    }

    _canDetect(visionSource, target) {
      const tgt = target?.document;
      if (!tgt || tgt.hidden) return false;
      const scene = tgt.parent ?? globalThis.canvas?.scene;
      if (!detectSpaceSceneScale(scene)) return false;
      return true;
    }
  }

  globalThis.CONFIG.Canvas.detectionModes.shipSensors = new DetectionModeShipSensors({
    id: "shipSensors",
    label: "Ship Sensors (Contact)",
    type: BaseDM.DETECTION_TYPES?.OTHER ?? 2
  });
}

async function handleProximityStealthCheck(tokenDoc, changes) {
  if (!canExecuteGM()) return;
  if (!getSetting("enableShipSensors", true)) return;
  if (!getSetting("autoRevealTaggedContacts", true)) return;
  if (changes.x === undefined && changes.y === undefined) return;
  const scene = tokenDoc?.parent;
  if (!scene || !detectSpaceSceneScale(scene)) return;
  if (!isPlayerShipToken(tokenDoc)) return;

  const actor = tokenDoc.actor ?? game?.actors?.get(tokenDoc.actorId);
  const ranges = computeEffectiveRanges(actor, scene);
  if (!ranges) return;

  const gridSize = Number(scene.grid?.size ?? 100);
  const gridDistance = Number(scene.grid?.distance ?? 1) || 1;
  const origin = getTokenCenterPx(tokenDoc, gridSize);

  for (const other of scene.tokens?.contents ?? []) {
    if (other.id === tokenDoc.id || !other.hidden) continue;
    const stealth = other.flags?.[MODULE_ID]?.stealth;
    if (!stealth || typeof stealth !== "object") continue;

    const factor = Number.isFinite(Number(stealth.autoRevealFactor)) ? Number(stealth.autoRevealFactor) : 0.35;
    const revealRange = ranges.passiveRange * factor;
    const center = getTokenCenterPx(other, gridSize);
    const distance = round2((Math.hypot(center.x - origin.x, center.y - origin.y) / gridSize) * gridDistance);
    if (distance <= revealRange + 1e-6) {
      await other.update({ hidden: false });
      const label = stealth.label || other.name;
      if (typeof ChatMessage !== "undefined") {
        await ChatMessage.create({
          content: `<div style="border-left:3px solid #f59e0b;padding:6px 10px;"><strong>Proximity Sensor Alert!</strong><br/><em>${actor?.name ?? tokenDoc.name}</em> closed within ${distance} ${ranges.units} of <strong>${label}</strong> (${stealth.category || "contact"}).</div>`
        });
      }
    }
  }
}

export const sensorApi = {
  SENSOR_TIER_PRESETS,
  DEFAULT_SCALE_RANGES,
  FOG_COLORS_LOCKED,
  FOG_COLORS_UNLOCKED,
  detectSpaceSceneScale,
  resolveShipSensorProfile,
  computeEffectiveRanges,
  buildShipTokenVisionUpdate,
  evaluateSweepTargets,
  getTokenFacingBearing,
  computeStaggeredShipRotation,
  shouldBlockSectorShipMovement,
  isPlayerShipActor,
  isPlayerShipToken,
  syncShipTokenSensors,
  syncSceneShipTokens,
  configureSpaceSceneVision,
  setStarmapUnlocked,
  setShipSensorMode,
  tagStealthContact,
  enableSpaceVisionForAllSpaceScenes,
  resetSpaceFog,
  staggerNpcShipRotations,
  playSensorPulseVfx,
  performSensorSweep,
  openSensorConsole,

  registerInit() {
    game.settings.register(MODULE_ID, "enableShipSensors", {
      name: "FOUNDRY_MAYO_MCP.Settings.EnableShipSensorsName",
      hint: "FOUNDRY_MAYO_MCP.Settings.EnableShipSensorsHint",
      scope: "world",
      config: true,
      type: Boolean,
      default: true
    });
    game.settings.register(MODULE_ID, "autoRevealTaggedContacts", {
      name: "FOUNDRY_MAYO_MCP.Settings.AutoRevealTaggedContactsName",
      hint: "FOUNDRY_MAYO_MCP.Settings.AutoRevealTaggedContactsHint",
      scope: "world",
      config: true,
      type: Boolean,
      default: true
    });
    game.settings.register(MODULE_ID, "gmOnlySectorMovement", {
      name: "FOUNDRY_MAYO_MCP.Settings.GmOnlySectorMovementName",
      hint: "FOUNDRY_MAYO_MCP.Settings.GmOnlySectorMovementHint",
      scope: "world",
      config: true,
      type: Boolean,
      default: true
    });
    registerShipSensorsDetectionMode();
  },

  registerReady() {
    game.socket.on(SOCKET_CHANNEL, async (msg) => {
      if (!msg?.type) return;
      if (msg.type === "sensor.pulse") {
        playSensorPulseVfx(msg.payload);
        return;
      }
      if (!canExecuteGM()) return;
      try {
        if (msg.type === "sensor.sweep") {
          await performSensorSweep(msg.payload);
        } else if (msg.type === "sensor.mode") {
          const actor = game.actors.get(msg.payload?.actorId);
          if (actor) await setShipSensorMode(actor, msg.payload?.mode);
        } else if (msg.type === "sensor.starmap") {
          const scene = game.scenes.get(msg.payload?.sceneId);
          if (scene) await setStarmapUnlocked(scene, Boolean(msg.payload?.unlocked));
        }
      } catch (err) {
        console.error(`[${MODULE_ID}] Sensor socket handler error:`, err);
      }
    });

    Hooks.on("createToken", (tokenDoc) => {
      if (!canExecuteGM()) return;
      const scene = tokenDoc?.parent;
      if (scene && detectSpaceSceneScale(scene) && isPlayerShipToken(tokenDoc)) {
        syncShipTokenSensors(tokenDoc, scene).catch(() => {});
      }
    });

    Hooks.on("preUpdateToken", (tokenDoc, changes, options) => {
      if (options?.[MODULE_ID]?.sensorSync) return;
      const blocked = shouldBlockSectorShipMovement({
        isGM: Boolean(game?.user?.isGM),
        settingEnabled: Boolean(getSetting("gmOnlySectorMovement", true)),
        scene: tokenDoc?.parent,
        tokenDoc,
        changes
      });
      if (blocked) {
        const now = Date.now();
        if (now - lastSectorMoveToastAt >= 2000) {
          lastSectorMoveToastAt = now;
          ui?.notifications?.info("Only the GM can move the ship on Sector Star Charts.");
        }
        return false;
      }
    });

    Hooks.on("updateToken", (tokenDoc, changes, options) => {
      if (options?.[MODULE_ID]?.sensorSync) return;
      handleProximityStealthCheck(tokenDoc, changes).catch(() => {});
    });

    Hooks.on("canvasReady", (c) => {
      if (!canExecuteGM() || !c?.scene) return;
      if (detectSpaceSceneScale(c.scene)) {
        syncSceneShipTokens(c.scene).catch(() => {});
      }
    });

    const syncForActor = (actor) => {
      if (!canExecuteGM() || !isPlayerShipActor(actor)) return;
      const seen = new Set();
      for (const scene of [game.scenes.active, globalThis.canvas?.scene].filter(Boolean)) {
        if (seen.has(scene.id)) continue;
        seen.add(scene.id);
        if (detectSpaceSceneScale(scene)) syncSceneShipTokens(scene).catch(() => {});
      }
    };

    Hooks.on("updateActor", (actor) => syncForActor(actor));
    Hooks.on("createItem", (item) => syncForActor(item?.parent));
    Hooks.on("updateItem", (item) => syncForActor(item?.parent));
    Hooks.on("deleteItem", (item) => syncForActor(item?.parent));

    Hooks.on("updateScene", (scene, changes) => {
      if (!canExecuteGM()) return;
      if (changes?.grid || changes?.flags?.[MODULE_ID]?.spaceVision) {
        if (detectSpaceSceneScale(scene)) syncSceneShipTokens(scene).catch(() => {});
      }
    });

    Hooks.on("renderTokenHUD", (hud, html) => {
      const tokenDoc = hud?.object?.document;
      const scene = tokenDoc?.parent;
      const scale = detectSpaceSceneScale(scene);
      if (!tokenDoc || !scene || !scale || !isPlayerShipToken(tokenDoc)) return;
      if (scale === "sector" && !game?.user?.isGM) return;
      const root = html instanceof HTMLElement ? html : html?.[0];
      if (!root) return;
      const col = root.querySelector(".col.right") ?? root.querySelector(".right");
      if (!col || col.querySelector(".mayo-sensor-hud-btn")) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "control-icon mayo-sensor-hud-btn";
      btn.title = "Ship Sensor Console";
      btn.innerHTML = `<i class="fa-solid fa-satellite-dish"></i>`;
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openSensorConsole({ tokenDoc });
      });
      col.appendChild(btn);
    });
  }
};
