#!/usr/bin/env node
/**
 * One-shot Phase 1 context gatherer for /create-star-system.
 * Reads sector.json (or lists all sectors), campaign-graph.json (BFS neighborhood),
 * and compendium-index.json summary directly in-process (zero subprocesses).
 *
 * Usage:
 *   node mcp-server/scripts/factory/gather-context.mjs [--sector <slug>] [--star <id-or-name>] [--graph <query>] [--depth 2] [--compendium-summary] [--no-brief] [--include-atlas]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { readJsonFile } from "./lib/manifest.mjs";
import { batchSearchCompendium } from "../query-compendium.mjs";

const MAX_BRIEF_CHARS = 45000;

const PER_STAR_BRIEF_HEADINGS = [
  /star\s+roster/i,
  /system\s+spec/i,
  /custom\s+named\s+npcs/i,
  /compendium\s+reuses/i,
  /loot\s+caches/i,
  /s\.?a\.?v\.?e\.?\s+encounter/i
];

function extractStarTerms(star) {
  const terms = new Set();
  if (!star) return terms;
  const id = String(star.id ?? "").trim().toLowerCase();
  if (id.length >= 3) terms.add(id);
  const name = cleanName(star.name ?? "").toLowerCase();
  if (name.length >= 3) terms.add(name);
  for (const part of name.split(/[\/()—–-]+/)) {
    const t = part.trim();
    if (t.length >= 3 && !["star", "system", "station", "sector", "orbit", "belt", "maw"].includes(t)) {
      terms.add(t);
    }
  }
  return terms;
}

/**
 * Conservatively filters multi-star tables/lists in handoff-brief.md to the target star + 1-hop neighbors.
 * Always keeps all sector-level sections (Header, Notes, Border Gates, Faction Fronts, Rumors) intact,
 * and keeps any row/item that does not clearly belong exclusively to another star.
 */
export function filterHandoffBriefForStar(briefText, targetStar, allStars = [], connections = []) {
  if (!briefText || !targetStar || briefText.length < 2500) {
    return { text: briefText, filtered: false, omittedCount: 0, omittedSections: [] };
  }

  const keepStarIds = new Set([String(targetStar.id ?? "").toLowerCase()]);
  for (const c of connections ?? []) {
    if (c?.otherKind === "star" && c?.otherId) keepStarIds.add(String(c.otherId).toLowerCase());
  }

  const keepTerms = new Set([...extractStarTerms(targetStar)]);
  const otherTerms = new Set();
  for (const st of allStars ?? []) {
    const stId = String(st?.id ?? "").toLowerCase();
    const terms = extractStarTerms(st);
    if (keepStarIds.has(stId)) {
      for (const t of terms) keepTerms.add(t);
    } else {
      for (const t of terms) otherTerms.add(t);
    }
  }
  // Remove any term shared between keep and other so we never falsely exclude
  for (const t of keepTerms) otherTerms.delete(t);

  const matchesAny = (text, set) => {
    const low = String(text ?? "").toLowerCase();
    for (const term of set) {
      if (low.includes(term)) return true;
    }
    return false;
  };

  const lines = String(briefText).split(/\r?\n/);
  const out = [];
  let inPerStarSection = false;
  let currentHeading = "";
  let omittedCount = 0;
  const omittedSections = new Set();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const hMatch = /^##\s+(.+)$/.exec(line);
    if (hMatch) {
      currentHeading = hMatch[1].trim();
      inPerStarSection = PER_STAR_BRIEF_HEADINGS.some((rx) => rx.test(currentHeading));
      out.push(line);
      i++;
      continue;
    }

    if (!inPerStarSection) {
      out.push(line);
      i++;
      continue;
    }

    // Markdown table rows (preserve header + separator rows)
    if (line.trim().startsWith("|")) {
      const isSep = /^\|[\s:|-]+\|$/.test(line.trim());
      const prevIsHeading = out.length > 0 && /^##\s+/.test(out[out.length - 1]);
      const nextIsSep = i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim());
      if (isSep || prevIsHeading || nextIsSep) {
        out.push(line);
        i++;
        continue;
      }
      if (matchesAny(line, keepTerms) || !matchesAny(line, otherTerms)) {
        out.push(line);
      } else {
        omittedCount++;
        omittedSections.add(currentHeading);
      }
      i++;
      continue;
    }

    // Top-level bullet block (with indented continuation lines)
    if (/^-\s+/.test(line)) {
      const block = [line];
      let j = i + 1;
      while (j < lines.length && (/^\s{2,}/.test(lines[j]) || (lines[j].trim() === "" && j + 1 < lines.length && /^\s{2,}/.test(lines[j + 1])))) {
        block.push(lines[j]);
        j++;
      }
      const blockText = block.join("\n");
      if (matchesAny(blockText, keepTerms) || !matchesAny(blockText, otherTerms)) {
        out.push(...block);
      } else {
        omittedCount++;
        omittedSections.add(currentHeading);
      }
      i = j;
      continue;
    }

    out.push(line);
    i++;
  }

  if (omittedCount === 0) {
    return { text: briefText, filtered: false, omittedCount: 0, omittedSections: [] };
  }
  const footer = `\n\n> *[Filtered to target star + 1-hop neighbors: omitted ${omittedCount} unrelated-star item(s) across ${[...omittedSections].join(", ")}. Pass \`--full-brief\` to inspect all stars.]*`;
  return {
    text: out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + footer,
    filtered: true,
    omittedCount,
    omittedSections: [...omittedSections]
  };
}

