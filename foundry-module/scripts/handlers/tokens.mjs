import { resolveScene, resolveSceneCoordinates } from "../utils.mjs";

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
        elevation: t.elevation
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

      const pos = resolveSceneCoordinates(scene, {
        x: item.x,
        y: item.y,
        coordMode: item.coordMode ?? coordMode
      });

      const overrides = {
        x: pos.x,
        y: pos.y,
        ...(item.name ? { name: item.name } : {}),
        ...(item.hidden !== undefined ? { hidden: Boolean(item.hidden) } : {}),
        ...(item.disposition !== undefined ? { disposition: Number(item.disposition) } : {}),
        ...(item.elevation !== undefined ? { elevation: Number(item.elevation) } : {}),
        ...(item.rotation !== undefined ? { rotation: Number(item.rotation) } : {})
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
    await token.update({ x: pos.x, y: pos.y }, { animate });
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
