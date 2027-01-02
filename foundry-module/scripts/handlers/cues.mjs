import { resolveScene } from "../utils.mjs";
import { cueApi } from "../cue-engine.mjs";

export const cueHandlers = {
  "cues.manage": async ({ operation = "list", sceneId, cues, cueKey, keys, replace = false, resetTriggers = true } = {}) => {
    const scene = resolveScene(sceneId);
    switch (operation) {
      case "list":
        return cueApi.listCues(scene);
      case "upsert":
        if (!Array.isArray(cues) || cues.length === 0) {
          throw new Error("cues array is required for operation='upsert'.");
        }
        return await cueApi.upsertCues(scene, cues, { replace: Boolean(replace) });
      case "trigger":
        if (!cueKey) throw new Error("cueKey is required for operation='trigger'.");
        return await cueApi.triggerCue(scene, cueKey);
      case "reset":
        return await cueApi.resetSceneBaseline(scene, { resetTriggers: Boolean(resetTriggers) });
      case "delete":
        return await cueApi.deleteCues(scene, keys ?? (cueKey ? [cueKey] : []));
      case "openDirector":
        return await cueApi.openDirector(scene);
      default:
        throw new Error(
          `Unsupported cues operation: "${operation}". Valid: list, upsert, trigger, reset, delete, openDirector.`
        );
    }
  }
};
