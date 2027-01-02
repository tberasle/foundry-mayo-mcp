import { getFolderPath, MODULE_ID } from "./utils.mjs";
import { recordSessionEvent } from "./session-logger.mjs";
import { sensorApi } from "./sensor-engine.mjs";
import { broadcastApi } from "./broadcast-engine.mjs";

const SOCKET_CHANNEL = `module.${MODULE_ID}`;
const IN_FLIGHT_ARRIVAL_SCENES = new Map();
const SUPPRESSED_ARRIVAL_SCENES = new Map();
const ARRIVAL_TOKEN_SUPPRESS = new Map();
const ACTIVE_PROMPTS = new Set();
const POST_CONFIRM_DEBOUNCE = new Map();
const ARRIVAL_SETTLE_MS = 1500;
const POST_CONFIRM_MS = 1500;

export function _resetTransitStateForTests() {
  IN_FLIGHT_ARRIVAL_SCENES.clear();
  SUPPRESSED_ARRIVAL_SCENES.clear();
  ARRIVAL_TOKEN_SUPPRESS.clear();
  ACTIVE_PROMPTS.clear();
  POST_CONFIRM_DEBOUNCE.clear();
}

function beginArrivalSuppression(sceneId) {
  if (!sceneId) return;
  IN_FLIGHT_ARRIVAL_SCENES.set(sceneId, (IN_FLIGHT_ARRIVAL_SCENES.get(sceneId) ?? 0) + 1);
}

function endArrivalSuppression(sceneId, toRegionId, placedTokenIds) {
  if (!sceneId) return;
  const remaining = (IN_FLIGHT_ARRIVAL_SCENES.get(sceneId) ?? 1) - 1;
  if (remaining <= 0) {
    IN_FLIGHT_ARRIVAL_SCENES.delete(sceneId);
  } else {
    IN_FLIGHT_ARRIVAL_SCENES.set(sceneId, remaining);
  }
  const until = Date.now() + ARRIVAL_SETTLE_MS;
  SUPPRESSED_ARRIVAL_SCENES.set(sceneId, { until, regionId: toRegionId ?? null });
  for (const tid of placedTokenIds) {
    if (tid) ARRIVAL_TOKEN_SUPPRESS.set(`${sceneId}:${tid}`, until);
  }
}

export function resolvePartyShipActor() {
  const configured = String(game.settings.get(MODULE_ID, "partyShipActorId") ?? "").trim();
  if (configured) {
    const byId = game.actors.get(configured);
    if (byId) return byId;
    const q = configured.toLowerCase();
    const byName = game.actors.find((a) => a.name.toLowerCase() === q);
    if (byName) return byName;
  }
  return (
    game.actors.find(
      (a) =>
        (a.type === "mage-hand-press-dark-matter.ship" || a.type === "vehicle") &&
        a.hasPlayerOwner
    ) ?? null
  );
}

export function resolvePartyShipTemplateScene() {
  const configured = String(game.settings.get(MODULE_ID, "partyShipSceneId") ?? "").trim();
  if (configured) {
    const byId = game.scenes.get(configured);
    if (byId) return byId;
    const q = configured.toLowerCase();
    const byName = game.scenes.find((s) => s.name.toLowerCase() === q);
    if (byName) return byName;
  }
  return game.scenes.find((s) => s.name.toLowerCase() === "party ship") ?? null;
}

export function resolvePartyPCActors() {
  const folderSetting = String(game.settings.get(MODULE_ID, "partyActorFolder") ?? "PCs").trim();
  let pcs = [];
  if (folderSetting) {
    const q = folderSetting.toLowerCase();
    pcs = game.actors.contents.filter((a) => {
      if (a.type !== "character") return false;
      const fullPath = getFolderPath(a.folder).toLowerCase();
      const leafName = (a.folder?.name ?? "").toLowerCase();
      return fullPath === q || leafName === q;
    });
  }
  if (pcs.length === 0) {
    const fromUsers = game.users.contents
      .filter((u) => !u.isGM && u.character)
      .map((u) => u.character);
    pcs = Array.from(new Map(fromUsers.map((a) => [a.id, a])).values());
  }
  return pcs;
}

