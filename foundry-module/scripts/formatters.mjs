/**
 * Pure zero-dependency formatting, preset expansion, and document-change helpers.
 * No `game` or `foundry` globals are referenced here so this module can be imported
 * directly by Node.js verification scripts as well as Foundry VTT v14 handlers.
 */

const NAMED_HTML_ENTITIES = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  times: "×",
  minus: "−"
};

function decodeHtmlEntities(str) {
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _;
    })
    .replace(/&([a-zA-Z]+);/g, (match, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, key)
        ? NAMED_HTML_ENTITIES[key]
        : match;
    });
}

/**
 * Losslessly convert HTML to readable plain text. NEVER truncates content.
 */
export function htmlToPlainText(html) {
  if (html === null || html === undefined) return "";
  const raw = String(html);
  if (!raw) return "";

  let text = raw
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  text = decodeHtmlEntities(text);

  const lines = text.split(/\r?\n/).map((line) => line.replace(/[ \t\f\v]+/g, " ").trim());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Parse an ISO timestamp string, numeric string, or finite epoch ms number into epoch ms.
 * Returns null if empty/nullish; throws a descriptive Error if invalid.
 */
export function parseSinceMs(since) {
  if (since === undefined || since === null || since === "") return null;
  if (typeof since === "number") {
    if (!Number.isFinite(since)) {
      throw new Error(`Invalid timestamp number: ${since}`);
    }
    return since;
  }
  const str = String(since).trim();
  if (!str) return null;
  if (/^-?\d+(\.\d+)?$/.test(str)) {
    const num = Number(str);
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid numeric timestamp string: "${since}"`);
    }
    return num;
  }
  const parsed = Date.parse(str);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid timestamp "${since}". Expected ISO-8601 string or epoch milliseconds.`);
  }
  return parsed;
}

function extractRollDice(roll) {
  const sourceDice = Array.isArray(roll?.dice)
    ? roll.dice
    : Array.isArray(roll?.terms)
      ? roll.terms.filter((t) => t && Number.isFinite(t.faces) && Array.isArray(t.results))
      : [];
  const dice = [];
  for (const d of sourceDice) {
    if (!Array.isArray(d?.results) || d.results.length === 0) continue;
    dice.push({
      faces: d.faces,
      results: d.results.map((r) => (r.active === false ? { r: r.result, dropped: true } : r.result))
    });
  }
  return dice;
}

function extractDnd5eChatMeta(flags) {
  const d5 = flags?.dnd5e;
  if (!d5 || typeof d5 !== "object") return null;
  const meta = {};
  const copyKeys = (src, keys, prefix = "") => {
    if (!src || typeof src !== "object") return;
    for (const k of keys) {
      const val = src[k];
      if (val !== undefined && val !== null && val !== "") {
        meta[prefix ? `${prefix}${k[0].toUpperCase()}${k.slice(1)}` : k] = val;
      }
    }
  };

  if (d5.roll && typeof d5.roll === "object") {
    copyKeys(d5.roll, ["type", "skillId", "abilityId", "toolId", "itemId", "itemUuid", "spellLevel", "attackMode"]);
  }
  if (d5.use && typeof d5.use === "object") {
    copyKeys(d5.use, ["type", "itemId", "itemUuid", "spellLevel", "consumed"]);
  }
  if (d5.activity && typeof d5.activity === "object") {
    copyKeys(d5.activity, ["type", "id", "uuid"], "activity");
  }
  if (d5.item && typeof d5.item === "object") {
    copyKeys(d5.item, ["id", "type", "uuid"], "item");
  }
  return Object.keys(meta).length > 0 ? meta : null;
}

/**
 * Format a Foundry ChatMessage losslessly: strips HTML markup (when contentMode="text")
 * without truncating words, preserves structured roll/dice/crit/target/whisper/dnd5e metadata,
 * and drops the duplicate numeric `timestamp` (keeping `isoTime`).
 */
export function formatChatMessage(m, { contentMode = "text", resolveUserName } = {}) {
  const whisperIds = Array.isArray(m.whisper) ? m.whisper : [];
  const isWhisper = whisperIds.length > 0;

  const rolls = (m.rolls ?? []).map((r) => {
    const out = {
      formula: r.formula,
      total: r.total
    };
    const dice = extractRollDice(r);
    if (dice.length > 0) out.dice = dice;
    if (r.isCritical) out.isCritical = true;
    if (r.isFumble) out.isFumble = true;
    if (typeof r.options?.target === "number") out.target = r.options.target;
    return out;
  });

  const meta = extractDnd5eChatMeta(m.flags);
  const content =
    contentMode === "html" ? (m.content || "") : htmlToPlainText(m.content || "");

  const formatted = {
    id: m.id,
    isoTime: new Date(m.timestamp).toISOString(),
    speaker: m.speaker?.alias || m.author?.name || "Unknown",
    flavor: m.flavor || "",
    content,
    rolls,
    isWhisper
  };
  if (isWhisper) {
    formatted.whisperTo = whisperIds.map((id) => (resolveUserName ? resolveUserName(id) : id));
  }
  if (meta) {
    formatted.meta = meta;
  }
  return formatted;
}

