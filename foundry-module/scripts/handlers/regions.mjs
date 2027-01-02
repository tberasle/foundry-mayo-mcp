import { getSceneImageRect, mcpGeneratedFlags, MODULE_ID, resolveScene, resolveSceneCoordinates } from "../utils.mjs";
import { buildRegionPresetPayload } from "../region-engine.mjs";

/**
 * Converts a user-friendly shape descriptor (normalized, grid, or pixel) into a Foundry v14 Region ShapeData object.
 */
function buildRegionShape(scene, shape) {
  const rect = getSceneImageRect(scene);
  const coordMode = shape.coordMode ?? "normalized";
  const type = shape.type ?? "rectangle";

  if (type === "polygon") {
    const pts = shape.points ?? [];
    if (!Array.isArray(pts) || pts.length < 3) {
      throw new Error("Polygon region shape requires at least 3 points ([{ x, y }, ...]).");
    }
    const flatPoints = [];
    for (const pt of pts) {
      const resolved = resolveSceneCoordinates(scene, { x: pt.x, y: pt.y, coordMode });
      flatPoints.push(resolved.x, resolved.y);
    }
    return {
      type: "polygon",
      points: flatPoints,
      hole: Boolean(shape.hole)
    };
  }

  if (type === "ellipse") {
    const center = resolveSceneCoordinates(scene, { x: shape.x, y: shape.y, coordMode });
    let radiusX;
    let radiusY;
    if (coordMode === "normalized") {
      radiusX = Math.round((shape.radiusX ?? (shape.width ?? 0.06) / 2) * rect.sceneWidth);
      radiusY = Math.round((shape.radiusY ?? (shape.height ?? 0.06) / 2) * rect.sceneHeight);
    } else if (coordMode === "grid") {
      radiusX = Math.round((shape.radiusX ?? (shape.width ?? 1) / 2) * rect.gridSize);
      radiusY = Math.round((shape.radiusY ?? (shape.height ?? 1) / 2) * rect.gridSize);
    } else {
      radiusX = Math.round(shape.radiusX ?? (shape.width ?? rect.gridSize) / 2);
      radiusY = Math.round(shape.radiusY ?? (shape.height ?? rect.gridSize) / 2);
    }
    return {
      type: "ellipse",
      x: center.x,
      y: center.y,
      radiusX: Math.max(8, radiusX),
      radiusY: Math.max(8, radiusY),
      rotation: Number(shape.rotation ?? 0),
      hole: Boolean(shape.hole)
    };
  }

  // Default: rectangle (centered at x, y unless anchor === "topLeft")
  let widthPx;
  let heightPx;
  if (coordMode === "normalized") {
    widthPx = Math.round((shape.width ?? 0.08) * rect.sceneWidth);
    heightPx = Math.round((shape.height ?? 0.08) * rect.sceneHeight);
  } else if (coordMode === "grid") {
    widthPx = Math.round((shape.width ?? 1.5) * rect.gridSize);
    heightPx = Math.round((shape.height ?? 1.5) * rect.gridSize);
  } else {
    widthPx = Math.round(shape.width ?? rect.gridSize);
    heightPx = Math.round(shape.height ?? rect.gridSize);
  }
  widthPx = Math.max(16, widthPx);
  heightPx = Math.max(16, heightPx);

  const pos = resolveSceneCoordinates(scene, { x: shape.x, y: shape.y, coordMode });
  const topLeftX = shape.anchor === "topLeft" ? pos.x : Math.round(pos.x - widthPx / 2);
  const topLeftY = shape.anchor === "topLeft" ? pos.y : Math.round(pos.y - heightPx / 2);

  return {
    type: "rectangle",
    x: topLeftX,
    y: topLeftY,
    width: widthPx,
    height: heightPx,
    rotation: Number(shape.rotation ?? 0),
    hole: Boolean(shape.hole)
  };
}

/**
 * Builds a Foundry v14-compliant TeleportToken RegionBehavior payload (auto-detecting v14 `destinations` vs legacy `destination`).
 */
function buildTeleportBehavior({ name, destinationUuids, choice = false, disabled = false }) {
  const schemaFields = CONFIG.RegionBehavior?.dataModels?.teleportToken?.schema?.fields;
  const usesDestinationsSet = !schemaFields || "destinations" in schemaFields;

  const system = usesDestinationsSet
    ? { destinations: destinationUuids, choice: Boolean(choice) }
    : { destination: destinationUuids[0], choice: Boolean(choice) };

  return {
    type: "teleportToken",
    name: name || "Teleport Token",
    disabled: Boolean(disabled),
    system
  };
}

