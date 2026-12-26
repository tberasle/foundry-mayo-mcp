import { mcpGeneratedFlags, MODULE_ID } from "../utils.mjs";

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

export const customHandlers = {
  "macros.list": async () => {
    return game.macros.contents.map((m) => ({
      id: m.id,
      name: m.name,
      type: m.type,
      scope: m.scope,
      folder: m.folder?.name ?? null
    }));
  },

  "macros.run": async ({ macroId, macroName, args } = {}) => {
    const macro =
      (macroId ? game.macros.get(macroId) : null) ??
      (macroName
        ? game.macros.find((m) => m.name.toLowerCase() === String(macroName).toLowerCase())
        : null);
    if (!macro) throw new Error(`Macro not found: "${macroId ?? macroName}"`);
    const result = await macro.execute(args ?? {});
    let serialized = null;
    if (result !== undefined) {
      try {
        serialized = JSON.parse(JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      } catch {
        serialized = String(result);
      }
    }
    return {
      executed: true,
      id: macro.id,
      name: macro.name,
      result: serialized
    };
  },

  "macros.create": async ({ name, command, type = "script", img, playerUsable = false, overwrite = false } = {}) => {
    if (!name || !command) throw new Error("name and command are required");
    const existing = overwrite
      ? game.macros.find((m) => m.name.toLowerCase() === String(name).toLowerCase())
      : null;
    if (existing) {
      await existing.update({
        command,
        type,
        ...(img ? { img } : {}),
        ...(playerUsable ? { "ownership.default": 2 } : {})
      });
      return { id: existing.id, name: existing.name, type: existing.type, action: "updated" };
    }
    const created = await Macro.create({
      name,
      type,
      command,
      ...(playerUsable ? { ownership: { default: 2 } } : {}),
      flags: mcpGeneratedFlags({ source: "macro" }),
      ...(img ? { img } : {})
    });
    return { id: created.id, name: created.name, type: created.type, action: "created" };
  },

  "macros.delete": async ({ macroId, macroName } = {}) => {
    const macro =
      (macroId ? game.macros.get(macroId) : null) ??
      (macroName
        ? game.macros.find((m) => m.name.toLowerCase() === String(macroName).toLowerCase())
        : null);
    if (!macro) throw new Error(`Macro not found: "${macroId ?? macroName}"`);
    const info = { id: macro.id, name: macro.name };
    await macro.delete();
    return { deleted: true, ...info };
  },

  /**
   * Controlled escape hatch for custom Foundry v14 API calls not yet wrapped as dedicated tools.
   * Explicitly disabled by default unless the GM enables "Allow Custom Script Execution" in Module Settings.
   */
  "custom.execute_script": async ({ script, args = {} } = {}) => {
    const allowed = game.settings.get(MODULE_ID, "allowScriptExecution");
    if (!allowed) {
      throw new Error(
        `Custom script execution is disabled. Enable "Allow Custom Script Execution" in Foundry Module Settings -> Foundry Mayo MCP Bridge if you want to run ad-hoc Foundry JS calls.`
      );
    }
    if (!script) throw new Error("script is required");

    console.info(`[${MODULE_ID}] Executing custom MCP script (${script.length} chars)`);
    const fn = new AsyncFunction("args", "game", "canvas", "foundry", "ui", "fromUuid", script);
    const result = await fn(args, game, canvas, foundry, ui, fromUuid);

    if (result === undefined) return { ok: true, result: null };
    try {
      return { ok: true, result: JSON.parse(JSON.stringify(result)) };
    } catch {
      return { ok: true, result: String(result) };
    }
  }
};
