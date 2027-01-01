#!/usr/bin/env node
/**
 * Cached offline compendium query CLI to avoid dumping large Foundry pack indexes
 * into LLM context on every /create-star-system or /create-actor run.
 *
 * Usage:
 *   node mcp-server/scripts/query-compendium.mjs refresh
 *   node mcp-server/scripts/query-compendium.mjs summary
 *   node mcp-server/scripts/query-compendium.mjs search [--pack <substr>] [--type <substr>] [--query <substr>] [--cr-min <n>] [--cr-max <n>] [--level <n>] [--school <substr>] [--rarity <substr>] [--creature-type <substr>] [--folder <substr>] [--limit <n>] [--format <json|tsv>]
 *   node mcp-server/scripts/query-compendium.mjs batch --queries "a,b,c" [--pack <substr>] [--type <substr>] [--cr-min <n>] [--cr-max <n>] [--folder <substr>] [--limit-per-query <n>] [--format <tsv|json>]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "./factory/lib/catalogs.mjs";
import { readJsonFile, writeJsonAtomic } from "./factory/lib/manifest.mjs";
import { withFoundryClient } from "./foundry-client.mjs";

export const DEFAULT_PACKS = [
  "world.darkmatter-generated",
  "world.darkmatter-generated-loot",
  "world.darkmatter-ship-interiors",
  "mage-hand-press-dark-matter.monsters",
  "mage-hand-press-dark-matter.spells",
  "mage-hand-press-dark-matter.equipment",
  "mage-hand-press-dark-matter.ships"
];

function getCachePath(repoRoot = findRepoRoot()) {
  return path.join(repoRoot, "campaign-notes", "compendium-index.json");
}

/**
 * Updates campaign-notes/compendium-index.json locally with newly upserted loot/archived actors
 * (only if the cache file already exists). Avoids extra Foundry round-trips after apply-blueprint.
 */
export function upsertCompendiumCacheEntries(entries = [], repoRoot = findRepoRoot()) {
  const targetPath = getCachePath(repoRoot);
  if (!entries.length || !fs.existsSync(targetPath)) {
    return { updated: false, count: 0 };
  }
  const cache = readJsonFile(targetPath);
  cache.packs = cache.packs && typeof cache.packs === "object" ? cache.packs : {};
  let count = 0;

  for (const entry of entries) {
    if (!entry?.packId || !entry?.uuid) continue;
    const list = Array.isArray(cache.packs[entry.packId]) ? cache.packs[entry.packId] : [];
    const normalized = {
      id: entry.id ?? entry.uuid.split(".").pop(),
      uuid: entry.uuid,
      name: entry.name,
      type: entry.type ?? null,
      cr: entry.cr ?? null,
      folder: entry.folder ?? null
    };
    const idx = list.findIndex(
      (e) => e.uuid === normalized.uuid || (normalized.name && e.name?.toLowerCase() === normalized.name.toLowerCase())
    );
    if (idx >= 0) list[idx] = normalized;
    else list.push(normalized);
    cache.packs[entry.packId] = list;
    count++;
  }

  if (count > 0) {
    cache.updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    writeJsonAtomic(targetPath, cache);
  }
  return { updated: count > 0, count };
}

function parseFlags(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      opts[key] = val;
    }
  }
  return opts;
}

