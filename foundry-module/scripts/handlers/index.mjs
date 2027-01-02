import { worldHandlers } from "./world.mjs";
import { fileHandlers } from "./files.mjs";
import { folderHandlers } from "./folders.mjs";
import { sceneHandlers } from "./scenes.mjs";
import { regionHandlers } from "./regions.mjs";
import { noteHandlers } from "./notes.mjs";
import { journalHandlers } from "./journals.mjs";
import { actorHandlers } from "./actors.mjs";
import { tokenHandlers } from "./tokens.mjs";
import { compendiumHandlers } from "./compendiums.mjs";
import { playlistHandlers } from "./playlists.mjs";
import { rolltableHandlers } from "./rolltables.mjs";
import { levelHandlers } from "./levels.mjs";
import { sensorHandlers } from "./sensors.mjs";
import { broadcastHandlers } from "./broadcast.mjs";
import { cueHandlers } from "./cues.mjs";
import { customHandlers } from "./custom.mjs";

const HANDLERS = new Map(
  Object.entries({
    ...worldHandlers,
    ...fileHandlers,
    ...folderHandlers,
    ...sceneHandlers,
    ...regionHandlers,
    ...noteHandlers,
    ...journalHandlers,
    ...actorHandlers,
    ...tokenHandlers,
    ...compendiumHandlers,
    ...playlistHandlers,
    ...rolltableHandlers,
    ...levelHandlers,
    ...sensorHandlers,
    ...broadcastHandlers,
    ...cueHandlers,
    ...customHandlers
  })
);

/**
 * Register a custom action handler at runtime (from macros or extension modules).
 */
export function registerCustomHandler(action, fn) {
  if (typeof action !== "string" || typeof fn !== "function") {
    throw new Error("registerCustomHandler(action, fn) requires a string action and async function.");
  }
  HANDLERS.set(action, fn);
}

export function listRegisteredActions() {
  return Array.from(HANDLERS.keys()).sort();
}

export async function handleAction(action, params) {
  if (action === "batch.execute") {
    const calls = Array.isArray(params?.calls) ? params.calls : [];
    if (calls.length === 0) throw new Error("calls array is required for batch.execute.");
    if (calls.length > 50) throw new Error("batch.execute supports at most 50 calls per request.");
    const stopOnError = Boolean(params?.stopOnError);
    const results = [];
    let okCount = 0;
    let errorCount = 0;
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      const subAction = String(call?.action ?? "");
      if (!subAction || subAction === "batch.execute") {
        errorCount++;
        results.push({ index: i, action: subAction, ok: false, error: "Invalid or recursive batch action." });
        if (stopOnError) break;
        continue;
      }
      try {
        const res = await handleAction(subAction, call?.params ?? {});
        okCount++;
        results.push({ index: i, action: subAction, ok: true, result: res });
      } catch (err) {
        errorCount++;
        results.push({ index: i, action: subAction, ok: false, error: err?.message ?? String(err) });
        if (stopOnError) break;
      }
    }
    return { count: results.length, okCount, errorCount, results };
  }
  const handler = HANDLERS.get(action);
  if (!handler) {
    throw new Error(`Unknown action "${action}". Registered actions: ${listRegisteredActions().join(", ")}`);
  }
  return await handler(params ?? {});
}