export function getSceneSpaceLevel(scene) {
  if (!scene?.levels?.size) return null;
  return (
    scene.levels.find((l) => l.flags?.[MODULE_ID]?.role === "space") ??
    scene.levels.get(scene.initialLevel) ??
    scene.levels.contents[0] ??
    null
  );
}

export function getSceneShipDeckLevel(scene) {
  if (!scene?.levels?.size) return null;
  return (
    scene.levels.find((l) => l.flags?.[MODULE_ID]?.role === "shipDeck") ??
    scene.levels.find((l) => l.name?.toLowerCase() === "ship deck") ??
    null
  );
}

export function getRegionCenter(region) {
  const shape = region?.shapes?.[0];
  if (!shape) {
    return {
      x: Math.round((region.parent?.width ?? 2000) / 2),
      y: Math.round((region.parent?.height ?? 2000) / 2)
    };
  }
  if (shape.type === "ellipse") {
    return { x: Math.round(shape.x), y: Math.round(shape.y) };
  }
  if (shape.type === "polygon" && Array.isArray(shape.points) && shape.points.length >= 2) {
    let sx = 0;
    let sy = 0;
    const count = Math.floor(shape.points.length / 2);
    for (let i = 0; i < count; i++) {
      sx += shape.points[i * 2];
      sy += shape.points[i * 2 + 1];
    }
    return { x: Math.round(sx / count), y: Math.round(sy / count) };
  }
  return {
    x: Math.round((shape.x ?? 0) + (shape.width ?? 100) / 2),
    y: Math.round((shape.y ?? 0) + (shape.height ?? 100) / 2)
  };
}

function tokenSupportsLevelField() {
  const fields = CONFIG.Token?.documentClass?.schema?.fields;
  return Boolean(fields && "level" in fields);
}

function buildTokenLevelFields(level) {
  if (!level) return {};
  const out = {};
  if (tokenSupportsLevelField()) {
    out.level = level.id;
  }
  const bottom = Number(level.elevation?.bottom ?? 0);
  if (Number.isFinite(bottom)) {
    out.elevation = bottom;
  }
  return out;
}

function isTokenOnLevel(tokenDoc, level) {
  if (!level) return true;
  if (tokenSupportsLevelField() && tokenDoc.level) {
    return tokenDoc.level === level.id;
  }
  const elev = Number(tokenDoc.elevation ?? 0);
  const bottom = Number(level.elevation?.bottom ?? 0);
  const top = Number(level.elevation?.top ?? bottom + 20);
  return elev >= bottom && elev < top;
}

function getFormationOffsets(gridSize) {
  const step = Math.round(gridSize * 1.1);
  return [
    [0, 0],
    [-step, 0],
    [step, 0],
    [0, -step],
    [0, step],
    [-step, -step],
    [step, -step],
    [-step, step],
    [step, step]
  ];
}

function isPartyShipToken(tokenDoc) {
  const partyShip = resolvePartyShipActor();
  if (partyShip && tokenDoc.actorId === partyShip.id) return true;
  const actor = tokenDoc.actor;
  if (!actor) return false;
  return (
    (actor.type === "mage-hand-press-dark-matter.ship" || actor.type === "vehicle") &&
    actor.hasPlayerOwner
  );
}

function isPartyPCToken(tokenDoc) {
  const pcs = resolvePartyPCActors();
  if (pcs.some((a) => a.id === tokenDoc.actorId)) return true;
  const actor = tokenDoc.actor;
  return Boolean(actor && actor.type === "character" && actor.hasPlayerOwner);
}

