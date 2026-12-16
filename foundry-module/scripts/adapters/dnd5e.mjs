import { BaseSystemAdapter } from "./base.mjs";

/**
 * D&D 5e / Dark Matter 5e system adapter.
 * Maps friendly shorthand fields (abilities, hp, ac, cr, speed, biography, etc.)
 * into Foundry dnd5e system.* paths while preserving any raw system overrides
 * (such as Dark Matter sci-fi skills, ships, cyberware, or custom flags).
 */
export class Dnd5eSystemAdapter extends BaseSystemAdapter {
  get id() {
    return "dnd5e";
  }

  get defaultActorType() {
    return "npc";
  }

  summarizeActor(actor) {
    const base = super.summarizeActor(actor);
    const sys = actor.system ?? {};
    return {
      ...base,
      hp: sys.attributes?.hp
        ? { value: sys.attributes.hp.value, max: sys.attributes.hp.max, temp: sys.attributes.hp.temp ?? 0 }
        : null,
      ac: sys.attributes?.ac?.value ?? sys.attributes?.ac?.flat ?? null,
      cr: sys.details?.cr ?? null,
      level: sys.details?.level ?? null,
      creatureType: sys.details?.type?.value ?? null
    };
  }

  _applyShorthand(systemData, shorthand) {
    if (!shorthand || typeof shorthand !== "object") return systemData;
    const out = foundry.utils.deepClone(systemData ?? {});

    if (shorthand.abilities && typeof shorthand.abilities === "object") {
      out.abilities = out.abilities ?? {};
      for (const [key, val] of Object.entries(shorthand.abilities)) {
        const k = key.toLowerCase().slice(0, 3);
        out.abilities[k] = typeof val === "number" ? { value: val } : val;
      }
    }

    if (shorthand.hp !== undefined) {
      out.attributes = out.attributes ?? {};
      if (typeof shorthand.hp === "number") {
        out.attributes.hp = { value: shorthand.hp, max: shorthand.hp };
      } else if (typeof shorthand.hp === "object") {
        out.attributes.hp = {
          value: shorthand.hp.value ?? shorthand.hp.max ?? 10,
          max: shorthand.hp.max ?? shorthand.hp.value ?? 10,
          formula: shorthand.hp.formula ?? ""
        };
      }
    }

    if (shorthand.ac !== undefined) {
      out.attributes = out.attributes ?? {};
      out.attributes.ac =
        typeof shorthand.ac === "number"
          ? { flat: shorthand.ac, calc: "flat" }
          : shorthand.ac;
    }

    if (shorthand.speed !== undefined) {
      out.attributes = out.attributes ?? {};
      if (typeof shorthand.speed === "number") {
        out.attributes.movement = { walk: shorthand.speed, units: "ft" };
      } else if (typeof shorthand.speed === "object") {
        out.attributes.movement = { units: "ft", ...shorthand.speed };
      }
    }

    if (shorthand.cr !== undefined) {
      out.details = out.details ?? {};
      out.details.cr = Number(shorthand.cr);
    }

    if (shorthand.alignment !== undefined) {
      out.details = out.details ?? {};
      out.details.alignment = String(shorthand.alignment);
    }

    if (shorthand.creatureType !== undefined) {
      out.details = out.details ?? {};
      out.details.type =
        typeof shorthand.creatureType === "string"
          ? { value: shorthand.creatureType.toLowerCase() }
          : shorthand.creatureType;
    }

    if (shorthand.size !== undefined) {
      out.traits = out.traits ?? {};
      out.traits.size = String(shorthand.size);
    }

    if (shorthand.biography !== undefined) {
      out.details = out.details ?? {};
      out.details.biography = { value: String(shorthand.biography) };
    }

    if (shorthand.senses && typeof shorthand.senses === "object") {
      out.attributes = out.attributes ?? {};
      out.attributes.senses = { units: "ft", ...shorthand.senses };
    }

    return out;
  }

  buildActorData(params) {
    const data = super.buildActorData(params);
    if (params.shorthand) {
      const mapped = this._applyShorthand({}, params.shorthand);
      data.system = foundry.utils.mergeObject(mapped, data.system ?? {}, { inplace: false });
    }
    return data;
  }

  buildActorUpdate(params) {
    const update = super.buildActorUpdate(params);
    if (params.shorthand) {
      const mapped = this._applyShorthand({}, params.shorthand);
      update.system = foundry.utils.mergeObject(mapped, update.system ?? {}, { inplace: false });
    }
    return update;
  }
}