/**
 * Losslessly deduplicates identical repeated dnd5e item/spell rule card descriptions
 * within a batch of formatted chat messages. Keeps full content on first occurrence of an
 * identical (itemUuid, content) pair and replaces subsequent repeats with a compact pointer
 * while preserving every roll, target, crit, whisper, speaker, timestamp, and flavor field.
 */
export function dedupeChatCards(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages ?? [];
  const seen = new Map(); // key -> first message id
  return messages.map((m) => {
    const content = typeof m?.content === "string" ? m.content : "";
    const itemKey = m?.meta?.itemUuid || m?.meta?.itemId || m?.meta?.activityUuid || null;
    if (!itemKey || content.length < 180) return m;
    const sig = `${itemKey}::${content}`;
    const firstId = seen.get(sig);
    if (firstId) {
      return {
        ...m,
        content: `[repeat item card: see ${firstId}]`,
        cardRepeatedFrom: firstId
      };
    }
    seen.set(sig, m.id);
    return m;
  });
}

/**
 * Convert live Foundry v14 values (including `Set` and `Map` on DataModel fields)
 * into plain JSON-safe values so `JSON.stringify` never turns a `Set` into `{}`.
 */
export function toPlainJson(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t !== "object") return value;
  if (depth >= 12) return undefined;

  if (
    typeof value.documentName === "string" &&
    typeof value.uuid === "string" &&
    typeof value.toObject === "function"
  ) {
    return {
      uuid: value.uuid,
      id: value.id ?? value._id ?? null,
      name: value.name ?? null,
      documentName: value.documentName
    };
  }

  if (value instanceof Set) {
    return Array.from(value, (v) => toPlainJson(v, seen, depth + 1));
  }
  if (value instanceof Map) {
    const out = {};
    for (const [k, v] of value.entries()) {
      out[String(k)] = toPlainJson(v, seen, depth + 1);
    }
    return out;
  }
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((v) => toPlainJson(v, seen, depth + 1));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "function" || v === undefined) continue;
      out[k] = toPlainJson(v, seen, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

const BOOKKEEPING_KEYS = new Set(["_stats", "ownership", "sort"]);

function cloneWithoutBookkeeping(value, stripEmbedded = false) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (stripEmbedded ? cloneWithoutBookkeeping(item, false) : toPlainJson(item)));
  }
  if (value instanceof Set || value instanceof Map) {
    return toPlainJson(value);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (BOOKKEEPING_KEYS.has(k) || typeof v === "function" || v === undefined) continue;
    if (stripEmbedded && (k === "items" || k === "effects" || k === "pages") && Array.isArray(v)) {
      out[k] = v.map((emb) => cloneWithoutBookkeeping(emb, false));
    } else {
      out[k] = toPlainJson(v);
    }
  }
  return out;
}

/**
 * Pure deep-copy helper removing ONLY Foundry internal bookkeeping (`_stats`, `ownership`, `sort`)
 * at the top level and inside embedded `items`, `effects`, and `pages` arrays.
 * Preserves all `system`, `flags`, `prototypeToken`, `activities`, `text`, and other game data.
 */
export function stripFoundryBookkeeping(obj) {
  if (obj === null || typeof obj !== "object") return obj;
  return cloneWithoutBookkeeping(obj, true);
}

/**
 * Safe dot-path reader (e.g., getByPath(doc, "system.details.cr")).
 */