async function ensurePartyShipTokenOnScene(targetScene, { x, y, width, height } = {}) {
  const shipActor = resolvePartyShipActor();
  if (!shipActor) {
    throw new Error(
      "No Party Ship Actor configured! Set 'Party Ship Actor' in Module Settings -> Foundry Mayo MCP Bridge."
    );
  }
  const spaceLevel = getSceneSpaceLevel(targetScene);
  const levelFields = buildTokenLevelFields(spaceLevel);
  const gridSize = targetScene.grid?.size ?? 100;
  const tokW = Number(width ?? shipActor.prototypeToken?.width ?? 1);
  const tokH = Number(height ?? shipActor.prototypeToken?.height ?? 1);
  const pxW = tokW * gridSize;
  const pxH = tokH * gridSize;
  const topLeftX = Math.round(x - pxW / 2);
  const topLeftY = Math.round(y - pxH / 2);

  const existing = targetScene.tokens.find(
    (t) => t.actorId === shipActor.id && isTokenOnLevel(t, spaceLevel)
  );
  if (existing) {
    await existing.update(
      { x: topLeftX, y: topLeftY, width: tokW, height: tokH, hidden: false, ...levelFields },
      { animate: false, teleport: true }
    );
    await sensorApi.syncShipTokenSensors(existing, targetScene);
    return existing;
  }

  const proto = await shipActor.getTokenDocument({
    x: topLeftX,
    y: topLeftY,
    width: tokW,
    height: tokH,
    actorLink: true,
    disposition: 1,
    hidden: false,
    ...levelFields
  });
  const [created] = await targetScene.createEmbeddedDocuments("Token", [proto.toObject()]);
  await sensorApi.syncShipTokenSensors(created, targetScene);
  return created;
}

async function spawnPartyCrewOnScene(targetScene, { x, y, level } = {}) {
  const pcs = resolvePartyPCActors();
  if (pcs.length === 0) {
    throw new Error(
      "No Party PC Actors found! Check 'Party PCs Folder' in Module Settings -> Foundry Mayo MCP Bridge."
    );
  }
  const targetLevel = level ?? getSceneSpaceLevel(targetScene);
  const levelFields = buildTokenLevelFields(targetLevel);
  const gridSize = targetScene.grid?.size ?? 100;
  const offsets = getFormationOffsets(gridSize);
  const toCreate = [];
  const updatedIds = [];

  for (let i = 0; i < pcs.length; i++) {
    const pc = pcs[i];
    const [ox, oy] = offsets[i % offsets.length];
    const tx = Math.round(x + ox - gridSize / 2);
    const ty = Math.round(y + oy - gridSize / 2);
    const existing = targetScene.tokens.find(
      (t) => t.actorId === pc.id && isTokenOnLevel(t, targetLevel)
    );
    if (existing) {
      await existing.update(
        { x: tx, y: ty, hidden: false, ...levelFields },
        { animate: false, teleport: true }
      );
      updatedIds.push(existing.id);
    } else {
      const proto = await pc.getTokenDocument({
        x: tx,
        y: ty,
        actorLink: true,
        disposition: 1,
        hidden: false,
        ...levelFields
      });
      toCreate.push(proto.toObject());
    }
  }

  if (toCreate.length > 0) {
    const created = await targetScene.createEmbeddedDocuments("Token", toCreate);
    updatedIds.push(...created.map((c) => c.id));
  }
  return updatedIds;
}

