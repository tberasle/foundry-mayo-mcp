import {
  getFolderPath,
  getSceneImageRect,
  mcpGeneratedFlags,
  MODULE_ID,
  resolveOrCreateFolder,
  resolveScene,
  resolveSceneCoordinates
} from "../utils.mjs";
import { expandLightInputs, expandWallInputs } from "../formatters.mjs";
import { normalizeArrivalBanner } from "../broadcast-engine.mjs";

function resolveSceneInitialView(scene, initial) {
  if (!initial || typeof initial !== "object") return null;
  const hasXY = initial.x !== undefined && initial.x !== null && initial.y !== undefined && initial.y !== null;
  let x = null;
  let y = null;
  if (hasXY) {
    const rawX = Number(initial.x);
    const rawY = Number(initial.y);
    const mode =
      initial.coordMode ??
      (rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1 ? "normalized" : "pixel");
    const pos = resolveSceneCoordinates(scene, { x: rawX, y: rawY, coordMode: mode });
    x = pos.x;
    y = pos.y;
  }
  const rawScale = initial.scale !== undefined && initial.scale !== null ? Number(initial.scale) : null;
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? Math.min(Math.max(rawScale, 0.15), 3) : null;
  if (x === null && y === null && scale === null) return null;
  return { x, y, scale };
}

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

function attachInitialLevels(scene, docClass, doc) {
  if (!doc || typeof doc !== "object" || doc.levels !== undefined) return doc;
  const supportsLevels = Boolean(docClass?.schema?.fields && "levels" in docClass.schema.fields);
  if (supportsLevels && scene?.levels?.size && scene.initialLevel) {
    return { ...doc, levels: [scene.initialLevel] };
  }
  return doc;
}