export function getByPath(obj, dotPath) {
  if (!obj || typeof obj !== "object" || !dotPath) return undefined;
  const parts = String(dotPath).split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function getCollectionArray(col) {
  if (!col) return [];
  if (Array.isArray(col)) return col;
  if (Array.isArray(col.contents)) return col.contents;
  if (typeof col[Symbol.iterator] === "function") return Array.from(col);
  return [];
}

function extractItemUses(sys) {
  const uses = sys?.uses;
  if (!uses || typeof uses !== "object") return undefined;
  const max = uses.max;
  if (max === undefined || max === null || max === "" || max === 0 || max === "0") return undefined;
  const out = { max };
  if (uses.value !== undefined && uses.value !== null) {
    out.value = uses.value;
  } else if (uses.spent !== undefined && Number.isFinite(Number(max))) {
    out.value = Number(max) - Number(uses.spent ?? 0);
  }
  if (uses.spent !== undefined && uses.spent !== null) {
    out.spent = uses.spent;
  }
  if (uses.per || uses.period) {
    out.period = uses.per ?? uses.period;
  }
  return out;
}

/**
 * Detect the active dnd5e default currency denomination (e.g. "cr" in Dark Matter 5e, "gp" in standard 5e).
 */
export function getDefaultCurrencyDenomination() {
  const dnd5e = globalThis.CONFIG?.DND5E;
  if (typeof dnd5e?.defaultCurrency === "string" && dnd5e.defaultCurrency) {
    return dnd5e.defaultCurrency;
  }
  const currencies = dnd5e?.currencies;
  if (currencies && typeof currencies === "object") {
    if ("gp" in currencies) return "gp";
    if ("cr" in currencies) return "cr";
    const first = Object.keys(currencies)[0];
    if (first) return first;
  }
  return "gp";
}

function extractItemPrice(sys) {
  const p = sys?.price;
  if (!p || typeof p !== "object") return undefined;
  if (p.value === undefined || p.value === null || p.value === 0) return undefined;
  return {
    value: p.value,
    denomination: p.denomination ?? getDefaultCurrencyDenomination()
  };
}

function extractActiveSpells(spellsObj) {
  if (!spellsObj || typeof spellsObj !== "object") return {};
  const out = {};
  for (const [k, slot] of Object.entries(spellsObj)) {
    if (!slot || typeof slot !== "object") continue;
    const max = Number(slot.max ?? 0);
    const value = Number(slot.value ?? 0);
    const override = Number(slot.override ?? 0);
    if (max > 0 || value > 0 || override > 0) {
      out[k] = {
        value: slot.value ?? 0,
        max: slot.max ?? 0,
        ...(slot.override ? { override: slot.override } : {}),
        ...(slot.level !== undefined ? { level: slot.level } : {})
      };
    }
  }
  return out;
}

function extractActiveResources(resObj) {
  if (!resObj || typeof resObj !== "object") return {};
  const out = {};
  for (const [k, res] of Object.entries(resObj)) {
    if (!res || typeof res !== "object") continue;
    const hasLabel = Boolean(res.label);
    const max = Number(res.max ?? 0);
    const value = Number(res.value ?? 0);
    if (hasLabel || max > 0 || value > 0) {
      out[k] = {
        ...(res.label ? { label: res.label } : {}),
        value: res.value ?? 0,
        max: res.max ?? 0
      };
    }
  }
  return out;
}

function extractEffectSummary(effects) {
  return getCollectionArray(effects).map((e) => {
    const statuses = e.statuses
      ? Array.isArray(e.statuses)
        ? e.statuses
        : Array.from(e.statuses)
      : [];
    return {
      id: e.id ?? e._id,
      name: e.name,
      disabled: Boolean(e.disabled),
      ...(statuses.length > 0 ? { statuses } : {})
    };
  });
}

function formatDamagePartHint(p) {
  if (!p || typeof p !== "object") return "";
  if (p.custom?.enabled && p.custom.formula) return String(p.custom.formula);
  if (p.formula) return String(p.formula);
  if (p.number === undefined || p.number === null || p.number === "") return "";
  return `${p.number}d${p.denomination ?? 6}${p.bonus ? `+${p.bonus}` : ""}`;
}

function summarizeItemActionHints(sys) {
  const hints = {};
  if (sys?.damage?.base) {
    const formatted = formatDamagePartHint(sys.damage.base);
    if (formatted) hints.damage = formatted;
  } else if (Array.isArray(sys?.damage?.parts) && sys.damage.parts.length > 0) {
    hints.damage = sys.damage.parts.map((p) => (Array.isArray(p) ? p.join(" ") : String(p))).join("; ");
  }
  if (sys?.save?.dc || sys?.save?.ability) {
    hints.save = {
      ...(sys.save.ability ? { ability: toPlainJson(sys.save.ability) } : {}),
      ...(sys.save.dc ? { dc: sys.save.dc } : {})
    };
  }
  if (sys?.activities && typeof sys.activities === "object") {
    const actList =
      sys.activities instanceof Map || typeof sys.activities.values === "function"
        ? Array.from(sys.activities.values())
        : Object.values(sys.activities);
    const actSummaries = [];
    for (const act of actList) {
      if (!act || typeof act !== "object") continue;
      const dc = act.save?.dc?.value ?? act.save?.dc?.formula;
      if (dc || act.damage?.parts?.length) {
        const entry = { type: act.type ?? "activity" };
        if (act.name) entry.name = act.name;
        if (dc) entry.dc = dc;
        if (act.save?.ability) entry.save = toPlainJson(act.save.ability);
        if (Array.isArray(act.damage?.parts) && act.damage.parts.length > 0) {
          const dmg = act.damage.parts.map(formatDamagePartHint).filter(Boolean).join("+");
          if (dmg) entry.damage = dmg;
        }
        actSummaries.push(entry);
      }
    }
    if (actSummaries.length > 0 && !hints.damage && !hints.save) {
      hints.activities = actSummaries;
    }
  }
  return hints;
}

/**
 * Post-session state view for a dnd5e / Dark Matter actor (PC, NPC, or ship/vehicle).
 * Smaller than raw `system`, yet MORE complete for tracking inventory qty, uses,
 * equipped/attuned state, prepared spells, currency, death saves, and spell slots.
 */
export function formatDnd5eActorState(actor) {
  const sys = actor.system ?? {};
  const hpRaw = sys.attributes?.hp;
  const hp = hpRaw
    ? {
        value: hpRaw.value ?? null,
        max: hpRaw.max ?? null,
        temp: hpRaw.temp ?? 0,
        tempmax: hpRaw.tempmax ?? 0
      }
    : null;

  const deathRaw = sys.attributes?.death;
  const death = deathRaw
    ? { success: deathRaw.success ?? 0, failure: deathRaw.failure ?? 0 }
    : undefined;

  const xpRaw = sys.details?.xp;
  const xp = xpRaw ? { value: xpRaw.value ?? 0, max: xpRaw.max ?? null } : undefined;

  const statuses = actor.statuses
    ? Array.isArray(actor.statuses)
      ? actor.statuses
      : Array.from(actor.statuses)
    : [];

  const items = getCollectionArray(actor.items).map((item) => {
    const isys = item.system ?? {};
    const out = {
      id: item.id ?? item._id,
      name: item.name,
      type: item.type
    };
    if (isys.quantity !== undefined) out.quantity = isys.quantity;
    const uses = extractItemUses(isys);
    if (uses) out.uses = uses;
    if (typeof isys.equipped === "boolean") out.equipped = isys.equipped;
    const attuned = Boolean(
      isys.attuned || isys.attunement === 2 || isys.attunement === "attuned"
    );
    if (attuned) out.attuned = true;
    if (item.type === "spell") {
      if (isys.preparation && typeof isys.preparation === "object") {
        out.prepared = {
          mode: isys.preparation.mode,
          prepared: Boolean(isys.preparation.prepared)
        };
      } else if (isys.prepared !== undefined || isys.method) {
        if (isys.method) {
          out.prepared = { method: isys.method, prepared: isys.prepared ?? 0 };
        } else if (typeof isys.prepared === "number") {
          out.prepared = isys.prepared;
        } else {
          out.prepared = Boolean(isys.prepared);
        }
      }
    }
    const price = extractItemPrice(isys);
    if (price) out.price = price;
    return out;
  });

  const rawCurrency = sys.currency ? toPlainJson(sys.currency) : null;
  const sourceCurrency = actor._source?.system?.currency;
  let currency = rawCurrency;
  if (sourceCurrency && typeof sourceCurrency === "object") {
    for (const [denom, val] of Object.entries(sourceCurrency)) {
      if (currency && Object.prototype.hasOwnProperty.call(currency, denom)) continue;
      if (typeof val === "number" && val !== 0) {
        if (!currency) currency = {};
        currency[denom] = val;
      }
    }
  }

  const state = {
    hp,
    ac: sys.attributes?.ac?.value ?? sys.attributes?.ac?.override ?? sys.attributes?.ac?.flat ?? null,
    ...(death !== undefined ? { death } : {}),
    exhaustion: sys.attributes?.exhaustion ?? 0,
    ...(sys.attributes?.inspiration !== undefined
      ? { inspiration: Boolean(sys.attributes.inspiration) }
      : {}),
    level: sys.details?.level ?? null,
    ...(xp !== undefined ? { xp } : {}),
    currency,
    spells: extractActiveSpells(sys.spells),
    resources: extractActiveResources(sys.resources),
    statuses,
    effects: extractEffectSummary(actor.effects),
    items
  };

  // Compact, lossless ship state for Dark Matter ships/frames/vehicles (avoids verbose abilities/encumbrance bloat).
  if (actor.type !== "character" && actor.type !== "npc") {
    state.ship = extractShipSummary(sys, { includeTraits: true });
  }

  return state;
}

const STANDARD_SYS_KEYS = new Set([
  "abilities",
  "attributes",
  "bonuses",
  "conditions",
  "crew",
  "currency",
  "details",
  "identifier",
  "passengers",
  "resources",
  "scale",
  "skills",
  "source",
  "spells",
  "traits"
]);

/**
 * Compact, lossless Dark Matter ship/frame/vehicle summary extracted from `system`.
 * Avoids repeating verbose `abilities`/`encumbrance` boilerplate (and optionally `traits`).
 */
export function extractShipSummary(sys = {}, { includeTraits = true } = {}) {
  const ship = {
    size: sys.traits?.size ?? null
  };
  if (sys.attributes?.sp) {
    ship.sp = {
      value: sys.attributes.sp.value ?? 0,
      max: sys.attributes.sp.max ?? 0
    };
  }
  if (sys.attributes?.slots) {
    ship.slots = {
      value: sys.attributes.slots.value ?? null,
      max: sys.attributes.slots.max ?? null
    };
  }
  if (sys.attributes?.engine !== undefined) ship.engine = toPlainJson(sys.attributes.engine);
  if (sys.attributes?.maneuverability !== undefined) ship.maneuverability = sys.attributes.maneuverability;
  if (sys.attributes?.capacity !== undefined) ship.capacity = toPlainJson(sys.attributes.capacity);
  if (sys.attributes?.movement) {
    const m = sys.attributes.movement;
    const walk = m.speeds?.walk ?? m.walk;
    const fly = m.speeds?.fly ?? m.fly;
    ship.movement = {
      ...(walk !== undefined ? { walk } : {}),
      ...(fly !== undefined ? { fly } : {}),
      ...(m.units !== undefined ? { units: m.units } : {})
    };
  }
  if (sys.attributes?.price !== undefined) ship.price = toPlainJson(sys.attributes.price);
  if (sys.crew !== undefined) ship.crew = toPlainJson(sys.crew);
  if (sys.passengers !== undefined) ship.passengers = toPlainJson(sys.passengers);
  if (sys.details?.crWithFighters !== undefined) ship.crWithFighters = sys.details.crWithFighters;
  if (includeTraits && sys.traits) {
    const shipTraits = {};
    for (const k of ["di", "dr", "dv", "ci"]) {
      if (sys.traits[k] !== undefined) shipTraits[k] = toPlainJson(sys.traits[k]);
    }
    if (Object.keys(shipTraits).length > 0) ship.traits = shipTraits;
  }
  const extra = {};
  for (const [k, v] of Object.entries(sys)) {
    if (!STANDARD_SYS_KEYS.has(k) && v !== undefined && typeof v !== "function") {
      extra[k] = toPlainJson(v);
    }
  }
  if (Object.keys(extra).length > 0) ship.extra = extra;
  return ship;
}

function formatStatblockMovement(mov) {
  if (!mov) return null;
  if (mov.speeds && typeof mov.speeds === "object") {
    return {
      units: mov.units ?? null,
      hover: Boolean(mov.hover),
      speeds: toPlainJson(mov.speeds),
      ...(mov.ignoredDifficultTerrain
        ? { ignoredDifficultTerrain: toPlainJson(mov.ignoredDifficultTerrain) }
        : {}),
      ...(mov.special ? { special: mov.special } : {})
    };
  }
  return toPlainJson(mov);
}

function formatStatblockSenses(senses) {
  if (!senses) return null;
  if (senses.ranges && typeof senses.ranges === "object") {
    return {
      units: senses.units ?? null,
      ranges: toPlainJson(senses.ranges),
      ...(senses.special ? { special: senses.special } : {})
    };
  }
  return toPlainJson(senses);
}

/**
 * Compact combat/reference statblock view for a dnd5e / Dark Matter actor.
 * Accepts either a live Foundry Actor document or a plain `doc.toObject()` object.
 */
export function formatDnd5eActorStatblock(actor) {
  const sys = actor.system ?? {};
  const hpRaw = sys.attributes?.hp;

  const abilities = {};
  if (sys.abilities && typeof sys.abilities === "object") {
    for (const [k, a] of Object.entries(sys.abilities)) {
      if (!a || typeof a !== "object") continue;
      abilities[k] = {
        value: a.value,
        ...(a.mod !== undefined ? { mod: a.mod } : {}),
        ...(a.proficient ? { saveProf: a.proficient } : {})
      };
    }
  }

  const proficientSkills = {};
  if (sys.skills && typeof sys.skills === "object") {
    for (const [k, s] of Object.entries(sys.skills)) {
      if (!s || typeof s !== "object") continue;
      const prof = s.value ?? s.proficient ?? 0;
      if (prof > 0) {
        proficientSkills[k] = {
          value: prof,
          ...(s.total !== undefined ? { total: s.total } : {})
        };
      }
    }
  }

  const rawTraits = sys.traits ?? {};
  const traits = {};
  for (const key of ["di", "dr", "dv", "ci", "languages"]) {
    if (rawTraits[key] !== undefined) traits[key] = toPlainJson(rawTraits[key]);
  }

  const activeSpells = extractActiveSpells(sys.spells);
  const spellcasting =
    sys.attributes?.spellcasting || Object.keys(activeSpells).length > 0
      ? {
          ...(sys.attributes?.spellcasting ? { ability: sys.attributes.spellcasting } : {}),
          ...(Object.keys(activeSpells).length > 0 ? { slots: activeSpells } : {})
        }
      : null;

  const items = getCollectionArray(actor.items).map((item) => {
    const isys = item.system ?? {};
    const entry = {
      id: item.id ?? item._id,
      name: item.name,
      type: item.type
    };
    const uses = extractItemUses(isys);
    if (uses) entry.uses = uses;
    const hints = summarizeItemActionHints(isys);
    Object.assign(entry, hints);
    return entry;
  });

  const statblock = {
    cr: sys.details?.cr ?? null,
    level: sys.details?.level ?? null,
    size: sys.traits?.size ?? null,
    creatureType: sys.details?.type ?? null,
    alignment: sys.details?.alignment ?? "",
    hp: hpRaw
      ? {
          value: hpRaw.value ?? null,
          max: hpRaw.max ?? null,
          ...(hpRaw.formula ? { formula: hpRaw.formula } : {})
        }
      : null,
    ac: sys.attributes?.ac?.value ?? sys.attributes?.ac?.override ?? sys.attributes?.ac?.flat ?? null,
    speed: formatStatblockMovement(sys.attributes?.movement),
    senses: formatStatblockSenses(sys.attributes?.senses),
    abilities,
    proficientSkills,
    traits,
    ...(spellcasting ? { spellcasting } : {}),
    biography: htmlToPlainText(sys.details?.biography?.value ?? ""),
    items,
    effects: extractEffectSummary(actor.effects)
  };

  return statblock;
}

/**
 * Compact labeled summary for Compendium documents (`view: "summary"`).
 */
export function formatCompendiumSummary(
  docObj,
  { documentName, uuid, id, name, packId = null, folder = null }
) {
  const base = {
    view: "summary",
    uuid,
    id,
    name,
    documentName,
    packId,
    folder
  };

  if (documentName === "Actor") {
    const out = {
      ...base,
      type: docObj.type,
      img: docObj.img ?? null,
      statblock: formatDnd5eActorStatblock(docObj)
    };
    if (docObj.type !== "character" && docObj.type !== "npc") {
      // `statblock` already holds biography, abilities, hp, ac, and traits; omit duplicates here.
      out.ship = extractShipSummary(docObj.system ?? {}, { includeTraits: false });
    }
    return out;
  }

  if (documentName === "Item") {
    const sys = docObj.system ?? {};
    return {
      ...base,
      type: docObj.type,
      img: docObj.img ?? null,
      rarity: sys.rarity ?? "",
      price: extractItemPrice(sys) ?? null,
      weight: sys.weight ?? null,
      quantity: sys.quantity ?? null,
      subtype: sys.type ?? null,
      properties: Array.isArray(sys.properties) ? sys.properties : sys.properties ? Array.from(sys.properties) : [],
      uses: extractItemUses(sys) ?? null,
      description: htmlToPlainText(sys.description?.value ?? "")
    };
  }

  if (documentName === "JournalEntry") {
    return {
      ...base,
      pages: getCollectionArray(docObj.pages).map((p) => ({
        id: p._id ?? p.id,
        name: p.name,
        type: p.type
      }))
    };
  }

  if (documentName === "Scene") {
    return {
      ...base,
      width: docObj.width ?? null,
      height: docObj.height ?? null,
      gridSize: docObj.grid?.size ?? null,
      gridDistance: docObj.grid?.distance ?? null,
      gridUnits: docObj.grid?.units ?? null,
      background: docObj.background?.src ?? null,
      wallCount: getCollectionArray(docObj.walls).length,
      lightCount: getCollectionArray(docObj.lights).length,
      tokenCount: getCollectionArray(docObj.tokens).length,
      noteCount: getCollectionArray(docObj.notes).length,
      soundCount: getCollectionArray(docObj.sounds).length
    };
  }

  if (documentName === "RollTable") {
    const results = getCollectionArray(docObj.results);
    return {
      ...base,
      formula: docObj.formula ?? "",
      description: htmlToPlainText(docObj.description ?? ""),
      resultCount: results.length,
      results: results.map((r) => ({
        range: r.range,
        name: r.name || htmlToPlainText(r.description ?? r.text ?? "").slice(0, 120)
      }))
    };
  }

  if (documentName === "Playlist") {
    const sounds = getCollectionArray(docObj.sounds);
    return {
      ...base,
      mode: docObj.mode ?? null,
      soundCount: sounds.length,
      sounds: sounds.map((s) => ({ name: s.name, path: s.path, volume: s.volume }))
    };
  }

  return {
    ...base,
    data: stripFoundryBookkeeping(docObj)
  };
}

// ============================================================================
// Wall, Light & Map-Note Presets (aligned with create-star-system wiring guide)
// ============================================================================

export const WALL_TYPE_PRESETS = Object.freeze({
  wall: Object.freeze({ door: 0, ds: 0, move: 20, sight: 20, light: 20, sound: 20 }),
  door: Object.freeze({ door: 1, ds: 0, move: 20, sight: 20, light: 20, sound: 20 }),
  "locked-door": Object.freeze({ door: 1, ds: 2, move: 20, sight: 20, light: 20, sound: 20 }),
  "secret-door": Object.freeze({ door: 2, ds: 0, move: 20, sight: 20, light: 20, sound: 20 }),
  window: Object.freeze({ door: 0, ds: 0, move: 20, sight: 0, light: 0, sound: 20 }),
  "terrain-canopy": Object.freeze({ door: 0, ds: 0, move: 0, sight: 10, light: 10, sound: 0 }),
  "terrain-cliff": Object.freeze({ door: 0, ds: 0, move: 20, sight: 10, light: 10, sound: 0 })
});

export const LIGHT_PRESETS = Object.freeze({
  "beacon-cyan": Object.freeze({ bright: 15, dim: 32, color: "#38bdf8", alpha: 0.16, attenuation: 0.65, luminosity: 0.35 }),
  "beacon-amber": Object.freeze({ bright: 15, dim: 32, color: "#f59e0b", alpha: 0.16, attenuation: 0.65, luminosity: 0.35 }),
  streetlamp: Object.freeze({ bright: 14, dim: 30, color: "#fbbf24", alpha: 0.16, attenuation: 0.65, luminosity: 0.35 }),
  ceiling: Object.freeze({ bright: 18, dim: 34, color: "#fff3d6", alpha: 0.12, attenuation: 0.65, luminosity: 0.35 }),
  "console-cyan": Object.freeze({ bright: 10, dim: 22, color: "#22d3ee", alpha: 0.16, attenuation: 0.65, luminosity: 0.35 }),
  "console-magenta": Object.freeze({ bright: 10, dim: 22, color: "#e879f9", alpha: 0.16, attenuation: 0.65, luminosity: 0.35 }),
  "biolum-green": Object.freeze({ bright: 8, dim: 20, color: "#34d399", alpha: 0.14, attenuation: 0.65, luminosity: 0.35 }),
  "biolum-violet": Object.freeze({ bright: 8, dim: 20, color: "#a78bfa", alpha: 0.14, attenuation: 0.65, luminosity: 0.35 }),
  campfire: Object.freeze({ bright: 12, dim: 26, color: "#fb923c", alpha: 0.22, attenuation: 0.6, luminosity: 0.4 })
});

export const NOTE_PRESETS = Object.freeze({
  start: Object.freeze({ icon: "icons/svg/up.svg", iconTint: "#22c55e", iconSize: 46 }),
  area: Object.freeze({ icon: "icons/svg/book.svg", iconTint: "#38bdf8", iconSize: 40 }),
  loot: Object.freeze({ icon: "icons/svg/chest.svg", iconTint: "#facc15", iconSize: 38 }),
  hazard: Object.freeze({ icon: "icons/svg/hazard.svg", iconTint: "#fb923c", iconSize: 40 }),
  encounter: Object.freeze({ icon: "icons/svg/skull.svg", iconTint: "#ef4444", iconSize: 40 }),
  secret: Object.freeze({ icon: "icons/svg/padlock.svg", iconTint: "#c084fc", iconSize: 38 })
});

function resolveWallProps(entry) {
  let base;
  if (entry.type !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(WALL_TYPE_PRESETS, entry.type)) {
      throw new Error(
        `Unknown wall type preset "${entry.type}". Valid types: ${Object.keys(WALL_TYPE_PRESETS).join(", ")}`
      );
    }
    base = WALL_TYPE_PRESETS[entry.type];
  } else {
    base = WALL_TYPE_PRESETS.wall;
  }
  return {
    door: entry.door ?? base.door,
    ds: entry.ds ?? base.ds,
    move: entry.move ?? base.move,
    sight: entry.sight ?? base.sight,
    light: entry.light ?? base.light,
    sound: entry.sound ?? base.sound
  };
}

