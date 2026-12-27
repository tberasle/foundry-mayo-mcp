import { getSceneImageRect, mcpGeneratedFlags, MODULE_ID, resolveScene, resolveSceneCoordinates } from "../utils.mjs";
import {
  getSceneShipDeckLevel,
  getSceneSpaceLevel,
  resolvePartyPCActors,
  resolvePartyShipActor,
  resolvePartyShipTemplateScene
} from "../transit-engine.mjs";
import { sensorApi } from "../sensor-engine.mjs";

function hasSchemaField(docClass, fieldName) {
  return Boolean(docClass?.schema?.fields && fieldName in docClass.schema.fields);
}

function attachLevelProps(docObj, docClass, levelId, levelBottom) {
  const out = foundry.utils.deepClone(docObj);
  delete out._id;
  if (hasSchemaField(docClass, "levels")) {
    out.levels = [levelId];
  } else if (hasSchemaField(docClass, "level")) {
    out.level = levelId;
  }
  if (hasSchemaField(docClass, "elevation")) {
    const field = docClass.schema.fields.elevation;
    // Only overwrite numeric elevation fields (not Level's {bottom, top} object)
    if (!field?.fields) {
      out.elevation = Number(levelBottom);
    }
  }
  return out;
}

function computeSourceShipBounds(sourceScene) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const w of sourceScene.walls.contents) {
    minX = Math.min(minX, w.c[0], w.c[2]);
    maxX = Math.max(maxX, w.c[0], w.c[2]);
    minY = Math.min(minY, w.c[1], w.c[3]);
    maxY = Math.max(maxY, w.c[1], w.c[3]);
  }
  for (const t of sourceScene.tiles.contents) {
    minX = Math.min(minX, t.x);
    maxX = Math.max(maxX, t.x + (t.width ?? 0));
    minY = Math.min(minY, t.y);
    maxY = Math.max(maxY, t.y + (t.height ?? 0));
  }
  for (const l of sourceScene.lights.contents) {
    minX = Math.min(minX, l.x);
    maxX = Math.max(maxX, l.x);
    minY = Math.min(minY, l.y);
    maxY = Math.max(maxY, l.y);
  }

  if (!Number.isFinite(minX)) {
    const rect = getSceneImageRect(sourceScene);
    minX = rect.sceneX;
    minY = rect.sceneY;
    maxX = rect.sceneX + rect.sceneWidth;
    maxY = rect.sceneY + rect.sceneHeight;
  }

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(200, maxX - minX),
    height: Math.max(200, maxY - minY),
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2
  };
}