function cleanName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim();
}

function findMatchingMapNote(notes, targetStar) {
  if (!Array.isArray(notes) || !notes.length || !targetStar) return null;

  let best = null;
  let bestDist = Infinity;
  if (typeof targetStar.x === "number" && typeof targetStar.y === "number") {
    for (const n of notes) {
      if (typeof n?.x !== "number" || typeof n?.y !== "number") continue;
      const dist = Math.hypot(n.x - targetStar.x, n.y - targetStar.y);
      if (dist <= 0.03 && dist < bestDist) {
        bestDist = dist;
        best = n;
      }
    }
  }

  if (!best) {
    const idLower = String(targetStar.id ?? "").toLowerCase();
    const tokens = cleanName(targetStar.name)
      .toLowerCase()
      .split(/[\s/()]+/)
      .filter((t) => t.length >= 3);
    for (const n of notes) {
      const label = String(n?.label ?? "").toLowerCase();
      if (!label) continue;
      if ((idLower && label.includes(idLower)) || tokens.some((tok) => label.includes(tok))) {
        best = n;
        break;
      }
    }
  }

  if (!best) return null;
  return {
    label: best.label ?? null,
    preset: best.preset ?? null,
    x: best.x ?? null,
    y: best.y ?? null,
    description: best.description ?? null
  };
}

function listSectors(sectorsRoot) {
  if (!fs.existsSync(sectorsRoot)) return [];
  const atlasPath = path.join(sectorsRoot, "verse-atlas.json");
  const atlas = fs.existsSync(atlasPath) ? readJsonFile(atlasPath) : null;
  const slugs = fs
    .readdirSync(sectorsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(sectorsRoot, d.name, "sector.json")))
    .map((d) => d.name)
    .sort();

  return slugs.map((slug) => {
    const s = readJsonFile(path.join(sectorsRoot, slug, "sector.json"));
    const stars = s.stars ?? [];
    const entry = atlas?.sectors?.[s.sectorCode] ?? null;
    return {
      slug,
      sectorCode: s.sectorCode,
      sectorName: s.sectorName,
      status: entry?.status ?? (s.foundry?.sceneId ? "built" : "draft"),
      hasHandoffBrief: fs.existsSync(path.join(sectorsRoot, slug, "handoff-brief.md")),
      stars: {
        total: stars.length,
        built: stars.filter((st) => st.built).length,
        unbuilt: stars.filter((st) => !st.built && !st.hidden && !st.unreachable).length,
        maw: stars.filter((st) => st.maw || st.tier === "maw").length
      },
      sceneId: s.foundry?.sceneId ?? null
    };
  });
}