/**
 * Builds a Foundry v14 ExecuteScript RegionBehavior invoking the built-in Smart Ship <-> Crew Transit Engine.
 */
function buildSmartTransitBehavior({ name }) {
  return {
    type: "executeScript",
    name: name || "Smart Ship/Crew Transit",
    disabled: false,
    system: {
      events: ["tokenMoveIn"],
      source: `await game.modules.get("${MODULE_ID}")?.api?.transit?.handleRegionEnter({ scene, region, behavior, event });`
    }
  };
}

function summarizeRegion(region) {
  return {
    id: region.id,
    uuid: region.uuid,
    name: region.name,
    color: region.color?.toString?.() ?? region.color ?? null,
    visibility: region.visibility,
    levels: region.levels ? Array.from(region.levels) : undefined,
    transit: region.flags?.[MODULE_ID]?.transit ?? null,
    regionRole: region.flags?.[MODULE_ID]?.regionRole ?? null,
    regionTag: region.flags?.[MODULE_ID]?.regionTag ?? region.flags?.[MODULE_ID]?.cueTag ?? null,
    triggered: region.flags?.[MODULE_ID]?.triggered ?? undefined,
    shapes: (region.shapes ?? []).map((s) => (s.toObject ? s.toObject() : s)),
    behaviors: (region.behaviors?.contents ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      type: b.type,
      disabled: b.disabled,
      system: b.system?.toObject ? b.system.toObject() : b.system
    }))
  };
}

