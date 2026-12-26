import { BaseSystemAdapter } from "./base.mjs";
import { formatDnd5eActorState, formatDnd5eActorStatblock } from "../formatters.mjs";

const SKILL_ALIASES = {
  acrobatics: "acr",
  animalhandling: "ani",
  arcana: "arc",
  athletics: "ath",
  data: "dat",
  deception: "dec",
  history: "his",
  insight: "ins",
  intimidation: "itm",
  investigation: "inv",
  medicine: "med",
  nature: "nat",
  perception: "prc",
  performance: "prf",
  persuasion: "per",
  piloting: "pil",
  religion: "rel",
  sleightofhand: "slt",
  stealth: "ste",
  survival: "sur",
  technology: "tec"
};

const SKILL_DEFAULT_ABILITY = {
  acr: "dex",
  ani: "wis",
  arc: "int",
  ath: "str",
  dat: "int",
  dec: "cha",
  his: "int",
  ins: "wis",
  itm: "cha",
  inv: "int",
  med: "wis",
  nat: "int",
  prc: "wis",
  prf: "cha",
  per: "cha",
  pil: "dex",
  rel: "int",
  slt: "dex",
  ste: "dex",
  sur: "wis",
  tec: "int"
};

function getDefaultSkillAbility(skillCode) {
  return CONFIG?.DND5E?.skills?.[skillCode]?.ability ?? SKILL_DEFAULT_ABILITY[skillCode] ?? "dex";
}

function guessActionIcon(spec, kind, isRanged = false, isSpell = false) {
  if (spec?.img) return spec.img;
  const n = String(spec?.name ?? "").toLowerCase();

  if (/\b(bow|shortbow|longbow|recurve|crossbow)\b/.test(n)) {
    return "icons/weapons/bows/shortbow-recurve-brown.webp";
  }
  if (/\b(javelin|dart)\b/.test(n)) {
    return "icons/weapons/thrown/javelin-simple.webp";
  }
  if (/\b(spear|pike|lance|halberd|glaive|trident)\b/.test(n)) {
    return "icons/weapons/polearms/spear-flared-gold.webp";
  }
  if (/\b(knife|dagger|stiletto|shiv|dirk)\b/.test(n)) {
    return "icons/weapons/daggers/dagger-curved-steel.webp";
  }
  if (/\b(staff|quarterstaff|sun-staff|rod|wand)\b/.test(n)) {
    return "icons/weapons/staves/staff-simple-brown.webp";
  }
  if (/\b(wrench|wrenchinator|hammer|maul|mace|club|baton|crowbar)\b/.test(n)) {
    return "icons/weapons/hammers/hammer-war-steel.webp";
  }
  if (/\b(axe|hatchet|cleaver)\b/.test(n)) {
    return "icons/weapons/axes/axe-battle-steel.webp";
  }
  if (/\b(grenade|bomb|explosive|mine|missile|torpedo)\b/.test(n)) {
    return "icons/weapons/thrown/bomb-fuse-black-pink.webp";
  }
  if (/\b(rifle|carbine|sniper|cannon|repeater|shotgun|scatter|railgun)\b/.test(n)) {
    return "icons/weapons/guns/gun-blunderbuss-steel.webp";
  }
  if (/\b(pistol|blaster|plasma|laser|sidearm|welder|ray)\b/.test(n)) {
    return "icons/weapons/guns/pistol-auto-tech-teal.webp";
  }
  if (/\b(sword|blade|cutlass|saber|rapier|scimitar|katana|vibro)\b/.test(n)) {
    return "icons/weapons/swords/sword-broad-crystal-paired.webp";
  }
  if (/\b(bite|claw|talon|horn|slam|tail|tentacle|fist|punch|unarmed|beak|sting)\b/.test(n)) {
    return "icons/creatures/claws/claw-talons-yellow-red.webp";
  }
  if (/\b(heal|balm|salve|mend|cure|restore|med-injector)\b/.test(n) || kind === "heal") {
    return "icons/magic/life/heart-glowing-red.webp";
  }
  if (/\b(shield|buckler|parry|ward|barrier|hardlight|escape)\b/.test(n) || kind === "reaction") {
    return "icons/skills/melee/shield-block-gray-orange.webp";
  }
  if (kind === "save") {
    return "icons/magic/sonic/explosion-shock-wave-teal.webp";
  }
  if (isSpell) {
    return "icons/magic/light/beam-rays-blue.webp";
  }
  if (kind === "legendary") {
    return "icons/magic/symbols/star-rising-purple.webp";
  }
  if (kind === "mwak" || kind === "rwak") {
    return isRanged
      ? "icons/weapons/guns/pistol-auto-tech-teal.webp"
      : "icons/weapons/swords/sword-broad-crystal-paired.webp";
  }
  return "icons/svg/aura.svg";
}