/**
 * Expand both compact polylines and legacy wall segments into Foundry Wall documents.
 * Shared polyline vertices resolve through `resolvePoint` once so corners are guaranteed watertight.
 */
export function expandWallInputs({
  walls = [],
  polylines = [],
  defaultCoordMode = "normalized",
  resolvePoint
}) {
  const docs = [];
  const combined = [...(Array.isArray(walls) ? walls : []), ...(Array.isArray(polylines) ? polylines : [])];

  for (const entry of combined) {
    if (!entry || typeof entry !== "object") continue;

    if (Array.isArray(entry.points)) {
      if (entry.points.length < 2) {
        throw new Error("Wall polyline must contain at least 2 [x, y] points.");
      }
      const mode = entry.coordMode ?? defaultCoordMode;
      const props = resolveWallProps(entry);
      const tagFlag = entry.cueTag
        ? { flags: { "foundry-mayo-mcp": { cueTag: String(entry.cueTag) } } }
        : {};
      const resolved = entry.points.map((pt) => {
        if (!Array.isArray(pt) || pt.length < 2) {
          throw new Error(`Invalid polyline point ${JSON.stringify(pt)}. Expected [x, y].`);
        }
        return resolvePoint({ x: pt[0], y: pt[1], coordMode: mode });
      });

      for (let i = 0; i < resolved.length - 1; i++) {
        const a = resolved[i];
        const b = resolved[i + 1];
        docs.push({ c: [a.x, a.y, b.x, b.y], ...props, ...tagFlag });
      }

      if (entry.closed === true && resolved.length >= 3) {
        const first = resolved[0];
        const last = resolved[resolved.length - 1];
        if (first.x !== last.x || first.y !== last.y) {
          docs.push({ c: [last.x, last.y, first.x, first.y], ...props, ...tagFlag });
        }
      }
      continue;
    }

    const tagFlag = entry.cueTag
      ? { flags: { "foundry-mayo-mcp": { cueTag: String(entry.cueTag) } } }
      : {};

    if (Array.isArray(entry.c) && entry.c.length === 4) {
      if (entry.type === undefined) {
        docs.push(entry.cueTag ? { ...entry, ...tagFlag } : entry);
      } else {
        docs.push({
          ...entry,
          ...resolveWallProps(entry),
          ...tagFlag,
          c: entry.c
        });
      }
      continue;
    }

    const mode = entry.coordMode ?? defaultCoordMode;
    if (
      (mode === "normalized" || mode === "grid") &&
      entry.x1 !== undefined &&
      entry.y1 !== undefined &&
      entry.x2 !== undefined &&
      entry.y2 !== undefined
    ) {
      const p1 = resolvePoint({ x: entry.x1, y: entry.y1, coordMode: mode });
      const p2 = resolvePoint({ x: entry.x2, y: entry.y2, coordMode: mode });
      docs.push({
        c: [p1.x, p1.y, p2.x, p2.y],
        ...resolveWallProps(entry),
        ...tagFlag
      });
      continue;
    }

    if (entry.x1 !== undefined && entry.y1 !== undefined && entry.x2 !== undefined && entry.y2 !== undefined) {
      const p1 = resolvePoint({ x: entry.x1, y: entry.y1, coordMode: mode });
      const p2 = resolvePoint({ x: entry.x2, y: entry.y2, coordMode: mode });
      docs.push({
        c: [p1.x, p1.y, p2.x, p2.y],
        ...resolveWallProps(entry),
        ...tagFlag
      });
      continue;
    }

    docs.push(entry);
  }

  return docs;
}