async function executeTransitAsGM({
  transitMode,
  fromSceneId,
  toSceneId,
  toRegionId,
  triggerTokenId
}) {
  const fromScene = game.scenes.get(fromSceneId);
  const toScene = game.scenes.get(toSceneId);
  if (!fromScene || !toScene) {
    throw new Error("Transit failed: source or destination scene not found.");
  }

  const destRegion = toRegionId ? toScene.regions.get(toRegionId) : null;
  const destCenter = destRegion
    ? getRegionCenter(destRegion)
    : { x: Math.round(toScene.width / 2), y: Math.round(toScene.height / 2) };

  const prevState = foundry.utils.deepClone(game.settings.get(MODULE_ID, "partyShipState") ?? {});

  if (transitMode === "ship-to-crew") {
    // Land on surface: keep ship safely parked in orbit, disembark all Party PCs onto surface Start Area
    const placedTokenIds = [];
    beginArrivalSuppression(toScene.id);
    try {
      const ids = await spawnPartyCrewOnScene(toScene, { x: destCenter.x, y: destCenter.y });
      placedTokenIds.push(...ids);
      await game.settings.set(MODULE_ID, "partyShipState", {
        ...prevState,
        currentSpaceSceneId: fromScene.id,
        dockedOrbitSceneId: fromScene.id,
        dockedSurfaceSceneId: toScene.id
      });
      await toScene.activate();
      broadcastApi.emitSceneArrivalBanner(toScene);
    } finally {
      endArrivalSuppression(toScene.id, toRegionId, placedTokenIds);
    }
    recordSessionEvent("transit.execute", {
      transitMode,
      fromSceneId: fromScene.id,
      fromSceneName: fromScene.name,
      toSceneId: toScene.id,
      toSceneName: toScene.name,
      sceneId: toScene.id,
      sceneName: toScene.name,
      summary: `Transit (${transitMode}): ${fromScene.name} -> ${toScene.name}`
    });
    ui.notifications.info(`Landed at ${toScene.name} — crew disembarked!`);
    return { ok: true, transitMode, toSceneId: toScene.id };
  }

  if (transitMode === "crew-to-ship") {
    // Verify Party Ship actor exists BEFORE deleting surface PC tokens
    const shipActor = resolvePartyShipActor();
    if (!shipActor) {
      throw new Error(
        "No Party Ship Actor configured! Set 'Party Ship Actor' in Module Settings -> Foundry Mayo MCP Bridge."
      );
    }
    // Launch to orbit: remove Party PCs from surface map, place/activate shared Party Ship Token on Orbit Space Level
    const pcs = resolvePartyPCActors();
    const pcActorIds = new Set(pcs.map((p) => p.id));
    const surfacePcTokenIds = fromScene.tokens
      .filter((t) => pcActorIds.has(t.actorId))
      .map((t) => t.id);
    if (surfacePcTokenIds.length > 0) {
      await fromScene.deleteEmbeddedDocuments("Token", surfacePcTokenIds);
    }

    const placedTokenIds = [];
    beginArrivalSuppression(toScene.id);
    try {
      const shipToken = await ensurePartyShipTokenOnScene(toScene, {
        x: destCenter.x,
        y: destCenter.y
      });
      if (shipToken?.id) placedTokenIds.push(shipToken.id);

      await game.settings.set(MODULE_ID, "partyShipState", {
        ...prevState,
        currentSpaceSceneId: toScene.id,
        dockedOrbitSceneId: null,
        dockedSurfaceSceneId: null
      });
      await toScene.activate();
      const spaceLevel = getSceneSpaceLevel(toScene);
      if (spaceLevel && typeof toScene.pullUsers === "function") {
        try {
          await toScene.pullUsers(game.users.contents, { level: spaceLevel.id });
        } catch {
          // scene.activate() already pulls users to initialLevel
        }
      }
      broadcastApi.emitSceneArrivalBanner(toScene);
    } finally {
      endArrivalSuppression(toScene.id, toRegionId, placedTokenIds);
    }
    recordSessionEvent("transit.execute", {
      transitMode,
      fromSceneId: fromScene.id,
      fromSceneName: fromScene.name,
      toSceneId: toScene.id,
      toSceneName: toScene.name,
      sceneId: toScene.id,
      sceneName: toScene.name,
      summary: `Transit (${transitMode}): ${fromScene.name} -> ${toScene.name}`
    });
    ui.notifications.info(`Launched into ${toScene.name}!`);
    return { ok: true, transitMode, toSceneId: toScene.id };
  }

  if (transitMode === "ship-to-ship") {
    // Space-to-space jump (System <-> Planet Orbit): move shared Party Ship Token to destination Space Level
    const triggerToken = triggerTokenId ? fromScene.tokens.get(triggerTokenId) : null;
    const placedTokenIds = [];
    beginArrivalSuppression(toScene.id);
    try {
      const shipToken = await ensurePartyShipTokenOnScene(toScene, {
        x: destCenter.x,
        y: destCenter.y
      });
      if (shipToken?.id) placedTokenIds.push(shipToken.id);
      if (triggerToken && isPartyShipToken(triggerToken) && fromScene.id !== toScene.id) {
        await fromScene.deleteEmbeddedDocuments("Token", [triggerToken.id]);
      }
      await game.settings.set(MODULE_ID, "partyShipState", {
        ...prevState,
        currentSpaceSceneId: toScene.id,
        dockedOrbitSceneId: null,
        dockedSurfaceSceneId: null
      });
      await toScene.activate();
      broadcastApi.emitSceneArrivalBanner(toScene);
    } finally {
      endArrivalSuppression(toScene.id, toRegionId, placedTokenIds);
    }
    recordSessionEvent("transit.execute", {
      transitMode,
      fromSceneId: fromScene.id,
      fromSceneName: fromScene.name,
      toSceneId: toScene.id,
      toSceneName: toScene.name,
      sceneId: toScene.id,
      sceneName: toScene.name,
      summary: `Transit (${transitMode}): ${fromScene.name} -> ${toScene.name}`
    });
    ui.notifications.info(`Entered ${toScene.name}!`);
    return { ok: true, transitMode, toSceneId: toScene.id };
  }

  throw new Error(`Unsupported transitMode: "${transitMode}"`);
}