function normalizeSkillKey(raw) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  return SKILL_ALIASES[cleaned] ?? cleaned.slice(0, 3);
}

function normalizeTraitList(val) {
  if (Array.isArray(val)) {
    return { value: val.map((v) => String(v).toLowerCase()), custom: "" };
  }
  if (val && typeof val === "object") {
    return {
      value: Array.isArray(val.value) ? val.value.map((v) => String(v).toLowerCase()) : [],
      custom: val.custom ? String(val.custom) : "",
      ...(Array.isArray(val.bypasses) ? { bypasses: val.bypasses } : {})
    };
  }
  if (typeof val === "string" && val.trim()) {
    return { value: [], custom: val.trim() };
  }
  return { value: [], custom: "" };
}

function parseDamagePart(part) {
  if (!part || typeof part !== "object") return null;
  const types = Array.isArray(part.types)
    ? part.types.map((t) => String(t).toLowerCase())
    : part.type
      ? [String(part.type).toLowerCase()]
      : [];

  if (part.formula) {
    return {
      custom: { enabled: true, formula: String(part.formula) },
      types
    };
  }
  return {
    number: Number(part.number ?? 1),
    denomination: Number(part.denomination ?? 6),
    bonus: part.bonus !== undefined && part.bonus !== null ? String(part.bonus) : "",
    types
  };
}

const MOVEMENT_SPEED_KEYS = new Set(["walk", "burrow", "climb", "fly", "swim", "jump"]);
const SENSE_RANGE_KEYS = new Set(["blindsight", "darkvision", "tremorsense", "truesight", "thermalsight"]);

function isDnd5eV6() {
  const major = Number(String(globalThis.game?.system?.version ?? "").split(".")[0]);
  if (Number.isFinite(major) && major >= 6) return true;
  return Boolean(
    globalThis.CONFIG?.Actor?.dataModels?.npc?.schema?.fields?.attributes?.fields?.ac?.fields?.override
  );
}