function readSectorContext(sectorsRoot, sectorSlug, starQuery, { includeBrief = true, fullBrief = false, includeAtlas = false } = {}) {
  const secPath = path.join(sectorsRoot, sectorSlug, "sector.json");
  if (!fs.existsSync(secPath)) {
    return { error: `Sector "${sectorSlug}" not found at ${secPath}` };
  }
  const s = readJsonFile(secPath);
  const handoffBriefPath = path.join(sectorsRoot, sectorSlug, "handoff-brief.md");
  const specPath = path.join(sectorsRoot, sectorSlug, "sector-spec.json");
  const hasHandoffBrief = fs.existsSync(handoffBriefPath);
  const hasSectorSpec = fs.existsSync(specPath);

  const nodes = new Map();
  for (const st of s.stars ?? []) nodes.set(st.id, { kind: "star", doc: st });
  for (const g of s.borderGates ?? []) nodes.set(g.id, { kind: "gate", doc: g });

  const out = {
    slug: s.slug ?? sectorSlug,
    sectorCode: s.sectorCode,
    sectorName: s.sectorName,
    controlType: s.verseLocation?.controlType ?? null,
    controllingFactions: s.verseLocation?.controllingFactions ?? [],
    theme: s.theme ?? null,
    foundry: {
      sceneId: s.foundry?.sceneId ?? null,
      folderPath: s.foundry?.folderPath ?? null
    },
    sourceOfTruth: {
      sectorUpdatedAt: fs.statSync(secPath).mtime.toISOString(),
      hasHandoffBrief,
      handoffBriefPath: hasHandoffBrief ? `campaign-notes/sectors/${sectorSlug}/handoff-brief.md` : null,
      sectorSpecPath: hasSectorSpec ? `campaign-notes/sectors/${sectorSlug}/sector-spec.json` : null,
      precedenceNote: "Sector handoffBrief, sector.json, and sector-spec.json GM Atlas are authoritative for this sector; if campaign-graph.json or older sandbox docs conflict, prefer the sector files and sync campaign-graph.json."
    },
    starCount: (s.stars ?? []).length,
    laneCount: (s.lanes ?? []).length,
    borderGates: (s.borderGates ?? []).map((g) => ({
      id: g.id,
      name: cleanName(g.name),
      targetSectorCode: g.targetSectorCode,
      targetSector: g.targetSector,
      targetSceneId: g.targetSceneId ?? null
    })),
    factions: (s.factions ?? []).map((f) => ({
      name: f.name,
      fleet: f.fleet,
      goal: f.goal,
      clock: f.clock
    }))
  };

  let target = null;
  if (starQuery) {
    const q = starQuery.toLowerCase();
    target =
      (s.stars ?? []).find((st) => String(st.id).toLowerCase() === q) ??
      (s.stars ?? []).find((st) => cleanName(st.name).toLowerCase() === q) ??
      (s.stars ?? []).find((st) => String(st.id).toLowerCase().includes(q) || cleanName(st.name).toLowerCase().includes(q)) ??
      null;
    if (target) {
      out.star = target;
      out.connections = (s.lanes ?? [])
        .filter((l) => l.from === target.id || l.to === target.id)
        .map((l) => {
          const otherId = l.from === target.id ? l.to : l.from;
          const other = nodes.get(otherId);
          return {
            otherId,
            otherKind: other?.kind ?? "unknown",
            otherName: other ? cleanName(other.doc.name) : otherId,
            otherBuilt: other?.kind === "star" ? Boolean(other.doc.built) : undefined,
            type: l.type,
            risk: l.risk,
            hops: l.hops,
            hidden: Boolean(l.hidden),
            notes: l.notes
          };
        });
    } else {
      out.starError = `Star "${starQuery}" not found in sector "${sectorSlug}".`;
    }
  }

  if (includeBrief && hasHandoffBrief) {
    const rawBrief = fs.readFileSync(handoffBriefPath, "utf8");
    const filtered =
      target && !fullBrief
        ? filterHandoffBriefForStar(rawBrief, target, s.stars ?? [], out.connections ?? [])
        : { text: rawBrief, filtered: false, omittedCount: 0, omittedSections: [] };
    const briefText = filtered.text;
    out.handoffBrief = briefText.length <= MAX_BRIEF_CHARS
      ? briefText
      : `${briefText.slice(0, MAX_BRIEF_CHARS)}\n\n[TRUNCATED at ${MAX_BRIEF_CHARS} chars; read full file at campaign-notes/sectors/${sectorSlug}/handoff-brief.md]`;
    if (filtered.filtered) {
      out.handoffBriefFilter = {
        mode: "star-and-1hop",
        omittedCount: filtered.omittedCount,
        omittedSections: filtered.omittedSections
      };
    }
  }

  if (hasSectorSpec) {
    const spec = readJsonFile(specPath);
    const chartScene = (spec.scenes ?? []).find((sc) => sc.role === "sector-chart") ?? spec.scenes?.[0] ?? null;
    if (target && Array.isArray(chartScene?.notes)) {
      out.starMapNote = findMatchingMapNote(chartScene.notes, target);
    }
    const rumorsTable = (spec.rollTables ?? []).find((t) => t.key === "rumors" || /rumor/i.test(t.name ?? "")) ?? null;
    if (Array.isArray(rumorsTable?.results) && rumorsTable.results.length > 0) {
      out.rumors = rumorsTable.results.map((r) => ({ name: r.name, text: r.text }));
    }
    const atlasJournal = (spec.journals ?? []).find((j) => j.role === "atlas" || j.key === "atlas") ?? null;
    const textPages = (atlasJournal?.pages ?? []).filter((p) => p.type !== "image" && p.content);
    if (textPages.length > 0) {
      out.atlasPageNames = textPages.map((p) => p.name);
      if (!hasHandoffBrief || includeAtlas) {
        out.atlasPages = textPages.map((p) => ({ name: p.name, content: p.content }));
      }
    }
  }

  return out;
}

