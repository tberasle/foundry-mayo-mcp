import { MODULE_ID, resolveScene, resolveSceneCoordinates } from "../utils.mjs";

export const tokenHandlers = {
  "tokens.list": async ({ sceneId } = {}) => {
    const scene = resolveScene(sceneId);
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      tokens: scene.tokens.map((t) => ({
        id: t.id,
        name: t.name,
        actorId: t.actorId,
        x: t.x,
        y: t.y,
        width: t.width,
        height: t.height,
        disposition: t.disposition,
        hidden: t.hidden,
        elevation: t.elevation,
        level: t.level ?? null,
        ...(t.flags?.[MODULE_ID]?.cueTag ? { cueTag: t.flags[MODULE_ID].cueTag } : {})
      }))
    };
  },

  "tokens.place": async ({ sceneId, tokens = [], coordMode = "normalized" } = {}) => {
    if (!Array.isArray(tokens) || tokens.length === 0) {
      throw new Error("tokens array must contain at least one token placement.");
    }
    const scene = resolveScene(sceneId);
    const tokenDocs = [];

    for (const item of tokens) {
      const actor =
        (item.actorId ? game.actors.get(item.actorId) : null) ??
        (item.actorName
          ? game.actors.find((a) => a.name.toLowerCase() === String(item.actorName).toLowerCase())
          : null);
      if (!actor) {
        throw new Error(`Actor not found for token placement: "${item.actorId ?? item.actorName}"`);
      }

      const mode = item.coordMode ?? coordMode;
      const pos = resolveSceneCoordinates(scene, {
        x: item.x,
        y: item.y,
        coordMode: mode
      });

      const gridSize = scene.grid?.size ?? 100;
      const tokW = Number(item.width ?? actor.prototypeToken?.width ?? 1);
      const tokH = Number(item.height ?? actor.prototypeToken?.height ?? 1);
      const shouldCenter = mode === "grid" || mode === "normalized";
      const tokenX = shouldCenter ? Math.round(pos.x - (tokW * gridSize) / 2) : pos.x;
      const tokenY = shouldCenter ? Math.round(pos.y - (tokH * gridSize) / 2) : pos.y;

      const supportsLevel = Boolean(
        globalThis.CONFIG?.Token?.documentClass?.schema?.fields &&
          "level" in globalThis.CONFIG.Token.documentClass.schema.fields
      );
      const targetLevel =
        supportsLevel && scene.levels?.size
          ? (item.level ? scene.levels.get(item.level) : null) ??
            scene.levels.get(scene.initialLevel) ??
            scene.levels.contents[0] ??
            null
          : null;

      const overrides = {
        x: tokenX,
        y: tokenY,
        ...(item.name ? { name: item.name } : {}),
        ...(item.hidden !== undefined ? { hidden: Boolean(item.hidden) } : {}),
        ...(item.disposition !== undefined ? { disposition: Number(item.disposition) } : {}),
        ...(item.elevation !== undefined ? { elevation: Number(item.elevation) } : {}),
        ...(item.rotation !== undefined ? { rotation: Number(item.rotation) } : {}),
        ...(targetLevel ? { level: targetLevel.id } : {}),
        ...(targetLevel && item.elevation === undefined && Number.isFinite(Number(targetLevel.elevation?.bottom))
          ? { elevation: Number(targetLevel.elevation.bottom) }
          : {}),
        ...(item.cueTag ? { flags: { [MODULE_ID]: { cueTag: String(item.cueTag) } } } : {})
      };

      const protoDoc = await actor.getTokenDocument(overrides);
      tokenDocs.push(protoDoc.toObject());
    }

    const created = await scene.createEmbeddedDocuments("Token", tokenDocs);
    return {
      sceneId: scene.id,
      sceneName: scene.name,
      tokens: created.map((t) => ({
        id: t.id,
        name: t.name,
        actorId: t.actorId,
        x: t.x,
        y: t.y,
        hidden: t.hidden
      }))
    };
  },

  "tokens.move": async ({ sceneId, tokenId, x, y, coordMode = "normalized", animate = true } = {}) => {
    const scene = resolveScene(sceneId);
    const token = scene.tokens.get(tokenId);
    if (!token) throw new Error(`Token "${tokenId}" not found on scene "${scene.name}"`);

    const pos = resolveSceneCoordinates(scene, { x, y, coordMode });
    const gridSize = scene.grid?.size ?? 100;
    const tokW = Number(token.width ?? 1);
    const tokH = Number(token.height ?? 1);
    const shouldCenter = coordMode === "grid" || coordMode === "normalized";
    const tokenX = shouldCenter ? Math.round(pos.x - (tokW * gridSize) / 2) : pos.x;
    const tokenY = shouldCenter ? Math.round(pos.y - (tokH * gridSize) / 2) : pos.y;
    await token.update({ x: tokenX, y: tokenY }, { animate });
    return { id: token.id, name: token.name, x: token.x, y: token.y };
  },

  "tokens.update": async ({ sceneId, tokenId, updates } = {}) => {
    const scene = resolveScene(sceneId);
    const token = scene.tokens.get(tokenId);
    if (!token) throw new Error(`Token "${tokenId}" not found on scene "${scene.name}"`);
    await token.update(updates ?? {});
    return { id: token.id, name: token.name, x: token.x, y: token.y, hidden: token.hidden };
  },

  "tokens.delete": async ({ sceneId, tokenIds } = {}) => {
    const scene = resolveScene(sceneId);
    const ids = Array.isArray(tokenIds) ? tokenIds : [tokenIds].filter(Boolean);
    const deleted = await scene.deleteEmbeddedDocuments("Token", ids);
    return { deletedCount: deleted.length, deletedIds: deleted.map((d) => d.id) };
  }
};