export const sceneHandlers = {
  "scenes.list": async ({ folderPath, query, limit, compact = false } = {}) => {
    let scenes = game.scenes.contents;
    if (folderPath) {
      const q = folderPath.toLowerCase();
      scenes = scenes.filter((s) => getFolderPath(s.folder).toLowerCase().includes(q));
    }
    if (query) {
      const q = String(query).toLowerCase();
      scenes = scenes.filter((s) => String(s.name ?? "").toLowerCase().includes(q));
    }
    if (limit !== undefined && limit !== null) {
      scenes = scenes.slice(0, Math.min(Math.max(Number(limit) || 100, 1), 500));
    }
    return scenes.map((s) => {
      const base = {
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
        soundCount: s.sounds?.size ?? 0
      };
      const weather = s.weather || "";
      const playlist = s.playlist?.id ?? (typeof s.playlist === "string" ? s.playlist : null);
      const playlistSound = s.playlistSound?.id ?? (typeof s.playlistSound === "string" ? s.playlistSound : null);
      const journal = s.journal?.id ?? (typeof s.journal === "string" ? s.journal : null);
      const journalEntryPage = s.journalEntryPage ?? null;
      if (compact) {
        if (weather) base.weather = weather;
        if (playlist) base.playlist = playlist;
        if (playlistSound) base.playlistSound = playlistSound;
        if (journal) base.journal = journal;
        if (journalEntryPage) base.journalEntryPage = journalEntryPage;
        return base;
      }
      return { ...base, weather, playlist, playlistSound, journal, journalEntryPage };
    });
  },

  "scenes.get": async ({ sceneId, view = "full", include } = {}) => {
    const s = resolveScene(sceneId);
    const rect = getSceneImageRect(s);
    const includeSet = Array.isArray(include)
      ? new Set(include.map((x) => String(x).toLowerCase()))
      : null;
    const isSummary = view === "summary";
    const want = (section) => (includeSet ? includeSet.has(section) : !isSummary);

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
      ...(want("environment") ? { environment: s.environment ? foundry.utils.deepClone(s.environment) : undefined } : {}),
      weather: s.weather || "",
      playlist: s.playlist?.id ?? (typeof s.playlist === "string" ? s.playlist : null),
      playlistSound: s.playlistSound?.id ?? (typeof s.playlistSound === "string" ? s.playlistSound : null),
      journal: s.journal?.id ?? (typeof s.journal === "string" ? s.journal : null),
      journalEntryPage: s.journalEntryPage ?? null,
      tokenVision: s.tokenVision,
      fogMode: getSceneFogState(s),
      fog: {
        mode: getSceneFogState(s),
        overlay: s.fog?.overlay ?? null,
        colors: s.fog?.colors ? foundry.utils.deepClone(s.fog.colors) : null
      },
      spaceVision: s.flags?.[MODULE_ID]?.spaceVision ? foundry.utils.deepClone(s.flags[MODULE_ID].spaceVision) : null,
      ...(s.flags?.[MODULE_ID]?.arrivalBanner
        ? { arrivalBanner: foundry.utils.deepClone(s.flags[MODULE_ID].arrivalBanner) }
        : {}),
      ...(s.initial ? { initial: foundry.utils.deepClone(s.initial) } : {}),
      folder: s.folder ? getFolderPath(s.folder) : null,
      tokenCount: s.tokens.size,
      noteCount: s.notes.size,
      wallCount: s.walls.size,
      lightCount: s.lights.size,
      soundCount: s.sounds?.size ?? 0,
      ...(want("tokens")
        ? {
            tokens: s.tokens.map((t) => ({
              id: t.id,
              name: t.name,
              actorId: t.actorId,
              x: t.x,
              y: t.y,
              width: t.width,
              height: t.height,
              hidden: t.hidden,
              level: t.level ?? null
            }))
          }
        : {}),
      ...(want("notes")
        ? {
            notes: s.notes.map((n) => ({
              id: n.id,
              text: n.text || n.label || "",
              entryId: n.entryId,
              pageId: n.pageId,
              x: n.x,
              y: n.y,
              global: n.global
            }))
          }
        : {}),
      ...(want("sounds")
        ? {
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
          }
        : {})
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
    fogOverlay,
    fogExploredColor,
    fogUnexploredColor,
    spaceVision,
    arrivalBanner,
    initial,
    darkness,
    globalLight,
    weather,
    playlistId,
    playlistSoundId,
    journalId,
    journalEntryPageId,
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
      const folder = await resolveOrCreateFolder(folderPath, "Scene", { createMissing: true, batch, source });
      folderId = folder?.id ?? null;
    }

    const isV14Levels = Boolean(CONFIG.Level?.documentClass || Number(game.version?.split(".")[0]) >= 14);
    const fogConfig = isV14Levels
      ? { mode: fogExploration ? (CONST.SCENE_FOG_MODES?.EXPLORED ?? 1) : 0 }
      : { exploration: fogExploration };
    if (fogOverlay !== undefined) fogConfig.overlay = fogOverlay || null;
    if (fogExploredColor !== undefined || fogUnexploredColor !== undefined) {
      fogConfig.colors = {
        ...(fogExploredColor !== undefined ? { explored: fogExploredColor } : {}),
        ...(fogUnexploredColor !== undefined ? { unexplored: fogUnexploredColor } : {})
      };
    }

    const flags = mcpGeneratedFlags({ batch, source: source ?? "scene" });
    if (spaceVision && typeof spaceVision === "object") {
      flags[MODULE_ID].spaceVision = spaceVision;
    }
    if (arrivalBanner !== undefined && arrivalBanner !== false && arrivalBanner !== null) {
      const normBanner = normalizeArrivalBanner(arrivalBanner, name);
      if (normBanner) flags[MODULE_ID].arrivalBanner = normBanner;
    }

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
        ...(journalId !== undefined ? { journal: journalId || null } : {}),
        ...(journalEntryPageId !== undefined ? { journalEntryPage: journalEntryPageId || null } : {}),
        flags,
        ...(extraData && typeof extraData === "object" ? extraData : {})
      },
      { inplace: false }
    );

    const scene = await Scene.create(sceneData);

    // Foundry VTT v14 stores scene background on embedded Level documents
    if (background && scene.levels?.size) {
      const targetLevel = scene.levels.get(scene.initialLevel) ?? scene.levels.contents[0];
      if (targetLevel && targetLevel.background?.src !== background) {
        await targetLevel.update({ "background.src": background });
      }
    }

    // Optional initial camera view (resolved after create so scene dimensions/padding are exact)
    if (initial && typeof initial === "object") {
      const resolvedInitial = resolveSceneInitialView(scene, initial);
      if (resolvedInitial) {
        await scene.update({ initial: resolvedInitial });
      }
    }

    // Optional walls & lights (e.g., from dd2vtt import)
    const rect = getSceneImageRect(scene);
    let wallsCreated = 0;
    let lightsCreated = 0;

    if (Array.isArray(walls) && walls.length > 0) {
      const wallDocs = walls.map((w) => {
        const built = w.relativeToImage
          ? {
              ...w,
              relativeToImage: undefined,
              c: [
                Math.round(rect.sceneX + w.c[0]),
                Math.round(rect.sceneY + w.c[1]),
                Math.round(rect.sceneX + w.c[2]),
                Math.round(rect.sceneY + w.c[3])
              ]
            }
          : w;
        return attachInitialLevels(scene, globalThis.CONFIG?.Wall?.documentClass, built);
      });
      const createdWalls = await scene.createEmbeddedDocuments("Wall", wallDocs);
      wallsCreated = createdWalls.length;
    }

    if (Array.isArray(lights) && lights.length > 0) {
      const lightDocs = lights.map((l) => {
        const built = l.relativeToImage
          ? {
              ...l,
              relativeToImage: undefined,
              x: Math.round(rect.sceneX + l.x),
              y: Math.round(rect.sceneY + l.y)
            }
          : l;
        return attachInitialLevels(scene, globalThis.CONFIG?.AmbientLight?.documentClass, built);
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

  "scenes.update": async ({ sceneId, updates, folderPath, batch, source } = {}) => {
    const scene = resolveScene(sceneId);
    const payload = foundry.utils.deepClone(updates ?? {});
    if (folderPath) {
      const folder = await resolveOrCreateFolder(folderPath, "Scene", { createMissing: true, batch, source });
      payload.folder = folder?.id ?? null;
    }
    // Translate shorthand grid/fog keys to native Foundry schema paths
    if (payload.gridSize !== undefined) {
      payload["grid.size"] = Math.round(Number(payload.gridSize));
      delete payload.gridSize;
    }
    if (payload.gridType !== undefined) {
      payload["grid.type"] = Number(payload.gridType);
      delete payload.gridType;
    }
    if (payload.gridDistance !== undefined) {
      payload["grid.distance"] = Number(payload.gridDistance);
      delete payload.gridDistance;
    }
    if (payload.gridUnits !== undefined) {
      payload["grid.units"] = String(payload.gridUnits);
      delete payload.gridUnits;
    }
    if (payload.fogExploration !== undefined) {
      const isV14Levels = Boolean(CONFIG.Level?.documentClass || Number(game.version?.split(".")[0]) >= 14);
      if (isV14Levels) {
        payload["fog.mode"] = payload.fogExploration ? (CONST.SCENE_FOG_MODES?.EXPLORED ?? 1) : 0;
      } else {
        payload["fog.exploration"] = Boolean(payload.fogExploration);
      }
      delete payload.fogExploration;
    }
    if (payload.fogOverlay !== undefined) {
      payload["fog.overlay"] = payload.fogOverlay || null;
      delete payload.fogOverlay;
    }
    if (payload.fogExploredColor !== undefined) {
      payload["fog.colors.explored"] = payload.fogExploredColor;
      delete payload.fogExploredColor;
    }
    if (payload.fogUnexploredColor !== undefined) {
      payload["fog.colors.unexplored"] = payload.fogUnexploredColor;
      delete payload.fogUnexploredColor;
    }
    if (payload.spaceVision !== undefined) {
      payload[`flags.${MODULE_ID}.spaceVision`] = payload.spaceVision;
      delete payload.spaceVision;
    }
    if (payload.arrivalBanner !== undefined) {
      const normBanner =
        payload.arrivalBanner === false || payload.arrivalBanner === null
          ? null
          : normalizeArrivalBanner(payload.arrivalBanner, payload.name ?? scene.name);
      payload[`flags.${MODULE_ID}.arrivalBanner`] = normBanner;
      delete payload.arrivalBanner;
    }
    if (payload.initial && typeof payload.initial === "object") {
      const resolvedInitial = resolveSceneInitialView(scene, payload.initial);
      if (resolvedInitial) {
        payload.initial = resolvedInitial;
      } else {
        delete payload.initial;
      }
    }
    if (payload.journalId !== undefined) {
      payload.journal = payload.journalId || null;
      delete payload.journalId;
    }
    if (payload.journalEntryPageId !== undefined) {
      payload.journalEntryPage = payload.journalEntryPageId || null;
      delete payload.journalEntryPageId;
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

  "scenes.walls_lights": async ({
    sceneId,
    operation,
    coordMode = "normalized",
    walls,
    polylines,
    lights,
    wallId,
    doorState,
    ids,
    filter = "all",
    returnIds = false
  } = {}) => {
    const scene = resolveScene(sceneId);
    switch (operation) {
      case "list": {
        const f = String(filter || "all").toLowerCase();
        const out = {
          sceneId: scene.id,
          wallCount: scene.walls.size,
          lightCount: scene.lights.size
        };
        if (f === "all" || f === "walls" || f === "doors") {
          const wallArr = scene.walls.map((w) => ({
            id: w.id,
            c: w.c,
            door: w.door,
            ds: w.ds,
            move: w.move,
            sight: w.sight,
            light: w.light
          }));
          out.walls = f === "doors" ? wallArr.filter((w) => (w.door ?? 0) > 0) : wallArr;
        }
        if (f === "all" || f === "lights") {
          out.lights = scene.lights.map((l) => ({
            id: l.id,
            x: l.x,
            y: l.y,
            bright: l.config?.bright,
            dim: l.config?.dim,
            color: l.config?.color,
            alpha: l.config?.alpha,
            attenuation: l.config?.attenuation,
            luminosity: l.config?.luminosity
          }));
        }
        return out;
      }
      case "addWallsAndLights": {
        const wallDocs = expandWallInputs({
          walls,
          polylines,
          defaultCoordMode: coordMode,
          resolvePoint: (pt) => resolveSceneCoordinates(scene, pt)
        }).map((d) => attachInitialLevels(scene, globalThis.CONFIG?.Wall?.documentClass, d));
        const lightDocs = (lights ?? []).map((l) => {
          const expanded = expandLightPreset(l);
          const pos = resolveSceneCoordinates(scene, {
            x: expanded.x,
            y: expanded.y,
            coordMode: expanded.coordMode ?? coordMode
          });
          return attachInitialLevels(scene, globalThis.CONFIG?.AmbientLight?.documentClass, {
            x: pos.x,
            y: pos.y,
            hidden: Boolean(expanded.hidden),
            config: {
              bright: expanded.bright ?? 20,
              dim: expanded.dim ?? 40,
              color: expanded.color ?? "#ffffff",
              alpha: expanded.alpha ?? 0.25,
              angle: expanded.angle ?? 360,
              attenuation: expanded.attenuation ?? 0.5,
              luminosity: expanded.luminosity ?? 0.5,
              animation: expanded.animation ?? { type: null, speed: 5, intensity: 5 }
            }
          });
        });
        const [createdWalls, createdLights] = await Promise.all([
          wallDocs.length > 0 ? scene.createEmbeddedDocuments("Wall", wallDocs) : [],
          lightDocs.length > 0 ? scene.createEmbeddedDocuments("AmbientLight", lightDocs) : []
        ]);
        const doorIds = createdWalls.filter((c) => (c.door ?? 0) > 0).map((c) => c.id);
        return {
          wallsCount: createdWalls.length,
          lightsCount: createdLights.length,
          ...(doorIds.length > 0 ? { doorIds } : {}),
          ...(returnIds
            ? {
                createdWallIds: createdWalls.map((c) => c.id),
                createdLightIds: createdLights.map((c) => c.id)
              }
            : {})
        };
      }
      case "addWalls": {
        const docs = expandWallInputs({
          walls,
          polylines,
          defaultCoordMode: coordMode,
          resolvePoint: (pt) => resolveSceneCoordinates(scene, pt)
        }).map((d) => attachInitialLevels(scene, globalThis.CONFIG?.Wall?.documentClass, d));
        const created = await scene.createEmbeddedDocuments("Wall", docs);
        const doorIds = created.filter((c) => (c.door ?? 0) > 0).map((c) => c.id);
        return {
          count: created.length,
          ...(doorIds.length > 0 ? { doorIds } : {}),
          ...(returnIds ? { createdIds: created.map((c) => c.id) } : {})
        };
      }
      case "addLights": {
        const docs = expandLightInputs({
          lights,
          defaultCoordMode: coordMode,
          resolvePoint: (pt) => resolveSceneCoordinates(scene, pt)
        }).map((d) => attachInitialLevels(scene, globalThis.CONFIG?.AmbientLight?.documentClass, d));
        const created = await scene.createEmbeddedDocuments("AmbientLight", docs);
        return {
          count: created.length,
          ...(returnIds ? { createdIds: created.map((c) => c.id) } : {})
        };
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
          return attachInitialLevels(scene, globalThis.CONFIG?.AmbientSound?.documentClass, {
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
            ...(Array.isArray(s.levels) ? { levels: s.levels } : {}),
            flags: mcpGeneratedFlags({ batch: s.batch ?? batch, source: s.source ?? source ?? "ambient-sound" })
          });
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
          const mode = payload.coordMode ?? "pixel";
          const hasX = payload.x !== undefined;
          const hasY = payload.y !== undefined;
          if (mode === "pixel") {
            const pos = resolveSceneCoordinates(scene, {
              x: hasX ? payload.x : snd.x,
              y: hasY ? payload.y : snd.y,
              coordMode: "pixel",
              relativeToImage: Boolean(payload.relativeToImage ?? false)
            });
            if (hasX) payload.x = pos.x;
            if (hasY) payload.y = pos.y;
          } else {
            const pos = resolveSceneCoordinates(scene, {
              x: hasX ? payload.x : 0.5,
              y: hasY ? payload.y : 0.5,
              coordMode: mode
            });
            if (hasX) payload.x = pos.x;
            if (hasY) payload.y = pos.y;
          }
          delete payload.coordMode;
          delete payload.relativeToImage;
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