export const levelHandlers = {
  "levels.configure_party_ship": async ({
    partyShipActorId,
    partyShipSceneId,
    partyActorFolder,
    grantSharedPlayerOwnership = true,
    preparePartyShipScene = true,
    shipImg,
    shipTokenImg
  } = {}) => {
    if (partyShipActorId !== undefined) {
      await game.settings.set(MODULE_ID, "partyShipActorId", String(partyShipActorId));
    }
    if (partyShipSceneId !== undefined) {
      await game.settings.set(MODULE_ID, "partyShipSceneId", String(partyShipSceneId));
    }
    if (partyActorFolder !== undefined) {
      await game.settings.set(MODULE_ID, "partyActorFolder", String(partyActorFolder));
    }

    const shipActor = resolvePartyShipActor();
    if (shipActor) {
      const updates = {};
      if (grantSharedPlayerOwnership) {
        updates["ownership.default"] = CONST.DOCUMENT_OWNERSHIP_LEVELS?.OWNER ?? 3;
      }
      if (shipImg) updates.img = String(shipImg);
      if (shipTokenImg) updates["prototypeToken.texture.src"] = String(shipTokenImg);
      updates["prototypeToken.actorLink"] = true;
      updates["prototypeToken.disposition"] = 1;
      updates["prototypeToken.sight.enabled"] = true;
      await shipActor.update(updates);
    }

    const templateScene = resolvePartyShipTemplateScene();
    const pcs = resolvePartyPCActors();
    const placedOnPartyShip = [];

    // Ensure the dedicated Party Ship scene is viewable by all players & holds all active Party PCs
    if (templateScene && preparePartyShipScene) {
      await templateScene.update({
        navigation: true,
        "ownership.default": CONST.DOCUMENT_OWNERSHIP_LEVELS?.OBSERVER ?? 2
      });
      const bounds = computeSourceShipBounds(templateScene);
      const firstToken = templateScene.tokens.contents[0];
      const cx = firstToken ? firstToken.x : Math.round(bounds.centerX);
      const cy = firstToken ? firstToken.y : Math.round(bounds.centerY);
      const gridSize = templateScene.grid?.size ?? 100;
      const offsets = [
        [0, 0],
        [-gridSize, gridSize],
        [gridSize, gridSize],
        [-gridSize, -gridSize],
        [gridSize, -gridSize],
        [0, gridSize * 2]
      ];
      const tokenClass = globalThis.CONFIG?.Token?.documentClass;
      const supportsTokenLevel = hasSchemaField(tokenClass, "level");
      const targetLevel =
        supportsTokenLevel && templateScene.levels?.size
          ? templateScene.levels.get(templateScene.initialLevel) ?? templateScene.levels.contents[0] ?? null
          : null;
      const levelFields = targetLevel
        ? {
            level: targetLevel.id,
            ...(Number.isFinite(Number(targetLevel.elevation?.bottom))
              ? { elevation: Number(targetLevel.elevation.bottom) }
              : {})
          }
        : {};
      const toCreate = [];
      for (let i = 0; i < pcs.length; i++) {
        const pc = pcs[i];
        const existing = templateScene.tokens.find((t) => t.actorId === pc.id);
        if (existing) {
          placedOnPartyShip.push({ id: existing.id, name: existing.name, action: "kept" });
          continue;
        }
        const [ox, oy] = offsets[i % offsets.length];
        const proto = await pc.getTokenDocument({
          x: cx + ox,
          y: cy + oy,
          actorLink: true,
          disposition: 1,
          hidden: false,
          ...levelFields
        });
        toCreate.push(proto.toObject());
      }
      if (toCreate.length > 0) {
        const created = await templateScene.createEmbeddedDocuments("Token", toCreate);
        placedOnPartyShip.push(...created.map((c) => ({ id: c.id, name: c.name, action: "created" })));
      }
    }

    return {
      configured: true,
      partyShipActor: shipActor ? { id: shipActor.id, name: shipActor.name, ownershipDefault: shipActor.ownership?.default } : null,
      partyShipTemplateScene: templateScene ? { id: templateScene.id, name: templateScene.name, ownershipDefault: templateScene.ownership?.default } : null,
      partyActorFolder: game.settings.get(MODULE_ID, "partyActorFolder"),
      partyPCs: pcs.map((p) => ({ id: p.id, name: p.name })),
      placedOnPartyShip
    };
  },

  /**
   * Clones the master Party Ship interior (tiles, walls, lights, sounds, drawings) into a native
   * Foundry v14 Level 2 ("Ship Deck") on a Space or Orbital Scene, spawns the Party PCs onto
   * the Ship Deck, and optionally places the shared Party Ship Token onto Level 1 ("Space").
   */
  "levels.setup_ship_deck": async ({
    sceneId,
    sourceShipSceneId,
    removeShipDeck = false,
    placePartyPCs = true,
    placePartyShipToken = true,
    shipX = 0.2,
    shipY = 0.5,
    shipCoordMode = "normalized",
    shipTokenSize,
    deckElevation = 100,
    batch,
    source = "ship-deck"
  } = {}) => {
    const targetScene = resolveScene(sceneId);
    if (removeShipDeck) {
      const shipLevel = getSceneShipDeckLevel(targetScene);
      const removed = { tiles: 0, walls: 0, lights: 0, sounds: 0, drawings: 0, tokens: 0, levels: 0 };
      const delClones = async (typeName, col) => {
        const ids = col.contents
          .filter((d) => d.flags?.[MODULE_ID]?.shipDeckClone === true || (shipLevel && Array.from(d.levels ?? []).includes(shipLevel.id)))
          .map((d) => d.id)
          .filter((id) => col.has(id));
        if (ids.length > 0) {
          await targetScene.deleteEmbeddedDocuments(typeName, ids);
        }
        return ids.length;
      };
      removed.tiles = await delClones("Tile", targetScene.tiles);
      removed.walls = await delClones("Wall", targetScene.walls);
      removed.lights = await delClones("AmbientLight", targetScene.lights);
      removed.sounds = await delClones("AmbientSound", targetScene.sounds);
      removed.drawings = await delClones("Drawing", targetScene.drawings);

      const pcActorIds = new Set(resolvePartyPCActors().map((a) => a.id));
      const deckTokenIds = targetScene.tokens.contents
        .filter((t) => {
          const onDeckLevel = shipLevel && (t.level === shipLevel.id || Number(t.elevation ?? 0) >= 50);
          return onDeckLevel || (pcActorIds.has(t.actorId) && Number(t.elevation ?? 0) >= 50);
        })
        .map((t) => t.id);
      if (deckTokenIds.length > 0) {
        await targetScene.deleteEmbeddedDocuments("Token", deckTokenIds);
        removed.tokens = deckTokenIds.length;
      }

      if (shipLevel) {
        await targetScene.deleteEmbeddedDocuments("Level", [shipLevel.id]);
        removed.levels = 1;
      }
      return {
        sceneId: targetScene.id,
        sceneName: targetScene.name,
        removedShipDeck: true,
        removed
      };
    }

    const sourceScene = sourceShipSceneId ? resolveScene(sourceShipSceneId) : resolvePartyShipTemplateScene();
    if (!sourceScene) {
      throw new Error(
        "No Party Ship template scene found. Pass sourceShipSceneId or configure 'Party Ship Interior Scene' in module settings."
      );
    }
    if (!targetScene.levels) {
      throw new Error("Target Foundry server does not support native v14 Scene Levels.");
    }

    // 1. Ensure Level 1 is cleanly labeled "Space" and isolated from Level 2
    let spaceLevel = getSceneSpaceLevel(targetScene);
    if (spaceLevel) {
      await spaceLevel.update({
        name: "Space",
        "elevation.bottom": 0,
        "elevation.top": 20,
        "visibility.levels": [],
        [`flags.${MODULE_ID}.role`]: "space"
      });
    }

    // 2. Find or create Level 2 ("Ship Deck")
    const sourceBg = sourceScene.levels?.size
      ? (sourceScene.levels.get(sourceScene.initialLevel) ?? sourceScene.levels.contents[0])?.background?.src ?? null
      : sourceScene.background?.src ?? null;

    let shipLevel = getSceneShipDeckLevel(targetScene);
    if (!shipLevel) {
      const [createdLevel] = await targetScene.createEmbeddedDocuments("Level", [
        {
          name: "Ship Deck",
          elevation: { bottom: Number(deckElevation), top: Number(deckElevation) + 20 },
          background: { src: sourceBg || null },
          visibility: { levels: [] },
          flags: {
            ...mcpGeneratedFlags({ batch, source }),
            [MODULE_ID]: {
              generated: true,
              role: "shipDeck",
              sourceShipSceneId: sourceScene.id,
              createdAt: new Date().toISOString(),
              ...(batch ? { batch: String(batch) } : {}),
              source: String(source)
            }
          }
        }
      ]);
      shipLevel = createdLevel;
    } else {
      await shipLevel.update({
        name: "Ship Deck",
        "elevation.bottom": Number(deckElevation),
        "elevation.top": Number(deckElevation) + 20,
        "visibility.levels": [],
        ...(sourceBg ? { "background.src": sourceBg } : {}),
        [`flags.${MODULE_ID}.role`]: "shipDeck",
        [`flags.${MODULE_ID}.sourceShipSceneId`]: sourceScene.id
      });
    }

    // Make sure scene's initialLevel stays on Space
    if (spaceLevel && targetScene.initialLevel !== spaceLevel.id) {
      await targetScene.update({ initialLevel: spaceLevel.id });
    }

    // 3. Remove any previously cloned MCP Ship Deck embedded docs on this scene (idempotent re-sync!)
    const removeOldClones = async (collectionName, col) => {
      const ids = col.contents
        .filter((d) => d.flags?.[MODULE_ID]?.shipDeckClone === true)
        .map((d) => d.id);
      if (ids.length > 0) {
        await targetScene.deleteEmbeddedDocuments(collectionName, ids);
      }
    };
    await removeOldClones("Tile", targetScene.tiles);
    await removeOldClones("Wall", targetScene.walls);
    await removeOldClones("AmbientLight", targetScene.lights);
    await removeOldClones("AmbientSound", targetScene.sounds);
    await removeOldClones("Drawing", targetScene.drawings);

    // 4. Compute translation offset to center the cloned ship inside the target scene
    const srcBounds = computeSourceShipBounds(sourceScene);
    const targetRect = getSceneImageRect(targetScene);
    const targetCenterX = targetRect.sceneX + targetRect.sceneWidth / 2;
    const targetCenterY = targetRect.sceneY + targetRect.sceneHeight / 2;
    const gridSize = targetScene.grid?.size ?? 100;
    const dx = Math.round((targetCenterX - srcBounds.centerX) / gridSize) * gridSize;
    const dy = Math.round((targetCenterY - srcBounds.centerY) / gridSize) * gridSize;

    const cloneFlags = {
      ...mcpGeneratedFlags({ batch, source }),
      [MODULE_ID]: {
        generated: true,
        shipDeckClone: true,
        shipLevelId: shipLevel.id,
        createdAt: new Date().toISOString(),
        ...(batch ? { batch: String(batch) } : {}),
        source: String(source)
      }
    };

    // Clone Tiles
    const tileDocs = sourceScene.tiles.contents.map((t) => {
      const obj = attachLevelProps(t.toObject(), CONFIG.Tile?.documentClass, shipLevel.id, deckElevation);
      obj.x = Math.round((obj.x ?? 0) + dx);
      obj.y = Math.round((obj.y ?? 0) + dy);
      obj.flags = foundry.utils.mergeObject(obj.flags ?? {}, cloneFlags, { inplace: false });
      return obj;
    });
    const createdTiles = tileDocs.length ? await targetScene.createEmbeddedDocuments("Tile", tileDocs) : [];

    // Clone Walls
    const wallDocs = sourceScene.walls.contents.map((w) => {
      const obj = attachLevelProps(w.toObject(), CONFIG.Wall?.documentClass, shipLevel.id, deckElevation);
      obj.c = [
        Math.round(obj.c[0] + dx),
        Math.round(obj.c[1] + dy),
        Math.round(obj.c[2] + dx),
        Math.round(obj.c[3] + dy)
      ];
      obj.flags = foundry.utils.mergeObject(obj.flags ?? {}, cloneFlags, { inplace: false });
      return obj;
    });
    const createdWalls = wallDocs.length ? await targetScene.createEmbeddedDocuments("Wall", wallDocs) : [];

    // Clone AmbientLights
    const lightDocs = sourceScene.lights.contents.map((l) => {
      const obj = attachLevelProps(l.toObject(), CONFIG.AmbientLight?.documentClass, shipLevel.id, deckElevation);
      obj.x = Math.round((obj.x ?? 0) + dx);
      obj.y = Math.round((obj.y ?? 0) + dy);
      obj.flags = foundry.utils.mergeObject(obj.flags ?? {}, cloneFlags, { inplace: false });
      return obj;
    });
    const createdLights = lightDocs.length
      ? await targetScene.createEmbeddedDocuments("AmbientLight", lightDocs)
      : [];

    // Clone AmbientSounds
    const soundDocs = sourceScene.sounds.contents.map((s) => {
      const obj = attachLevelProps(s.toObject(), CONFIG.AmbientSound?.documentClass, shipLevel.id, deckElevation);
      obj.x = Math.round((obj.x ?? 0) + dx);
      obj.y = Math.round((obj.y ?? 0) + dy);
      obj.flags = foundry.utils.mergeObject(obj.flags ?? {}, cloneFlags, { inplace: false });
      return obj;
    });
    const createdSounds = soundDocs.length
      ? await targetScene.createEmbeddedDocuments("AmbientSound", soundDocs)
      : [];

    // Clone Drawings
    const drawingDocs = sourceScene.drawings.contents.map((d) => {
      const obj = attachLevelProps(d.toObject(), CONFIG.Drawing?.documentClass, shipLevel.id, deckElevation);
      obj.x = Math.round((obj.x ?? 0) + dx);
      obj.y = Math.round((obj.y ?? 0) + dy);
      obj.flags = foundry.utils.mergeObject(obj.flags ?? {}, cloneFlags, { inplace: false });
      return obj;
    });
    const createdDrawings = drawingDocs.length
      ? await targetScene.createEmbeddedDocuments("Drawing", drawingDocs)
      : [];

    // 5. Place Party PCs onto Level 2 ("Ship Deck")
    let placedPCs = [];
    if (placePartyPCs) {
      const pcs = resolvePartyPCActors();
      // Anchor PC spawn near source ship's first token (e.g. Pilot) or ship interior center
      const firstSrcToken = sourceScene.tokens.contents[0];
      const spawnCenterX = firstSrcToken ? Math.round(firstSrcToken.x + dx) : Math.round(targetCenterX);
      const spawnCenterY = firstSrcToken ? Math.round(firstSrcToken.y + dy) : Math.round(targetCenterY);
      const offsets = [
        [0, 0],
        [-gridSize, gridSize],
        [gridSize, gridSize],
        [-gridSize, -gridSize],
        [gridSize, -gridSize],
        [0, gridSize * 2]
      ];
      const tokenClass = CONFIG.Token?.documentClass;
      const toCreate = [];
      for (let i = 0; i < pcs.length; i++) {
        const pc = pcs[i];
        const [ox, oy] = offsets[i % offsets.length];
        const existing = targetScene.tokens.find(
          (t) =>
            t.actorId === pc.id &&
            (hasSchemaField(tokenClass, "level") ? t.level === shipLevel.id : t.elevation === Number(deckElevation))
        );
        const levelFields = {
          ...(hasSchemaField(tokenClass, "level") ? { level: shipLevel.id } : {}),
          elevation: Number(deckElevation)
        };
        if (existing) {
          await existing.update({ x: spawnCenterX + ox, y: spawnCenterY + oy, ...levelFields });
          placedPCs.push({ id: existing.id, name: existing.name });
        } else {
          const proto = await pc.getTokenDocument({
            x: spawnCenterX + ox,
            y: spawnCenterY + oy,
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
        placedPCs.push(...created.map((c) => ({ id: c.id, name: c.name })));
      }
    }

    // 6. Optionally place shared Party Ship Token on Level 1 ("Space")
    let placedShipToken = null;
    if (placePartyShipToken && spaceLevel) {
      const shipActor = resolvePartyShipActor();
      if (shipActor) {
        const pos = resolveSceneCoordinates(targetScene, {
          x: shipX,
          y: shipY,
          coordMode: shipCoordMode
        });
        const szW = shipTokenSize ?? Number(shipActor.prototypeToken?.width ?? 1);
        const szH = shipTokenSize ?? Number(shipActor.prototypeToken?.height ?? 1);
        const pxW = szW * gridSize;
        const pxH = szH * gridSize;
        const tokenClass = CONFIG.Token?.documentClass;
        const levelFields = {
          ...(hasSchemaField(tokenClass, "level") ? { level: spaceLevel.id } : {}),
          elevation: Number(spaceLevel.elevation?.bottom ?? 0)
        };
        const existingShip = targetScene.tokens.find(
          (t) =>
            t.actorId === shipActor.id &&
            (hasSchemaField(tokenClass, "level") ? t.level === spaceLevel.id : t.elevation < 50)
        );
        if (existingShip) {
          await existingShip.update({
            x: Math.round(pos.x - pxW / 2),
            y: Math.round(pos.y - pxH / 2),
            width: szW,
            height: szH,
            actorLink: true,
            disposition: 1,
            hidden: false,
            ...levelFields
          });
          placedShipToken = { id: existingShip.id, name: existingShip.name };
        } else {
          const proto = await shipActor.getTokenDocument({
            x: Math.round(pos.x - pxW / 2),
            y: Math.round(pos.y - pxH / 2),
            width: szW,
            height: szH,
            actorLink: true,
            disposition: 1,
            hidden: false,
            ...levelFields
          });
          const [created] = await targetScene.createEmbeddedDocuments("Token", [proto.toObject()]);
          placedShipToken = { id: created.id, name: created.name };
        }
      }
    }

    // Enable tokenVision on Space scene for Ship Deck walls; preserve Space ship-sensor fog when enabled!
    const usesSpaceVision =
      Boolean(targetScene.flags?.[MODULE_ID]?.spaceVision?.enabled) ||
      sensorApi.detectSpaceSceneScale(targetScene) !== null;
    await targetScene.update({
      tokenVision: true,
      ...(usesSpaceVision
        ? {}
        : {
            "environment.globalLight.enabled": true,
            "environment.globalLight.bright": true
          })
    });

    return {
      sceneId: targetScene.id,
      sceneName: targetScene.name,
      spaceLevelId: spaceLevel?.id ?? null,
      shipDeckLevelId: shipLevel.id,
      sourceShipScene: sourceScene.name,
      cloned: {
        tiles: createdTiles.length,
        walls: createdWalls.length,
        lights: createdLights.length,
        sounds: createdSounds.length,
        drawings: createdDrawings.length
      },
      placedPCs,
      placedShipToken
    };
  }
};
