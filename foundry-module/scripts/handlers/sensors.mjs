import { MODULE_ID, resolveScene } from "../utils.mjs";
import { sensorApi } from "../sensor-engine.mjs";

function resolveActorByIdOrName(idOrName) {
  if (!idOrName) throw new Error("actorId is required.");
  const byId = game.actors.get(idOrName);
  if (byId) return byId;
  const q = String(idOrName).toLowerCase();
  const byName = game.actors.find((a) => a.name.toLowerCase() === q);
  if (!byName) throw new Error(`Actor not found: "${idOrName}"`);
  return byName;
}

export const sensorHandlers = {
  "sensors.configure_ship": async ({
    actorId,
    tier,
    mode,
    status,
    ranges,
    scanBonus,
    contactMultiplier,
    activeMultiplier,
    coneMultiplier,
    enabled = true,
    syncTokens = true
  } = {}) => {
    const actor = resolveActorByIdOrName(actorId);
    const prev = foundry.utils.deepClone(actor.flags?.[MODULE_ID]?.sensors ?? {});
    const next = {
      ...prev,
      enabled: Boolean(enabled),
      ...(tier !== undefined ? { tier: String(tier) } : {}),
      ...(mode !== undefined ? { mode: mode === "silent" ? "silent" : "passive" } : {}),
      ...(status !== undefined ? { status: String(status) } : {}),
      ...(scanBonus !== undefined ? { scanBonus: Number(scanBonus) } : {}),
      ...(contactMultiplier !== undefined ? { contactMultiplier: Number(contactMultiplier) } : {}),
      ...(activeMultiplier !== undefined ? { activeMultiplier: Number(activeMultiplier) } : {}),
      ...(coneMultiplier !== undefined ? { coneMultiplier: Number(coneMultiplier) } : {}),
      ...(ranges && typeof ranges === "object"
        ? { ranges: { ...(prev.ranges ?? {}), ...ranges } }
        : {})
    };

    await actor.update({
      [`flags.${MODULE_ID}.sensors`]: next,
      "prototypeToken.sight.enabled": true
    });

    let syncedTokens = 0;
    if (syncTokens) {
      const seen = new Set();
      for (const scene of [game.scenes.active, globalThis.canvas?.scene].filter(Boolean)) {
        if (seen.has(scene.id)) continue;
        seen.add(scene.id);
        syncedTokens += await sensorApi.syncSceneShipTokens(scene);
      }
    }

    return {
      actorId: actor.id,
      actorName: actor.name,
      sensors: next,
      profile: sensorApi.resolveShipSensorProfile(actor),
      syncedTokens
    };
  },

  "sensors.configure_scene": async ({
    sceneId,
    allSpaceScenes = false,
    excludeNames = [],
    enabled = true,
    scale,
    interference = 1,
    starmapUnlocked,
    starmapOverlaySrc,
    resetFog = false,
    syncTokens = true
  } = {}) => {
    if (allSpaceScenes) {
      const scenes = await sensorApi.enableSpaceVisionForAllSpaceScenes({
        excludeNames,
        syncTokens
      });
      return { allSpaceScenes: true, count: scenes.length, scenes };
    }
    const scene = resolveScene(sceneId);
    return await sensorApi.configureSpaceSceneVision(scene, {
      enabled,
      scale,
      interference,
      starmapUnlocked,
      starmapOverlaySrc,
      resetFog,
      syncTokens
    });
  },

  "sensors.reveal_starmap": async ({
    sceneId,
    unlocked = true,
    overlaySrc,
    announce = true,
    resetFog = false
  } = {}) => {
    const scene = resolveScene(sceneId);
    return await sensorApi.setStarmapUnlocked(scene, Boolean(unlocked), {
      overlaySrc,
      announce,
      resetFog
    });
  },

  "sensors.tag_contact": async ({
    sceneId,
    tokenIds,
    tokenId,
    stealthDC = 14,
    category = "hazard",
    label,
    autoRevealFactor = 0.35,
    hidden = true
  } = {}) => {
    const scene = resolveScene(sceneId);
    const ids = Array.isArray(tokenIds) ? tokenIds : [tokenId].filter(Boolean);
    if (ids.length === 0) throw new Error("Provide tokenId or tokenIds.");
    const results = [];
    for (const id of ids) {
      const tok = scene.tokens.get(id);
      if (!tok) throw new Error(`Token "${id}" not found on scene "${scene.name}".`);
      results.push(
        await sensorApi.tagStealthContact(tok, {
          stealthDC,
          category,
          label,
          autoRevealFactor,
          hidden
        })
      );
    }
    return { sceneId: scene.id, sceneName: scene.name, contacts: results };
  },

  "sensors.sweep": async (params = {}) => {
    return await sensorApi.performSensorSweep(params);
  },

  "sensors.reset_fog": async (params = {}) => {
    return await sensorApi.resetSpaceFog(params);
  },

  "sensors.stagger_npc_ships": async (params = {}) => {
    return await sensorApi.staggerNpcShipRotations(params);
  },

  "sensors.status": async ({ actorId, sceneId } = {}) => {
    const actor = actorId ? resolveActorByIdOrName(actorId) : null;
    const scene = sceneId ? resolveScene(sceneId) : (globalThis.canvas?.scene ?? game.scenes.active ?? null);
    return {
      actor: actor ? { id: actor.id, name: actor.name, profile: sensorApi.resolveShipSensorProfile(actor) } : null,
      scene: scene
        ? {
            id: scene.id,
            name: scene.name,
            scale: sensorApi.detectSpaceSceneScale(scene),
            spaceVision: scene.flags?.[MODULE_ID]?.spaceVision ?? null
          }
        : null,
      effectiveRanges: actor && scene ? sensorApi.computeEffectiveRanges(actor, scene) : null
    };
  }
};
