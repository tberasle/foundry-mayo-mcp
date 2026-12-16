import { BaseSystemAdapter } from "./base.mjs";
import { Dnd5eSystemAdapter } from "./dnd5e.mjs";

const ADAPTER_REGISTRY = new Map([
  ["dnd5e", () => new Dnd5eSystemAdapter()]
]);

let cachedAdapter = null;

/**
 * Register a custom system adapter at runtime (makes adding PF2e, SWADE, etc. effortless).
 */
export function registerSystemAdapter(systemId, factory) {
  ADAPTER_REGISTRY.set(systemId, factory);
  cachedAdapter = null;
}

/**
 * Resolve the active adapter for the current Foundry world's game system.
 */
export function getSystemAdapter() {
  if (cachedAdapter) return cachedAdapter;
  const sysId = game.system?.id ?? "";
  const factory = ADAPTER_REGISTRY.get(sysId);
  cachedAdapter = factory ? factory() : new BaseSystemAdapter();
  return cachedAdapter;
}
