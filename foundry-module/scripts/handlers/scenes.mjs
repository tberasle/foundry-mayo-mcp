import {
  getFolderPath,
  getSceneImageRect,
  mcpGeneratedFlags,
  resolveOrCreateFolder,
  resolveScene,
  resolveSceneCoordinates
} from "../utils.mjs";

function getSceneBackground(scene) {
  if (scene.levels?.size) {
    const level = scene.levels.get(scene.initialLevel) ?? scene.levels.contents[0];
    return level?.background?.src ?? null;
  }
  return scene.background?.src ?? null;
}

function getSceneFogState(scene) {
  if (scene.fog && "mode" in scene.fog) {
    return scene.fog.mode;
  }
  return scene.fog?.exploration ?? null;
}

export const sceneHandlers = {
  "scenes.list": async ({ folderPath } = {}) => {
    let scenes = game.scenes.contents;
    if (folderPath) {
      const q = folderPath.toLowerCase();
      scenes = scenes.filter((s) => getFolderPath(s.folder).toLowerCase().includes(q));
    }
    return scenes.map((s) => ({
      id: s.id,
      name: s.name,
      active: s.active,
      navigation: s.navigation,
      width: s.width,
      height: s.height,
      gridSize: s.grid?.size ?? null,
      background: getSceneBackground(s),
      folder: s.folder ? getFolderPath(s.folder) : null,
      folderId: s.folder?.id ?? null,
      tokenCount: s.tokens.size,
      noteCount: s.notes.size,
      wallCount: s.walls.size,
      lightCount: s.lights.size,
      soundCount: s.sounds?.size ?? 0,
      weather: s.weather || "",
      playlist: s.playlist?.id ?? (typeof s.playlist === "string" ? s.playlist : null),
      playlistSound: s.playlistSound?.id ?? (typeof s.playlistSound === "string" ? s.playlistSound : null)
    }));
  },

  "scenes.get": async ({ sceneId } = {}) => {
    const s = resolveScene(sceneId);
    const rect = getSceneImageRect(s);
    return {
      id: s.id,
      uuid: s.uuid,
      name: s.name,
      active: s.active,
      navigation: s.navigation,
      navName: s.navName,
      background: getSceneBackground(s),
      levels: s.levels?.contents?.map((l) => ({
        id: l.id,
        name: l.name,
        background: l.background?.src ?? null,
        elevation: l.elevation ? foundry.utils.deepClone(l.elevation) : null
      })),
      width: s.width,
      height: s.height,
      padding: s.padding,
      imageRect: rect,
      grid: foundry.utils.deepClone(s.grid ?? {}),
      environment: s.environment ? foundry.utils.deepClone(s.environment) : undefined,
      weather: s.weather || "",
      playlist: s.playlist?.id ?? (typeof s.playlist === "string" ? s.playlist : null),
      playlistSound: s.playlistSound?.id ?? (typeof s.playlistSound === "string" ? s.playlistSound : null),
      tokenVision: s.tokenVision,
      fogMode: getSceneFogState(s),
      folder: s.folder ? getFolderPath(s.folder) : null,
      tokens: s.tokens.map((t) => ({
        id: t.id,
        name: t.name,
        actorId: t.actorId,
        x: t.x,
        y: t.y,
        width: t.width,
        height: t.height,
        hidden: t.hidden
      })),
      notes: s.notes.map((n) => ({
        id: n.id,
        text: n.text || n.label || "",
        entryId: n.entryId,
        pageId: n.pageId,
        x: n.x,
        y: n.y,
        global: n.global
      })),
      wallCount: s.walls.size,
      lightCount: s.lights.size,
      soundCount: s.sounds?.size ?? 0,
      sounds: (s.sounds?.contents ?? []).map((snd) => ({
        id: snd.id,
        path: snd.path,
        x: snd.x,
        y: snd.y,
        radius: snd.radius,
        volume: snd.volume,
        walls: snd.walls,
        easing: snd.easing,
        repeat: snd.repeat,
        hidden: snd.hidden
      }))
    };
  },

  "scenes.create": async ({
    name,
    background,
    width,
    height,
    gridSize = 100,
    gridType = 1,
    gridDistance = 5,
    gridUnits = "ft",
    padding = 0.25,
    navigation = true,
    activate = false,
    tokenVision = true,
    fogExploration = true,
    darkness,
    globalLight,
    weather,
    playlistId,
    playlistSoundId,
    folderPath,
    templateScene,
    walls,
    lights,
    batch,
    source,
    extraData
  } = {}) => {
    if (!name) throw new Error("name is required");

    let baseData = {};
    if (templateScene) {
      const tpl = resolveScene(templateScene);
      baseData = tpl.toObject();
      delete baseData._id;
      delete baseData.tokens;
      delete baseData.notes;
      delete baseData.walls;
      delete baseData.lights;
      delete baseData.tiles;
      delete baseData.drawings;
      delete baseData.sounds;
      delete baseData.templates;
      delete baseData.regions;
      baseData.active = false;
    }

    let folderId = baseData.folder ?? null;
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, "Scene", { createMissing: true });
      folderId = folder?.id ?? null;
    }

    const isV14Levels = Boolean(CONFIG.Level?.documentClass || Number(game.version?.split(".")[0]) >= 14);
    const fogConfig = isV14Levels
      ? { mode: fogExploration ? (CONST.SCENE_FOG_MODES?.EXPLORED ?? 1) : 0 }
      : { exploration: fogExploration };

    const sceneData = foundry.utils.mergeObject(
      baseData,
      {
        name,
        folder: folderId,
        navigation,
        padding,
        tokenVision,
        ...(!isV14Levels && background ? { background: { src: background } } : {}),
        ...(width ? { width: Math.round(width) } : {}),
        ...(height ? { height: Math.round(height) } : {}),
        grid: {
          type: gridType,
          size: Math.round(gridSize),
          distance: gridDistance,
          units: gridUnits
        },
        fog: fogConfig,
        ...(darkness !== undefined || globalLight !== undefined
          ? {
              environment: {
                ...(darkness !== undefined ? { darknessLevel: Number(darkness) } : {}),
                ...(globalLight !== undefined
                  ? { globalLight: { enabled: Boolean(globalLight), bright: Boolean(globalLight) } }
                  : {})
              }
            }
          : {}),
        ...(weather !== undefined ? { weather: String(weather) } : {}),
        ...(playlistId !== undefined ? { playlist: playlistId || null } : {}),
        ...(playlistSoundId !== undefined ? { playlistSound: playlistSoundId || null } : {}),
        flags: mcpGeneratedFlags({ batch, source: source ?? "scene" }),
        ...(extraData && typeof extraData === "object" ? extraData : {})
      },
      { inplace: false }
    );

    const scene = await Scene.create(sceneData);

    // Foundry VTT v14 stores scene background on embedded Level documents
    if (background && scene.levels?.size) {
      const targetLevel = scene.levels.get(scene.initialLevel) ?? scene.levels.contents[0];
      if (targetLevel && !targetLevel.background?.src) {
        await targetLevel.update({ "background.src": background });
      }
    }

    // Optional walls & lights (e.g., from dd2vtt import)
    const rect = getSceneImageRect(scene);
    let wallsCreated = 0;
    let lightsCreated = 0;

    if (Array.isArray(walls) && walls.length > 0) {
      const wallDocs = walls.map((w) => {
        if (w.relativeToImage) {
          return {
            ...w,
            relativeToImage: undefined,
            c: [
              Math.round(rect.sceneX + w.c[0]),
              Math.round(rect.sceneY + w.c[1]),
              Math.round(rect.sceneX + w.c[2]),
              Math.round(rect.sceneY + w.c[3])
            ]
          };
        }
        return w;
      });
      const createdWalls = await scene.createEmbeddedDocuments("Wall", wallDocs);
      wallsCreated = createdWalls.length;
    }

    if (Array.isArray(lights) && lights.length > 0) {
      const lightDocs = lights.map((l) => {
        if (l.relativeToImage) {
          return {
            ...l,
            relativeToImage: undefined,
            x: Math.round(rect.sceneX + l.x),
            y: Math.round(rect.sceneY + l.y)
          };
        }
        return l;
      });
      const createdLights = await scene.createEmbeddedDocuments("AmbientLight", lightDocs);
      lightsCreated = createdLights.length;
    }

    if (activate) {
      await scene.activate();
    }

    return {
      id: scene.id,
      uuid: scene.uuid,
      name: scene.name,
      background: getSceneBackground(scene),
      width: scene.width,
      height: scene.height,
      gridSize: scene.grid?.size ?? null,
      imageRect: getSceneImageRect(scene),
      folder: scene.folder ? getFolderPath(scene.folder) : null,
      active: scene.active,
      wallsCreated,
      lightsCreated
    };
  },

  "scenes.update": async ({ sceneId, updates, folderPath } = {}) => {
    const scene = resolveScene(sceneId);
    const payload = foundry.utils.deepClone(updates ?? {});
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, "Scene", { createMissing: true });
      payload.folder = folder?.id ?? null;
    }
    // Foundry VTT v14: route background updates to the scene's Level document without touching deprecated Scene#background
    const newBg = payload?.background?.src ?? payload?.["background.src"];
    if (newBg !== undefined && scene.levels?.size) {
      delete payload.background;
      delete payload["background.src"];
      const targetLevel = scene.levels.get(scene.initialLevel) ?? scene.levels.contents[0];
      if (targetLevel) {
        await targetLevel.update({ "background.src": newBg });
      }
    }
    if (Object.keys(payload).length > 0) {
      await scene.update(payload);
    }

    return {
      id: scene.id,
      name: scene.name,
      width: scene.width,
      height: scene.height,
      background: getSceneBackground(scene)
    };
  },

  "scenes.delete": async ({ sceneId } = {}) => {
    const scene = resolveScene(sceneId);
    const name = scene.name;
    const id = scene.id;
    await scene.delete();
    return { deleted: true, id, name };
  },

  "scenes.activate": async ({ sceneId, viewOnly = false } = {}) => {
    const scene = resolveScene(sceneId);
    if (viewOnly) {
      await scene.view();
    } else {
      await scene.activate();
    }
    return { id: scene.id, name: scene.name, active: scene.active };
  },

  "scenes.walls_lights": async ({ sceneId, operation, walls, lights, wallId, doorState, ids } = {}) => {
    const scene = resolveScene(sceneId);
    switch (operation) {
      case "list":
        return {
          sceneId: scene.id,
          walls: scene.walls.map((w) => ({
            id: w.id,
            c: w.c,
            door: w.door,
            ds: w.ds,
            move: w.move,
            sight: w.sight,
            light: w.light
          })),
          lights: scene.lights.map((l) => ({
            id: l.id,
            x: l.x,
            y: l.y,
            bright: l.config?.bright,
            dim: l.config?.dim,
            color: l.config?.color
          }))
        };
      case "addWalls": {
        const docs = (walls ?? []).map((w) => {
          if (w.coordMode === "normalized" || w.coordMode === "grid") {
            const p1 = resolveSceneCoordinates(scene, { x: w.x1, y: w.y1, coordMode: w.coordMode });
            const p2 = resolveSceneCoordinates(scene, { x: w.x2, y: w.y2, coordMode: w.coordMode });
            return {
              c: [p1.x, p1.y, p2.x, p2.y],
              door: w.door ?? 0,
              ds: w.ds ?? 0,
              move: w.move ?? 20,
              sight: w.sight ?? 20,
              light: w.light ?? 20,
              sound: w.sound ?? 20
            };
          }
          return w;
        });
        const created = await scene.createEmbeddedDocuments("Wall", docs);
        return { createdIds: created.map((c) => c.id), count: created.length };
      }
      case "addLights": {
        const docs = (lights ?? []).map((l) => {
          const pos = resolveSceneCoordinates(scene, {
            x: l.x,
            y: l.y,
            coordMode: l.coordMode ?? "normalized"
          });
          return {
            x: pos.x,
            y: pos.y,
            config: {
              dim: l.dim ?? 30,
              bright: l.bright ?? 15,
              color: l.color ?? null,
              alpha: l.alpha ?? 0.5
            }
          };
        });
        const created = await scene.createEmbeddedDocuments("AmbientLight", docs);
        return { createdIds: created.map((c) => c.id), count: created.length };
      }
      case "setDoorState": {
        const wall = scene.walls.get(wallId);
        if (!wall) throw new Error(`Wall "${wallId}" not found on scene "${scene.name}"`);
        await wall.update({ ds: Number(doorState) });
        return { wallId: wall.id, ds: wall.ds };
      }
      case "deleteWalls": {
        const deleted = await scene.deleteEmbeddedDocuments("Wall", ids ?? []);
        return { deletedCount: deleted.length };
      }
      case "deleteLights": {
        const deleted = await scene.deleteEmbeddedDocuments("AmbientLight", ids ?? []);
        return { deletedCount: deleted.length };
      }
      default:
        throw new Error(`Unsupported walls_lights operation: "${operation}"`);
    }
  },

  "scenes.sounds": async ({
    sceneId,
    operation,
    sounds,
    soundId,
    updates,
    ids,
    onlyGenerated = false,
    batch,
    source
  } = {}) => {
    const scene = resolveScene(sceneId);
    const mapSound = (snd) => ({
      id: snd.id,
      path: snd.path,
      x: snd.x,
      y: snd.y,
      radius: snd.radius,
      volume: snd.volume,
      walls: snd.walls,
      easing: snd.easing,
      repeat: snd.repeat,
      hidden: snd.hidden,
      darkness: snd.darkness ? foundry.utils.deepClone(snd.darkness) : undefined,
      mcpGenerated: Boolean(snd.flags?.["foundry-mayo-mcp"]?.generated),
      batch: snd.flags?.["foundry-mayo-mcp"]?.batch ?? null
    });

    switch (operation) {
      case "list":
        return {
          sceneId: scene.id,
          sceneName: scene.name,
          count: scene.sounds.size,
          sounds: scene.sounds.map(mapSound)
        };

      case "addSounds": {
        const docs = (sounds ?? []).map((s) => {
          if (!s.path) {
            throw new Error("Each sound requires a 'path' to an audio file in Foundry Data/.");
          }
          const pos = resolveSceneCoordinates(scene, {
            x: s.x,
            y: s.y,
            coordMode: s.coordMode ?? "normalized"
          });
          return {
            path: String(s.path),
            x: pos.x,
            y: pos.y,
            radius: Number(s.radius ?? 40),
            volume: Math.min(Math.max(Number(s.volume ?? 0.25), 0), 1),
            walls: s.walls !== undefined ? Boolean(s.walls) : true,
            easing: s.easing !== undefined ? Boolean(s.easing) : true,
            repeat: s.repeat !== undefined ? Boolean(s.repeat) : true,
            hidden: Boolean(s.hidden ?? false),
            ...(s.darkness && typeof s.darkness === "object" ? { darkness: s.darkness } : {}),
            ...(s.effects && typeof s.effects === "object" ? { effects: s.effects } : {}),
            flags: mcpGeneratedFlags({ batch: s.batch ?? batch, source: s.source ?? source ?? "ambient-sound" })
          };
        });
        const created = await scene.createEmbeddedDocuments("AmbientSound", docs);
        return {
          sceneId: scene.id,
          sceneName: scene.name,
          createdIds: created.map((c) => c.id),
          count: created.length,
          sounds: created.map(mapSound)
        };
      }

      case "updateSound": {
        const snd = scene.sounds.get(soundId);
        if (!snd) throw new Error(`AmbientSound "${soundId}" not found on scene "${scene.name}"`);
        const payload = foundry.utils.deepClone(updates ?? {});
        if (payload.x !== undefined || payload.y !== undefined) {
          const pos = resolveSceneCoordinates(scene, {
            x: payload.x ?? snd.x,
            y: payload.y ?? snd.y,
            coordMode: payload.coordMode ?? "pixel"
          });
          payload.x = pos.x;
          payload.y = pos.y;
          delete payload.coordMode;
        }
        await snd.update(payload);
        return { sceneId: scene.id, sound: mapSound(snd) };
      }

      case "deleteSounds": {
        let targetIds = Array.isArray(ids) && ids.length > 0 ? ids : [];
        if (targetIds.length === 0 && onlyGenerated) {
          targetIds = scene.sounds.contents
            .filter((snd) => snd.flags?.["foundry-mayo-mcp"]?.generated === true && (!batch || String(snd.flags?.["foundry-mayo-mcp"]?.batch ?? "") === String(batch)))
            .map((snd) => snd.id);
        }
        if (targetIds.length === 0) {
          return { sceneId: scene.id, deletedCount: 0, deletedIds: [] };
        }
        const deleted = await scene.deleteEmbeddedDocuments("AmbientSound", targetIds);
        return { sceneId: scene.id, deletedCount: deleted.length, deletedIds: deleted.map((d) => d.id) };
      }

      default:
        throw new Error(`Unsupported sounds operation: "${operation}"`);
    }
  }
};