async function cmdRefresh(flags = {}) {
  const repoRoot = findRepoRoot();
  const cachePath = getCachePath(repoRoot);
  const packsToScan =
    typeof flags.packs === "string" && flags.packs.trim()
      ? flags.packs.split(",").map((p) => p.trim()).filter(Boolean)
      : DEFAULT_PACKS;
  const packsOut = {};
  await withFoundryClient(async (client) => {
    for (const packId of packsToScan) {
      try {
        const res = await client.request("compendiums.search", {
          packId,
          limit: 2000,
          fields: [
            "system.details.cr",
            "system.details.type.value",
            "system.level",
            "system.school",
            "system.rarity",
            "system.price.value",
            "folder"
          ]
        });
        const list = Array.isArray(res) ? res : (res?.results ?? res?.documents ?? []);
        packsOut[packId] = list.map((d) => {
          const f = d.fields ?? {};
          const entry = {
            id: d.id,
            uuid: d.uuid,
            name: d.name,
            type: d.type ?? null,
            cr: f["system.details.cr"] ?? d.cr ?? null,
            folder: f.folder ?? d.folder ?? null
          };
          if (f["system.details.type.value"] !== undefined && f["system.details.type.value"] !== null) {
            entry.creatureType = f["system.details.type.value"];
          }
          if (f["system.level"] !== undefined && f["system.level"] !== null) {
            entry.level = f["system.level"];
          }
          if (f["system.school"] !== undefined && f["system.school"] !== null) {
            entry.school = f["system.school"];
          }
          if (f["system.rarity"] !== undefined && f["system.rarity"] !== null && f["system.rarity"] !== "") {
            entry.rarity = f["system.rarity"];
          }
          if (f["system.price.value"] !== undefined && f["system.price.value"] !== null) {
            entry.price = f["system.price.value"];
          }
          return entry;
        });
      } catch (err) {
        packsOut[packId] = [];
        console.error(`WARN: failed to index ${packId}: ${err.message}`);
      }
    }
  });

  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    packs: packsOut
  };
  writeJsonAtomic(cachePath, payload);
  console.log(JSON.stringify(buildSummary(payload)));
}

function buildSummary(cache) {
  const packs = {};
  let totalEntries = 0;
  for (const [packId, entries] of Object.entries(cache.packs ?? {})) {
    const byType = {};
    for (const e of entries) {
      const t = e.type || "unknown";
      byType[t] = (byType[t] ?? 0) + 1;
    }
    packs[packId] = { total: entries.length, byType };
    totalEntries += entries.length;
  }
  return { updatedAt: cache.updatedAt, totalEntries, packs };
}

function loadCache() {
  const cachePath = getCachePath();
  if (!fs.existsSync(cachePath)) {
    throw new Error(
      `Compendium cache not found at ${cachePath}. Run: node mcp-server/scripts/query-compendium.mjs refresh`
    );
  }
  return readJsonFile(cachePath);
}

function cmdSummary() {
  console.log(JSON.stringify(buildSummary(loadCache())));
}

export function searchCompendiumEntries(cache, flags = {}) {
  const packFilter = flags.pack ? String(flags.pack).toLowerCase() : null;
  const typeFilter = flags.type ? String(flags.type).toLowerCase() : null;
  const queryFilter = flags.query ? String(flags.query).toLowerCase() : null;
  const folderFilter = flags.folder ? String(flags.folder).toLowerCase() : null;
  const schoolFilter = flags.school ? String(flags.school).toLowerCase() : null;
  const rarityFilter = flags.rarity ? String(flags.rarity).toLowerCase() : null;
  const creatureTypeFilter = flags["creature-type"] ? String(flags["creature-type"]).toLowerCase() : null;
  const levelFilter = flags.level !== undefined ? Number(flags.level) : null;
  const crMin = flags["cr-min"] !== undefined ? Number(flags["cr-min"]) : null;
  const crMax = flags["cr-max"] !== undefined ? Number(flags["cr-max"]) : null;
  const limit = flags.limit !== undefined ? Math.max(1, Number(flags.limit)) : 50;

  const hits = [];
  for (const [packId, entries] of Object.entries(cache.packs ?? {})) {
    if (packFilter && !packId.toLowerCase().includes(packFilter)) continue;
    for (const e of entries) {
      if (typeFilter && !String(e.type ?? "").toLowerCase().includes(typeFilter)) continue;
      if (queryFilter && !String(e.name ?? "").toLowerCase().includes(queryFilter)) continue;
      if (folderFilter && !String(e.folder ?? "").toLowerCase().includes(folderFilter)) continue;
      if (schoolFilter && !String(e.school ?? "").toLowerCase().includes(schoolFilter)) continue;
      if (rarityFilter && !String(e.rarity ?? "").toLowerCase().includes(rarityFilter)) continue;
      if (creatureTypeFilter && !String(e.creatureType ?? "").toLowerCase().includes(creatureTypeFilter)) continue;
      if (levelFilter !== null && (typeof e.level !== "number" || e.level !== levelFilter)) continue;
      if (crMin !== null && (typeof e.cr !== "number" || e.cr < crMin)) continue;
      if (crMax !== null && (typeof e.cr !== "number" || e.cr > crMax)) continue;
      hits.push({
        uuid: e.uuid,
        name: e.name,
        type: e.type,
        cr: e.cr,
        folder: e.folder,
        ...(e.creatureType !== undefined ? { creatureType: e.creatureType } : {}),
        ...(e.level !== undefined ? { level: e.level } : {}),
        ...(e.school !== undefined ? { school: e.school } : {}),
        ...(e.rarity !== undefined ? { rarity: e.rarity } : {}),
        ...(e.price !== undefined ? { price: e.price } : {}),
        packId
      });
      if (hits.length >= limit) break;
    }
    if (hits.length >= limit) break;
  }
  return hits;
}