/**
 * D&D 5e / Dark Matter 5e (dnd5e v5.3+ / v6.x) system adapter.
 * Maps friendly shorthand fields and high-level actions/traits into native Foundry
 * dnd5e system.* paths and clickable dnd5e v5 activities while preserving raw overrides.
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
      ac: sys.attributes?.ac?.value ?? sys.attributes?.ac?.override ?? sys.attributes?.ac?.flat ?? null,
      cr: sys.details?.cr ?? null,
      level: sys.details?.level ?? null,
      creatureType: sys.details?.type?.value ?? null
    };
  }

  detailActor(actor, { view = "full" } = {}) {
    if (view === "state") {
      return {
        view: "state",
        ...this.summarizeActor(actor),
        ...formatDnd5eActorState(actor)
      };
    }
    if (view === "statblock") {
      return {
        view: "statblock",
        ...this.summarizeActor(actor),
        ...formatDnd5eActorStatblock(actor)
      };
    }
    return super.detailActor(actor, { view });
  }

  _applyShorthand(systemData, shorthand) {
    if (!shorthand || typeof shorthand !== "object") return systemData;
    const out = foundry.utils.deepClone(systemData ?? {});

    if (shorthand.abilities && typeof shorthand.abilities === "object") {
      out.abilities = out.abilities ?? {};
      for (const [key, val] of Object.entries(shorthand.abilities)) {
        const k = key.toLowerCase().slice(0, 3);
        out.abilities[k] = typeof val === "number" ? { ...(out.abilities[k] ?? {}), value: val } : val;
      }
    }

    if (Array.isArray(shorthand.saves)) {
      out.abilities = out.abilities ?? {};
      for (const rawKey of shorthand.saves) {
        const k = String(rawKey).toLowerCase().slice(0, 3);
        out.abilities[k] = { ...(out.abilities[k] ?? {}), proficient: 1 };
      }
    }

    if (shorthand.skills && typeof shorthand.skills === "object") {
      out.skills = out.skills ?? {};
      for (const [rawKey, val] of Object.entries(shorthand.skills)) {
        const k = normalizeSkillKey(rawKey);
        const defaultAbility = getDefaultSkillAbility(k);
        if (typeof val === "number") {
          out.skills[k] = { value: val, ability: defaultAbility };
        } else if (val && typeof val === "object") {
          out.skills[k] = { ability: defaultAbility, ...val };
        }
      }
    }

    if (shorthand.hp !== undefined) {
      out.attributes = out.attributes ?? {};
      if (typeof shorthand.hp === "number") {
        out.attributes.hp = { value: shorthand.hp, max: shorthand.hp };
      } else if (typeof shorthand.hp === "object") {
        const hpOut = {};
        if (shorthand.hp.value !== undefined) hpOut.value = shorthand.hp.value;
        if (shorthand.hp.max !== undefined) hpOut.max = shorthand.hp.max;
        if (shorthand.hp.formula !== undefined) hpOut.formula = shorthand.hp.formula;
        out.attributes.hp = hpOut;
      }
    }

    if (shorthand.ac !== undefined) {
      out.attributes = out.attributes ?? {};
      if (typeof shorthand.ac === "number") {
        out.attributes.ac = isDnd5eV6()
          ? { override: shorthand.ac }
          : { flat: shorthand.ac, calc: "flat" };
      } else if (
        isDnd5eV6() &&
        shorthand.ac &&
        typeof shorthand.ac === "object" &&
        shorthand.ac.flat !== undefined &&
        shorthand.ac.override === undefined &&
        (shorthand.ac.calc === "flat" || !Array.isArray(shorthand.ac.calcs))
      ) {
        const acObj = { ...shorthand.ac, override: shorthand.ac.flat };
        delete acObj.calc;
        out.attributes.ac = acObj;
      } else {
        out.attributes.ac = shorthand.ac;
      }
    }

    if (shorthand.speed !== undefined) {
      out.attributes = out.attributes ?? {};
      if (isDnd5eV6()) {
        if (typeof shorthand.speed === "number") {
          out.attributes.movement = { speeds: { walk: String(shorthand.speed) }, units: "ft" };
        } else if (typeof shorthand.speed === "object") {
          const speeds = {};
          if (shorthand.speed.speeds && typeof shorthand.speed.speeds === "object") {
            for (const [k, v] of Object.entries(shorthand.speed.speeds)) {
              speeds[k] = typeof v === "number" ? String(v) : v;
            }
          }
          const mov = { units: "ft" };
          for (const [k, v] of Object.entries(shorthand.speed)) {
            if (k === "speeds") continue;
            if (MOVEMENT_SPEED_KEYS.has(k)) {
              speeds[k] = typeof v === "number" ? String(v) : v;
            } else {
              mov[k] = v;
            }
          }
          if (Object.keys(speeds).length > 0) mov.speeds = speeds;
          out.attributes.movement = mov;
        }
      } else {
        if (typeof shorthand.speed === "number") {
          out.attributes.movement = { walk: shorthand.speed, units: "ft" };
        } else if (typeof shorthand.speed === "object") {
          out.attributes.movement = { units: "ft", ...shorthand.speed };
        }
      }
    }

    if (shorthand.senses && typeof shorthand.senses === "object") {
      out.attributes = out.attributes ?? {};
      if (isDnd5eV6()) {
        const ranges =
          shorthand.senses.ranges && typeof shorthand.senses.ranges === "object"
            ? { ...shorthand.senses.ranges }
            : {};
        const senses = { units: "ft" };
        for (const [k, v] of Object.entries(shorthand.senses)) {
          if (k === "ranges") continue;
          if (SENSE_RANGE_KEYS.has(k)) {
            ranges[k] = v;
          } else {
            senses[k] = v;
          }
        }
        if (Object.keys(ranges).length > 0) senses.ranges = ranges;
        out.attributes.senses = senses;
      } else {
        out.attributes.senses = { units: "ft", ...shorthand.senses };
      }
    }

    if (shorthand.spellcasting) {
      out.attributes = out.attributes ?? {};
      if (typeof shorthand.spellcasting === "string") {
        out.attributes.spellcasting = shorthand.spellcasting.toLowerCase().slice(0, 3);
      } else if (typeof shorthand.spellcasting === "object") {
        if (shorthand.spellcasting.ability) {
          out.attributes.spellcasting = String(shorthand.spellcasting.ability).toLowerCase().slice(0, 3);
        }
        if (shorthand.spellcasting.level !== undefined) {
          const casterLevel = Number(shorthand.spellcasting.level);
          if (!isDnd5eV6()) {
            out.details = out.details ?? {};
            out.details.spellLevel = casterLevel;
          }
          out.attributes.spell = { ...(out.attributes.spell ?? {}), level: casterLevel };
        }
        if (shorthand.spellcasting.slots && typeof shorthand.spellcasting.slots === "object") {
          out.spells = out.spells ?? {};
          for (const [lvl, count] of Object.entries(shorthand.spellcasting.slots)) {
            const cleanLvl = String(lvl).replace(/[^a-z0-9]/gi, "").toLowerCase();
            if (!cleanLvl) continue;
            const key = cleanLvl.startsWith("spell") || cleanLvl === "pact" ? cleanLvl : `spell${cleanLvl}`;
            const n = Number(count);
            out.spells[key] = { value: n, max: n, override: n };
          }
        }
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

    if (shorthand.creatureType !== undefined || shorthand.subtype !== undefined) {
      out.details = out.details ?? {};
      const baseType =
        typeof shorthand.creatureType === "string"
          ? { value: shorthand.creatureType.toLowerCase() }
          : shorthand.creatureType && typeof shorthand.creatureType === "object"
            ? { ...shorthand.creatureType }
            : { ...(out.details.type ?? {}) };
      if (shorthand.subtype !== undefined) {
        baseType.subtype = String(shorthand.subtype);
      }
      out.details.type = baseType;
    }

    if (shorthand.size !== undefined) {
      out.traits = out.traits ?? {};
      out.traits.size = String(shorthand.size);
    }

    if (shorthand.di !== undefined) {
      out.traits = out.traits ?? {};
      out.traits.di = normalizeTraitList(shorthand.di);
    }
    if (shorthand.dr !== undefined) {
      out.traits = out.traits ?? {};
      out.traits.dr = normalizeTraitList(shorthand.dr);
    }
    if (shorthand.dv !== undefined) {
      out.traits = out.traits ?? {};
      out.traits.dv = normalizeTraitList(shorthand.dv);
    }
    if (shorthand.ci !== undefined) {
      out.traits = out.traits ?? {};
      out.traits.ci = normalizeTraitList(shorthand.ci);
    }

    if (shorthand.languages !== undefined) {
      out.traits = out.traits ?? {};
      if (Array.isArray(shorthand.languages)) {
        out.traits.languages = { value: shorthand.languages.map((l) => String(l).toLowerCase()), custom: "" };
      } else if (typeof shorthand.languages === "string") {
        out.traits.languages = { value: [], custom: shorthand.languages };
      } else if (typeof shorthand.languages === "object") {
        const langObj = {
          value: Array.isArray(shorthand.languages.value)
            ? shorthand.languages.value.map((l) => String(l).toLowerCase())
            : [],
          custom: shorthand.languages.custom ? String(shorthand.languages.custom) : ""
        };
        if (shorthand.languages.telepathy) {
          langObj.communication = {
            telepathy: {
              value: Number(shorthand.languages.telepathy),
              units: shorthand.languages.telepathyUnits || "ft"
            }
          };
        }
        out.traits.languages = langObj;
      }
    }

    if (shorthand.biography !== undefined) {
      out.details = out.details ?? {};
      const cleanedBio = String(shorthand.biography).replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n");
      out.details.biography = { value: cleanedBio };
    }

    return out;
  }

  /**
   * Converts clean high-level action/trait specs into native Foundry dnd5e v5.3+
   * Item documents with clickable `system.activities`.
   */
  buildItemsFromActions(actions = []) {
    if (!Array.isArray(actions) || actions.length === 0) return [];
    const items = [];

    for (const spec of actions) {
      if (!spec || !spec.name) continue;
      const kind = String(spec.kind ?? "trait").toLowerCase();
      const rawDesc = spec.description ? String(spec.description).replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n") : "";
      const descHtml = spec.descriptionHtml ?? (rawDesc ? `<p>${rawDesc.replace(/\n+/g, "</p><p>")}</p>` : "");

      const uses = {};
      if (spec.uses) {
        uses.max = String(spec.uses.max ?? 1);
        uses.spent = 0;
        uses.recovery = [
          {
            period: spec.uses.period ?? "lr",
            type: "recoverAll",
            ...(spec.uses.formula ? { formula: String(spec.uses.formula) } : {})
          }
        ];
      } else if (spec.recharge !== undefined && spec.recharge !== null) {
        uses.max = "1";
        uses.spent = 0;
        uses.recovery = [{ period: "recharge", formula: String(spec.recharge), type: "recoverAll" }];
      }

      if (kind === "mwak" || kind === "rwak" || kind === "msak" || kind === "rsak") {
        const isRanged = kind === "rwak" || kind === "rsak";
        const isSpell = kind === "msak" || kind === "rsak";
        const actId = foundry.utils.randomID();

        const rawParts = Array.isArray(spec.damage) ? spec.damage : spec.damage ? [spec.damage] : [];
        const parsedParts = rawParts.map(parseDamagePart).filter(Boolean);
        const basePart = parsedParts[0] ?? null;
        const extraParts = parsedParts.slice(1);

        const attackConfig = {
          ability: spec.ability ? String(spec.ability).toLowerCase().slice(0, 3) : "",
          bonus: spec.toHit !== undefined ? String(spec.toHit) : "",
          flat: spec.toHit !== undefined,
          type: {
            value: isRanged ? "ranged" : "melee",
            classification: isSpell ? "spell" : "weapon"
          }
        };

        const rangeObj = isRanged
          ? { value: Number(spec.range ?? 60), long: spec.longRange ? Number(spec.longRange) : null, units: "ft" }
          : { reach: Number(spec.reach ?? 5), units: "ft" };

        const isWeaponItem = !isSpell && spec.itemType !== "feat";
        if (isWeaponItem) {
          items.push({
            name: spec.name,
            type: "weapon",
            img: guessActionIcon(spec, kind, isRanged, isSpell),
            system: {
              description: { value: descHtml },
              equipped: true,
              proficient: 1,
              type: {
                value: spec.weaponType || (isRanged ? "simpleR" : "simpleM")
              },
              range: rangeObj,
              damage: basePart
                ? {
                    base: basePart
                  }
                : undefined,
              ...(Object.keys(uses).length ? { uses } : {}),
              activities: {
                [actId]: {
                  _id: actId,
                  type: "attack",
                  name: "",
                  activation: {
                    type: spec.activation || "action",
                    value: Number(spec.activationCost ?? 1)
                  },
                  attack: attackConfig,
                  damage: {
                    includeBase: true,
                    parts: extraParts
                  }
                }
              }
            }
          });
        } else {
          items.push({
            name: spec.name,
            type: "feat",
            img: guessActionIcon(spec, kind, isRanged, isSpell),
            system: {
              description: { value: descHtml },
              type: { value: "monster" },
              ...(Object.keys(uses).length ? { uses } : {}),
              activities: {
                [actId]: {
                  _id: actId,
                  type: "attack",
                  name: "",
                  activation: {
                    type: spec.activation || "action",
                    value: Number(spec.activationCost ?? 1)
                  },
                  range: isRanged
                    ? { value: Number(spec.range ?? 60), units: "ft", override: true }
                    : { value: Number(spec.reach ?? 5), units: "ft", override: true },
                  attack: attackConfig,
                  damage: {
                    parts: parsedParts
                  }
                }
              }
            }
          });
        }
        continue;
      }

      if (kind === "save") {
        const actId = foundry.utils.randomID();
        const rawParts = Array.isArray(spec.damage) ? spec.damage : spec.damage ? [spec.damage] : [];
        const parsedParts = rawParts.map(parseDamagePart).filter(Boolean);
        const saveAbilities = Array.isArray(spec.saveAbility)
          ? spec.saveAbility.map((a) => String(a).toLowerCase().slice(0, 3))
          : [String(spec.saveAbility ?? "dex").toLowerCase().slice(0, 3)];

        items.push({
          name: spec.name,
          type: "feat",
          img: guessActionIcon(spec, kind, false, false),
          system: {
            description: { value: descHtml },
            type: { value: "monster" },
            ...(Object.keys(uses).length ? { uses } : {}),
            activities: {
              [actId]: {
                _id: actId,
                type: "save",
                name: "",
                activation: {
                  type: spec.activation || "action",
                  value: Number(spec.activationCost ?? 1)
                },
                save: {
                  ability: saveAbilities,
                  dc: {
                    calculation: "",
                    formula: String(spec.saveDc ?? 13)
                  }
                },
                damage: {
                  onSave: spec.onSave ?? "half",
                  parts: parsedParts
                }
              }
            }
          }
        });
        continue;
      }

      if (kind === "heal") {
        const actId = foundry.utils.randomID();
        const rawHeal = spec.healing ?? spec.damage ?? { number: 2, denomination: 6, type: "healing" };
        const healEntry = Array.isArray(rawHeal) ? rawHeal[0] : rawHeal;
        const healSpec = parseDamagePart(healEntry ?? { number: 2, denomination: 6, type: "healing" });
        if (healSpec && (!healSpec.types || healSpec.types.length === 0)) {
          healSpec.types = ["healing"];
        }
        items.push({
          name: spec.name,
          type: "feat",
          img: guessActionIcon(spec, "heal", false, false),
          system: {
            description: { value: descHtml },
            type: { value: "monster" },
            ...(Object.keys(uses).length ? { uses } : {}),
            activities: {
              [actId]: {
                _id: actId,
                type: "heal",
                name: "",
                activation: {
                  type: spec.activation || "action",
                  value: Number(spec.activationCost ?? 1)
                },
                healing: healSpec
              }
            }
          }
        });
        continue;
      }

      // trait | action | bonus | reaction | legendary
      const isPassive = kind === "trait" && !spec.activation;
      const featData = {
        name: spec.name,
        type: "feat",
        img: guessActionIcon(spec, kind, false, false),
        system: {
          description: { value: descHtml },
          type: { value: "monster" },
          ...(Object.keys(uses).length ? { uses } : {})
        }
      };

      if (!isPassive) {
        const actId = foundry.utils.randomID();
        featData.system.activities = {
          [actId]: {
            _id: actId,
            type: "utility",
            name: "",
            activation: {
              type: spec.activation || (kind === "trait" ? "special" : kind),
              value: Number(spec.activationCost ?? 1)
            }
          }
        };
      }

      items.push(featData);
    }

    return items;
  }

  buildActorData(params) {
    const data = super.buildActorData(params);
    if (params.shorthand) {
      const mapped = this._applyShorthand({}, params.shorthand);
      if (mapped.attributes?.hp && typeof mapped.attributes.hp === "object") {
        const hp = mapped.attributes.hp;
        if (hp.value === undefined && hp.max !== undefined) hp.value = hp.max;
        if (hp.max === undefined && hp.value !== undefined) hp.max = hp.value;
      }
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