/**
 * Expand AmbientLight inputs supporting named presets (`LIGHT_PRESETS`) with per-field overrides.
 */
export function expandLightInputs({
  lights = [],
  defaultCoordMode = "normalized",
  resolvePoint
}) {
  return (Array.isArray(lights) ? lights : []).map((l) => {
    let base = { dim: 28, bright: 14, color: null, alpha: 0.16, attenuation: 0.65, luminosity: 0.35 };
    if (l.preset !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(LIGHT_PRESETS, l.preset)) {
        throw new Error(
          `Unknown light preset "${l.preset}". Valid presets: ${Object.keys(LIGHT_PRESETS).join(", ")}`
        );
      }
      base = LIGHT_PRESETS[l.preset];
    }
    const pos = resolvePoint({
      x: l.x,
      y: l.y,
      coordMode: l.coordMode ?? defaultCoordMode
    });
    return {
      x: pos.x,
      y: pos.y,
      ...(l.hidden !== undefined ? { hidden: Boolean(l.hidden) } : {}),
      ...(l.cueTag ? { flags: { "foundry-mayo-mcp": { cueTag: String(l.cueTag) } } } : {}),
      config: {
        dim: l.dim ?? base.dim,
        bright: l.bright ?? base.bright,
        color: l.color !== undefined ? l.color : base.color,
        alpha: l.alpha ?? base.alpha,
        attenuation: l.attenuation ?? base.attenuation,
        luminosity: l.luminosity ?? base.luminosity,
        ...(l.angle !== undefined ? { angle: Number(l.angle) } : {}),
        ...(l.animation && typeof l.animation === "object" ? { animation: l.animation } : {})
      }
    };
  });
}