async function promptConfirm(title, message, confirmLabel) {
  const DialogV2 = foundry?.applications?.api?.DialogV2;
  if (DialogV2?.confirm) {
    return await DialogV2.confirm({
      window: { title },
      content: `<p>${message}</p>`,
      yes: { label: confirmLabel, icon: "fa-solid fa-rocket" },
      no: { label: "Stay Here", icon: "fa-solid fa-xmark" },
      rejectClose: false,
      modal: false
    });
  }
  return await Dialog.confirm({
    title,
    content: `<p>${message}</p>`
  });
}

export const transitApi = {
  resolvePartyShipActor,
  resolvePartyShipTemplateScene,
  resolvePartyPCActors,
  getSceneSpaceLevel,
  getSceneShipDeckLevel,
  executeTransitAsGM,
  _resetStateForTests: _resetTransitStateForTests,

  /**
   * Called by Region ExecuteScript behaviors on Smart Ship <-> Crew Transit Regions.
   */
  async handleRegionEnter({ scene, region, event }) {
    try {
      if (!event?.user?.isSelf) return;
      const tokenDoc = event?.data?.token;
      if (!tokenDoc) return;

      const cfg = region?.flags?.[MODULE_ID]?.transit;
      if (!cfg?.mode || !cfg?.toSceneId) return;

      const { mode, toSceneId, toRegionId, choice = true, label } = cfg;

      // Only react to matching token category (Ship Token in space, PC Token on surface)
      if ((mode === "ship-to-crew" || mode === "ship-to-ship") && !isPartyShipToken(tokenDoc)) {
        return;
      }
      if (mode === "crew-to-ship" && !isPartyPCToken(tokenDoc)) {
        return;
      }

      const now = Date.now();
      const regionKey = `${scene.id}:${region.id}`;
      const tokenKey = `${scene.id}:${tokenDoc.id}`;

      // Suppress arrival triggers (during/immediately after spawn) and duplicate concurrent prompts
      if ((IN_FLIGHT_ARRIVAL_SCENES.get(scene.id) ?? 0) > 0) return;
      const suppressedScene = SUPPRESSED_ARRIVAL_SCENES.get(scene.id);
      if (suppressedScene && now < suppressedScene.until && (!suppressedScene.regionId || suppressedScene.regionId === region.id)) {
        return;
      }
      const tokenSuppressUntil = ARRIVAL_TOKEN_SUPPRESS.get(tokenKey) ?? 0;
      if (now < tokenSuppressUntil) return;
      if (ACTIVE_PROMPTS.has(regionKey)) return;
      if (now < (POST_CONFIRM_DEBOUNCE.get(regionKey) ?? 0)) return;

      const targetScene = game.scenes.get(toSceneId);
      const destName = label || targetScene?.name || "Destination";

      ACTIVE_PROMPTS.add(regionKey);
      try {
        if (choice) {
          const titles = {
            "ship-to-crew": ["Land & Disembark Crew", `Land at <strong>${destName}</strong> and disembark the party crew?`, "Land & Disembark"],
            "crew-to-ship": ["Board Ship & Launch", `Board your ship and launch into <strong>${destName}</strong>?`, "Launch to Orbit"],
            "ship-to-ship": ["Chart Course", `Fly your ship into <strong>${destName}</strong>?`, "Engage Thrusters"]
          };
          const [title, msg, btn] = titles[mode] ?? ["Transit", `Travel to <strong>${destName}</strong>?`, "Confirm"];
          const ok = await promptConfirm(title, msg, btn);
          if (!ok) return;
        }

        POST_CONFIRM_DEBOUNCE.set(regionKey, Date.now() + POST_CONFIRM_MS);

        const payload = {
          transitMode: mode,
          fromSceneId: scene.id,
          toSceneId,
          toRegionId,
          triggerTokenId: tokenDoc.id
        };

        if (game.user.isGM) {
          await executeTransitAsGM(payload);
        } else {
          const activeGM = game.users.activeGM;
          if (!activeGM) {
            ui.notifications.warn("A GM must be connected to complete scene transit.");
            return;
          }
          game.socket.emit(SOCKET_CHANNEL, { type: "transit.execute", payload });
          ui.notifications.info(`Requesting transit to ${destName}...`);
        }
      } finally {
        ACTIVE_PROMPTS.delete(regionKey);
      }
    } catch (err) {
      console.error("[foundry-mayo-mcp] Transit error:", err);
      ui.notifications.error(`Ship transit failed: ${err?.message ?? err}`);
    }
  },

  /**
   * 1-click per-user toggle between the single persistent 'Party Ship' interior scene
   * and the active Space/Orbit scene (where the shared Party Ship Token is parked).
   * Falls back to Multi-Level switching if the current scene explicitly has a 'Ship Deck' level.
   */
  async togglePartyShip() {
    const currentScene = canvas?.scene ?? game.scenes.viewed;
    if (!currentScene) {
      ui.notifications.warn("No active scene viewed.");
      return;
    }

    const partyShipScene = resolvePartyShipTemplateScene();

    // If the current scene explicitly has a multi-level Ship Deck AND isn't the dedicated Party Ship scene, support level toggle too
    const spaceLevel = getSceneSpaceLevel(currentScene);
    const shipLevel = getSceneShipDeckLevel(currentScene);
    if (spaceLevel && shipLevel && currentScene.id !== partyShipScene?.id) {
      const currentLevelId = canvas?.level?.id ?? game.user?.viewedLevel ?? spaceLevel.id;
      const goingToDeck = currentLevelId !== shipLevel.id;
      const targetLevel = goingToDeck ? shipLevel : spaceLevel;
      if (typeof currentScene.view === "function") {
        await currentScene.view({ level: targetLevel.id });
      }
      ui.notifications.info(
        goingToDeck ? `Switched view → ${shipLevel.name} (Interior RP)` : `Switched view → ${spaceLevel.name} (Ship Vision)`
      );
      return;
    }

    if (!partyShipScene) {
      ui.notifications.warn(
        "No Party Ship scene configured! Set 'Party Ship Interior Scene' in Module Settings -> Foundry Mayo MCP Bridge."
      );
      return;
    }

    const selectAndPan = (sceneDoc, preferShip) => {
      const targetTokenDoc = preferShip
        ? sceneDoc.tokens.find((t) => isPartyShipToken(t))
        : sceneDoc.tokens.find((t) => t.actorId === game.user.character?.id) ??
          sceneDoc.tokens.find((t) => t.isOwner && isPartyPCToken(t)) ??
          sceneDoc.tokens.find((t) => isPartyPCToken(t));
      if (targetTokenDoc?.object) {
        canvas.tokens?.releaseAll();
        targetTokenDoc.object.control({ releaseOthers: true });
        const center = targetTokenDoc.object.center;
        if (center) canvas.animatePan({ x: center.x, y: center.y, duration: 250 });
      }
    };

    // Case 1: Currently on Party Ship -> return to active Space/Orbit scene (or last visited scene)
    if (currentScene.id === partyShipScene.id) {
      const state = game.settings.get(MODULE_ID, "partyShipState") ?? {};
      const lastClientSceneId = globalThis.__foundryMayoLastNonShipSceneId;
      const activeScene = game.scenes.active;
      const shipActor = resolvePartyShipActor();

      // Prefer: active scene (always viewable by players!), then client's last scene, then saved space scene, then wherever the ship token currently is
      const candidates = [
        activeScene && activeScene.id !== partyShipScene.id ? activeScene : null,
        lastClientSceneId && lastClientSceneId !== partyShipScene.id ? game.scenes.get(lastClientSceneId) : null,
        state.currentSpaceSceneId && state.currentSpaceSceneId !== partyShipScene.id
          ? game.scenes.get(state.currentSpaceSceneId)
          : null,
        shipActor
          ? game.scenes.find((s) => s.id !== partyShipScene.id && s.tokens.some((t) => t.actorId === shipActor.id))
          : null
      ].filter(Boolean);

      const targetScene = candidates.find((s) => game.user.isGM || s.active || s.navigation || s.testUserPermission?.(game.user, "OBSERVER")) ?? candidates[0];
      if (!targetScene) {
        ui.notifications.info("No active Space or Planet scene found to return to.");
        return;
      }

      Hooks.once("canvasReady", (c) => {
        if (c?.scene?.id === targetScene.id) {
          const hasShip = targetScene.tokens.some((t) => isPartyShipToken(t));
          selectAndPan(targetScene, hasShip);
        }
      });
      await targetScene.view();
      ui.notifications.info(`Returned view → ${targetScene.name}`);
      return;
    }

    // Case 2: Currently on Space/Orbit/Surface -> view the persistent Party Ship scene locally!
    globalThis.__foundryMayoLastNonShipSceneId = currentScene.id;
    Hooks.once("canvasReady", (c) => {
      if (c?.scene?.id === partyShipScene.id) {
        selectAndPan(partyShipScene, false);
      }
    });
    await partyShipScene.view();
    ui.notifications.info(`Viewing ${partyShipScene.name} (Interior RP)`);
  },

  async toggleSpaceShipDeck() {
    return await transitApi.togglePartyShip();
  },

  registerSocketListener() {
    game.socket.on(SOCKET_CHANNEL, async (msg) => {
      if (!msg || msg.type !== "transit.execute") return;
      // Only the single active GM executes scene/token mutations
      if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) return;
      try {
        await executeTransitAsGM(msg.payload);
      } catch (err) {
        console.error("[foundry-mayo-mcp] GM socket transit execution failed:", err);
        ui.notifications.error(`Ship transit failed: ${err?.message ?? err}`);
      }
    });
  }
};