function readGraphNeighborhood(graphPath, query, depth = 2) {
  if (!fs.existsSync(graphPath)) return null;
  const graph = readJsonFile(graphPath);
  const nodesById = new Map((graph.nodes ?? []).map((n) => [n.id, n]));
  const adj = new Map();
  for (const n of graph.nodes ?? []) adj.set(n.id, []);
  for (const e of graph.edges ?? []) {
    if (adj.has(e.from)) adj.get(e.from).push({ other: e.to, edge: e });
    if (adj.has(e.to)) adj.get(e.to).push({ other: e.from, edge: e });
  }

  const q = String(query ?? "").toLowerCase();
  const start =
    nodesById.get(q) ??
    (graph.nodes ?? []).find((n) => String(n.id).toLowerCase().includes(q)) ??
    (graph.nodes ?? []).find((n) => String(n.name).toLowerCase().includes(q)) ??
    (graph.nodes ?? []).find((n) => (n.tags ?? []).some((t) => String(t).toLowerCase().includes(q))) ??
    null;

  if (!start) return { query, found: false };

  const maxDepth = Math.max(1, Math.min(4, Number(depth) || 2));
  const visited = new Set([start.id]);
  const queue = [{ id: start.id, d: 0 }];
  const edges = new Set();
  while (queue.length > 0) {
    const { id, d } = queue.shift();
    if (d >= maxDepth) continue;
    for (const item of adj.get(id) ?? []) {
      edges.add(item.edge);
      if (!visited.has(item.other)) {
        visited.add(item.other);
        queue.push({ id: item.other, d: d + 1 });
      }
    }
  }

  return {
    found: true,
    rootId: start.id,
    depth: maxDepth,
    nodes: [...visited].map((id) => {
      const n = nodesById.get(id);
      return {
        id: n.id,
        type: n.type,
        name: n.name,
        status: n.status,
        ...(n.foundryUuid ? { foundryUuid: n.foundryUuid } : {}),
        summary: n.summary
      };
    }),
    edges: [...edges].map((e) => ({
      from: e.from,
      to: e.to,
      rel: e.rel,
      ...(e.secret ? { secret: true } : {}),
      note: e.note
    }))
  };
}