/**
 * Resolve optional note taxonomy preset (`NOTE_PRESETS`) with explicit field overrides.
 */
export function resolveNotePreset(item, { defaultIcon = "icons/svg/book.svg", defaultIconSize = 40 } = {}) {
  let preset = null;
  if (item.preset !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(NOTE_PRESETS, item.preset)) {
      throw new Error(
        `Unknown map note preset "${item.preset}". Valid presets: ${Object.keys(NOTE_PRESETS).join(", ")}`
      );
    }
    preset = NOTE_PRESETS[item.preset];
  }
  return {
    icon: item.icon || preset?.icon || defaultIcon,
    iconTint: item.iconTint || preset?.iconTint || "#ffffff",
    iconSize: item.iconSize ?? preset?.iconSize ?? defaultIconSize
  };
}

// ============================================================================
// Changed Documents Scanner (`world.list_changed`)
// ============================================================================

export const DEFAULT_CHANGED_TYPES = Object.freeze([
  "Scene",
  "Actor",
  "Item",
  "JournalEntry",
  "RollTable",
  "Playlist"
]);

/**
 * Scan Foundry world document collections for anything modified on or after `sinceMs`,
 * including embedded `JournalEntryPage`s and `Actor` `Item`s whose parent timestamp may be older.
 */
