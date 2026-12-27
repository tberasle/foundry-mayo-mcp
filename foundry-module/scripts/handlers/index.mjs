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
  const handler = HANDLERS.get(action);
  if (!handler) {
    throw new Error(`Unknown action "${action}". Registered actions: ${listRegisteredActions().join(", ")}`);
  }
  return await handler(params ?? {});
}