function formatHitsTsv(hits) {
  const header = "uuid\tname\tcr\ttype\tfolder\tpackId";
  const rows = hits.map((h) => [
    h.uuid ?? "",
    String(h.name ?? "").replace(/[\t\r\n]+/g, " "),
    h.cr ?? "",
    h.type ?? "",
    String(h.folder ?? "").replace(/[\t\r\n]+/g, " "),
    h.packId ?? ""
  ].join("\t"));
  return [header, ...rows].join("\n");
}

export function batchSearchCompendium(cache, queries, flags = {}) {
  const list = Array.isArray(queries)
    ? queries.map((q) => String(q).trim()).filter(Boolean)
    : String(queries ?? "").split(",").map((q) => q.trim()).filter(Boolean);
  const limitPerQuery = flags["limit-per-query"] !== undefined
    ? Math.max(1, Number(flags["limit-per-query"]))
    : 10;
  const seen = new Set();
  const hits = [];
  for (const q of list) {
    const partial = searchCompendiumEntries(cache, { ...flags, query: q, limit: limitPerQuery });
    for (const h of partial) {
      if (seen.has(h.uuid)) continue;
      seen.add(h.uuid);
      hits.push(h);
    }
  }
  return hits;
}

function cmdSearch(flags) {
  const hits = searchCompendiumEntries(loadCache(), flags);
  if (String(flags.format || "tsv").toLowerCase() === "json") {
    console.log(JSON.stringify(hits));
  } else {
    console.log(formatHitsTsv(hits));
  }
}

function cmdBatch(flags) {
  if (!flags.queries) {
    throw new Error("Usage: query-compendium.mjs batch --queries \"term1,term2,...\" [--limit-per-query 10] [--format tsv|json]");
  }
  const hits = batchSearchCompendium(loadCache(), flags.queries, flags);
  const fmt = String(flags.format || "tsv").toLowerCase();
  if (fmt === "json") {
    console.log(JSON.stringify(hits));
  } else {
    console.log(formatHitsTsv(hits));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [, , cmd, ...rest] = process.argv;
  const flags = parseFlags(rest);
  try {
    switch (cmd) {
      case "refresh":
        await cmdRefresh(flags);
        break;
      case "summary":
        cmdSummary();
        break;
      case "search":
        cmdSearch(flags);
        break;
      case "batch":
        cmdBatch(flags);
        break;
      default:
        console.error(
          "Usage: node mcp-server/scripts/query-compendium.mjs <refresh|summary|search|batch> [options]"
        );
        process.exit(1);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