export function collectChangedDocuments({
  collections,
  sinceMs,
  types = DEFAULT_CHANGED_TYPES,
  includePages = true,
  limit = 200,
  getFolderPath = (f) => f?.name ?? null,
  resolveUserName = (id) => id
}) {
  if (!Number.isFinite(sinceMs)) {
    throw new Error("sinceMs must be a finite epoch millisecond timestamp.");
  }
  const typeList = Array.isArray(types) && types.length > 0 ? types : DEFAULT_CHANGED_TYPES;
  const maxItems = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const matches = [];

  for (const typeName of typeList) {
    const getter = collections[typeName];
    if (typeof getter !== "function") continue;
    const docs = getCollectionArray(getter());

    for (const doc of docs) {
      let effectiveTime = Number(doc._stats?.modifiedTime ?? 0);
      let modifiedById = doc._stats?.lastModifiedBy ?? null;
      const changedPages = [];
      const changedItems = [];

      if (typeName === "JournalEntry" && includePages) {
        for (const page of getCollectionArray(doc.pages)) {
          const pTime = Number(page._stats?.modifiedTime ?? 0);
          if (pTime >= sinceMs) {
            changedPages.push({
              id: page.id ?? page._id,
              name: page.name,
              modifiedAt: new Date(pTime).toISOString()
            });
            if (pTime > effectiveTime) {
              effectiveTime = pTime;
              if (page._stats?.lastModifiedBy) modifiedById = page._stats.lastModifiedBy;
            }
          }
        }
      }

      if (typeName === "Actor") {
        for (const item of getCollectionArray(doc.items)) {
          const iTime = Number(item._stats?.modifiedTime ?? 0);
          if (iTime >= sinceMs) {
            changedItems.push({
              id: item.id ?? item._id,
              name: item.name,
              type: item.type,
              modifiedAt: new Date(iTime).toISOString()
            });
            if (iTime > effectiveTime) {
              effectiveTime = iTime;
              if (item._stats?.lastModifiedBy) modifiedById = item._stats.lastModifiedBy;
            }
          }
        }
      }

      if (effectiveTime >= sinceMs) {
        const entry = {
          type: typeName,
          id: doc.id,
          uuid: doc.uuid,
          name: doc.name,
          folder: typeName === "Folder" ? getFolderPath(doc) : doc.folder ? getFolderPath(doc.folder) : null,
          modifiedTime: effectiveTime,
          modifiedAt: new Date(effectiveTime).toISOString(),
          modifiedBy: modifiedById ? resolveUserName(modifiedById) : null
        };
        if (changedPages.length > 0) entry.changedPages = changedPages;
        if (changedItems.length > 0) entry.changedItems = changedItems;
        matches.push(entry);
      }
    }
  }

  matches.sort((a, b) => b.modifiedTime - a.modifiedTime);
  const totalMatched = matches.length;
  const sliced = matches.slice(0, maxItems).map(({ modifiedTime: _mt, ...rest }) => rest);

  return {
    sinceIso: new Date(sinceMs).toISOString(),
    count: sliced.length,
    totalMatched,
    truncated: totalMatched > sliced.length,
    documents: sliced
  };
}