function readCompendiumSummary(indexPath) {
  if (!fs.existsSync(indexPath)) return null;
  const cache = readJsonFile(indexPath);
  const packs = {};
  let totalEntries = 0;
  for (const [packId, entries] of Object.entries(cache.packs ?? {})) {
    const arr = Array.isArray(entries) ? entries : [];
    const byType = {};
    for (const e of arr) {
      const t = e.type || "unknown";
      byType[t] = (byType[t] ?? 0) + 1;
    }
    packs[packId] = { total: arr.length, byType };
    totalEntries += arr.length;
  }
  return { updatedAt: cache.updatedAt ?? null, totalEntries, packs };
}

export function gatherContext({
  repoRoot = findRepoRoot(),
  sectorSlug = null,
  starQuery = null,
  graphQuery = null,
  depth = 2,
  includeCompendiumSummary = false,
  compendiumQueries = null,
  crMax = undefined,
  limitPerQuery = 10,
  includeBrief = true,
  fullBrief = false,
  includeAtlas = false
} = {}) {
  const sectorsRoot = path.join(repoRoot, "campaign-notes", "sectors");
  const graphPath = path.join(repoRoot, "campaign-notes", "campaign-graph.json");
  const indexPath = path.join(repoRoot, "campaign-notes", "compendium-index.json");

  const result = {};
  if (sectorSlug) {
    result.sector = readSectorContext(sectorsRoot, sectorSlug, starQuery, { includeBrief, fullBrief, includeAtlas });
  } else {
    result.sectors = listSectors(sectorsRoot);
  }

  const effectiveGraphQuery = graphQuery || starQuery || sectorSlug || null;
  if (effectiveGraphQuery && fs.existsSync(graphPath)) {
    result.graph = readGraphNeighborhood(graphPath, effectiveGraphQuery, depth);
  }

  if (includeCompendiumSummary) {
    result.compendiumSummary = readCompendiumSummary(indexPath);
  }

  if (compendiumQueries && fs.existsSync(indexPath)) {
    const cache = readJsonFile(indexPath);
    const hits = batchSearchCompendium(cache, compendiumQueries, {
      ...(crMax !== undefined ? { "cr-max": crMax } : {}),
      "limit-per-query": limitPerQuery
    });
    result.compendiumHits = hits.map((h) =>
      [h.uuid, h.name, h.type ?? "", h.cr ?? "", h.folder ?? ""].join("\t")
    );
  }

  return result;
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    sectorSlug: null,
    starQuery: null,
    graphQuery: null,
    depth: 2,
    includeCompendiumSummary: false,
    compendiumQueries: null,
    crMax: undefined,
    limitPerQuery: 10,
    includeBrief: true,
    fullBrief: false,
    includeAtlas: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--sector") opts.sectorSlug = args[++i];
    else if (a === "--star") opts.starQuery = args[++i];
    else if (a === "--graph") opts.graphQuery = args[++i];
    else if (a === "--depth") opts.depth = Number(args[++i]);
    else if (a === "--compendium-summary") opts.includeCompendiumSummary = true;
    else if (a === "--compendium-queries") opts.compendiumQueries = args[++i];
    else if (a === "--cr-max") opts.crMax = Number(args[++i]);
    else if (a === "--limit-per-query") opts.limitPerQuery = Number(args[++i]);
    else if (a === "--no-brief") opts.includeBrief = false;
    else if (a === "--full-brief") opts.fullBrief = true;
    else if (a === "--include-atlas") opts.includeAtlas = true;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  try {
    const res = gatherContext({ repoRoot: findRepoRoot(), ...opts });
    console.log(JSON.stringify(res));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