export const regionHandlers = {
  "regions.list": async ({ sceneId } = {}) => {
    const scene = resolveScene(sceneId);
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      regions: (scene.regions?.contents ?? []).map(summarizeRegion)
    };
  },

  "regions.create": async ({
    sceneId,
    name,
    color,
    visibility = 0,
    shapes = [],
    behaviors = [],
    preset,
    regionTag,
    cueTag,
    levels,
    batch,
    source
  } = {}) => {
    if (!name) throw new Error("name is required");
    if (!Array.isArray(shapes) || shapes.length === 0) {
      throw new Error("At least one shape is required to create a Region.");
    }
    const scene = resolveScene(sceneId);
    const builtShapes = shapes.map((s) => buildRegionShape(scene, s));

    const presetBuilt = preset
      ? buildRegionPresetPayload(preset, { scene, name })
      : { behaviors: [], flags: {}, color: null };

    const mergedFlags = mcpGeneratedFlags({ batch, source: source ?? (preset ? `region-${preset.type ?? preset.preset}` : "region") });
    Object.assign(mergedFlags[MODULE_ID], presetBuilt.flags);
    const resolvedTag = regionTag || cueTag;
    if (resolvedTag) {
      mergedFlags[MODULE_ID].regionTag = String(resolvedTag);
      mergedFlags[MODULE_ID].cueTag = String(resolvedTag);
    }

    const regionData = {
      name,
      color: color || presetBuilt.color || "#38bdf8",
      visibility,
      shapes: builtShapes,
      behaviors: [...presetBuilt.behaviors, ...(Array.isArray(behaviors) ? behaviors : [])],
      flags: mergedFlags
    };

    if (Array.isArray(levels) && levels.length > 0) {
      regionData.levels = levels;
    } else if (scene.levels?.size && scene.initialLevel) {
      regionData.levels = [scene.initialLevel];
    }

    const [created] = await scene.createEmbeddedDocuments("Region", [regionData]);
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      region: summarizeRegion(created)
    };
  },

  "regions.update": async ({ sceneId, regionId, updates, behaviorUpdates } = {}) => {
    const scene = resolveScene(sceneId);
    const region = scene.regions.get(regionId);
    if (!region) throw new Error(`Region "${regionId}" not found on scene "${scene.name}".`);
    if (updates && typeof updates === "object" && Object.keys(updates).length > 0) {
      await region.update(updates);
    }
    if (Array.isArray(behaviorUpdates) && behaviorUpdates.length > 0) {
      await region.updateEmbeddedDocuments("RegionBehavior", behaviorUpdates);
    }
    return {
      sceneId: scene.id,
      region: summarizeRegion(region)
    };
  },

  "regions.delete": async ({ sceneId, regionIds } = {}) => {
    const scene = resolveScene(sceneId);
    const ids = Array.isArray(regionIds) ? regionIds : [regionIds].filter(Boolean);
    const deleted = await scene.deleteEmbeddedDocuments("Region", ids);
    return {
      sceneId: scene.id,
      deletedCount: deleted.length,
      deletedIds: deleted.map((d) => d.id)
    };
  },

  /**
   * Creates connected Teleport Regions across two scenes (or within the same scene)
   * so players can automatically traverse adjacent maps by walking into the doorway/airlock zone.
   */
  "regions.link_scenes": async ({
    fromSceneId,
    fromName,
    fromZone,
    toSceneId,
    toName,
    toZone,
    bidirectional = true,
    choice = false,
    transitMode = "standard",
    color = "#38bdf8",
    visibility = 0,
    batch,
    source
  } = {}) => {
    const fromScene = resolveScene(fromSceneId);
    const toScene = resolveScene(toSceneId);
    if (!fromZone || !toZone) {
      throw new Error("Both fromZone and toZone shape definitions are required.");
    }

    const fromRegionName = fromName || `To ${toScene.name}`;
    const toRegionName = toName || `To ${fromScene.name}`;

    const fromLevels = fromScene.levels?.size && fromScene.initialLevel ? [fromScene.initialLevel] : undefined;
    const toLevels = toScene.levels?.size && toScene.initialLevel ? [toScene.initialLevel] : undefined;

    const isSmart = transitMode && transitMode !== "standard";
    const reverseMode =
      transitMode === "ship-to-crew"
        ? "crew-to-ship"
        : transitMode === "crew-to-ship"
          ? "ship-to-crew"
          : transitMode;

    // 1. Create the destination Region first so we have its exact UUID
    const [toRegion] = await toScene.createEmbeddedDocuments("Region", [
      {
        name: toRegionName,
        color,
        visibility,
        ...(toLevels ? { levels: toLevels } : {}),
        shapes: [buildRegionShape(toScene, toZone)],
        flags: mcpGeneratedFlags({ batch, source: source ?? "region-link" })
      }
    ]);

    // 2. Create the source Region wired to teleport or Smart-Transit into toRegion
    const toTargetUuid = fromScene.id === toScene.id ? `Region.${toRegion.id}` : toRegion.uuid;
    const fromFlags = mcpGeneratedFlags({ batch, source: source ?? "region-link" });
    if (isSmart) {
      fromFlags[MODULE_ID].transit = {
        mode: transitMode,
        toSceneId: toScene.id,
        toRegionId: toRegion.id,
        choice: Boolean(choice),
        label: toScene.name
      };
    }

    const [fromRegion] = await fromScene.createEmbeddedDocuments("Region", [
      {
        name: fromRegionName,
        color,
        visibility,
        ...(fromLevels ? { levels: fromLevels } : {}),
        shapes: [buildRegionShape(fromScene, fromZone)],
        flags: fromFlags,
        behaviors: [
          isSmart
            ? buildSmartTransitBehavior({ name: `${transitMode}: ${toScene.name}` })
            : buildTeleportBehavior({
                name: `Teleport to ${toScene.name}`,
                destinationUuids: [toTargetUuid],
                choice
              })
        ]
      }
    ]);

    // 3. If bidirectional, wire toRegion back to fromRegion as well
    if (bidirectional) {
      const fromTargetUuid = fromScene.id === toScene.id ? `Region.${fromRegion.id}` : fromRegion.uuid;
      if (isSmart) {
        await toRegion.update({
          [`flags.${MODULE_ID}.transit`]: {
            mode: reverseMode,
            toSceneId: fromScene.id,
            toRegionId: fromRegion.id,
            choice: Boolean(choice),
            label: fromScene.name
          }
        });
      }
      await toRegion.createEmbeddedDocuments("RegionBehavior", [
        isSmart
          ? buildSmartTransitBehavior({ name: `${reverseMode}: ${fromScene.name}` })
          : buildTeleportBehavior({
              name: `Teleport to ${fromScene.name}`,
              destinationUuids: [fromTargetUuid],
              choice
            })
      ]);
    }

    return {
      linked: true,
      transitMode,
      reverseMode: bidirectional ? reverseMode : null,
      bidirectional: Boolean(bidirectional),
      choice: Boolean(choice),
      from: {
        sceneId: fromScene.id,
        sceneName: fromScene.name,
        region: summarizeRegion(fromRegion)
      },
      to: {
        sceneId: toScene.id,
        sceneName: toScene.name,
        region: summarizeRegion(toRegion)
      }
    };
  }
};
