/**
 * Symbolic reference parser, Markdown renderer, and Foundry @UUID resolver.
 *
 * Supported inline syntax:
 *   @REF[kind:key]
 *   @REF[kind:key]{Custom Display Label}
 *
 * Supported standalone UUID ref syntax:
 *   "$loot.<key>", "$actor.<key>", "$scene.<key>", "$table.<key>", "$journal.<key>"
 *
 * Valid kinds: loot | actor | scene | table | journal
 */

export const REF_KINDS = ["loot", "actor", "scene", "table", "journal"];

const REF_REGEX = /@REF\[([a-z]+):([a-zA-Z0-9._-]+)\](?:\{([^}]*)\})?/g;
const DOLLAR_REF_REGEX = /^\$([a-z]+)\.([a-zA-Z0-9._-]+)$/;

const KIND_LABELS = {
  loot: "Item",
  actor: "Actor",
  scene: "Scene",
  table: "RollTable",
  journal: "Journal"
};

export function extractRefs(text) {
  if (typeof text !== "string" || !text.includes("@REF[")) return [];
  const refs = [];
  REF_REGEX.lastIndex = 0;
  let match;
  while ((match = REF_REGEX.exec(text)) !== null) {
    refs.push({
      raw: match[0],
      kind: match[1],
      key: match[2],
      label: match[3] !== undefined && match[3].length > 0 ? match[3] : null
    });
  }
  return refs;
}

export function extractDollarRef(value) {
  if (typeof value !== "string" || !value.startsWith("$")) return null;
  const match = DOLLAR_REF_REGEX.exec(value.trim());
  if (!match) return null;
  return { kind: match[1], key: match[2] };
}

export function collectSpecRefRegistry(spec) {
  const reg = {
    loot: new Map(),
    actor: new Map(),
    scene: new Map(),
    table: new Map(),
    journal: new Map()
  };

  for (const item of spec?.loot ?? []) {
    if (item?.key) reg.loot.set(item.key, item);
  }
  for (const actor of spec?.actors ?? []) {
    if (actor?.key) reg.actor.set(actor.key, actor);
  }
  for (const scene of spec?.scenes ?? []) {
    if (scene?.key) reg.scene.set(scene.key, scene);
  }
  for (const table of spec?.rollTables ?? []) {
    if (table?.key) reg.table.set(table.key, table);
  }
  for (const journal of spec?.journals ?? []) {
    if (journal?.key) reg.journal.set(journal.key, journal);
  }
  return reg;
}

export function createEmptyResolvedMap() {
  return {
    loot: new Map(),
    actor: new Map(),
    scene: new Map(),
    table: new Map(),
    journal: new Map()
  };
}

/**
 * Replaces @REF[kind:key]{Label} with clean human-readable Markdown for Gate 2 review docs.
 */
export function renderRefsForMarkdown(text, registry) {
  if (typeof text !== "string" || !text.includes("@REF[")) return text ?? "";
  return text.replace(REF_REGEX, (raw, kind, key, label) => {
    const entry = registry?.[kind]?.get?.(key);
    if (!entry) return raw;
    if (label && label.length > 0) return `**${label}**`;
    const tag = KIND_LABELS[kind] ?? kind;
    return `**${entry.name}** *(${tag})*`;
  });
}

/**
 * Replaces @REF[kind:key]{Label} with live Foundry @UUID[<uuid>]{<label>} links.
 * Throws if any reference cannot be resolved unless opts.allowUnresolved === true.
 */
export function resolveRefsToUuid(text, resolvedMap, opts = {}) {
  if (typeof text !== "string" || !text.includes("@REF[")) return text ?? "";
  const allowUnresolved = Boolean(opts.allowUnresolved);
  const unresolvedKinds = opts.allowUnresolvedKinds ?? null;
  const unresolved = [];

  const result = text.replace(REF_REGEX, (raw, kind, key, label) => {
    const entry = resolvedMap?.[kind]?.get?.(key);
    if (!entry?.uuid) {
      if (allowUnresolved || (unresolvedKinds && unresolvedKinds.has(kind))) {
        return raw;
      }
      unresolved.push(`${kind}:${key}`);
      return raw;
    }
    const display = label && label.length > 0 ? label : entry.name || key;
    return `@UUID[${entry.uuid}]{${display}}`;
  });

  if (unresolved.length > 0) {
    throw new Error(`Unresolved symbolic @REF placeholders: ${[...new Set(unresolved)].join(", ")}`);
  }
  return result;
}

/**
 * Resolves "$kind.key" to a live Foundry UUID string. Leaves non-$ strings untouched.
 */
export function resolveDollarRef(value, resolvedMap, opts = {}) {
  const parsed = extractDollarRef(value);
  if (!parsed) return value;
  const entry = resolvedMap?.[parsed.kind]?.get?.(parsed.key);
  if (!entry?.uuid) {
    if (opts.allowUnresolved) return value;
    throw new Error(`Unresolved symbolic $ref: "${value}"`);
  }
  return entry.uuid;
}
