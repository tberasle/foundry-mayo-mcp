#!/usr/bin/env node
/**
 * Sector-Scoped Read-Only Post-Processing Audit & Corpus Extractor.
 *
 * Cross-checks sector.json, sector-spec.json, child system manifests/specs,
 * verse-atlas.json, campaign-graph.json, and (optionally) live Foundry VTT
 * for discrepancies introduced across multi-chat generation:
 *   - Star <-> manifest build/ID synchronization (supports renamed stars)
 *   - Leaked draft/internal star IDs in prose, notes, journals, RollTables
 *   - Duplicate Category-2 custom named NPCs across systems
 *   - Missing @UUID cross-links (GM Sector Atlas, Chart Notes, Quest Compendium,
 *     and plain-text cross-system mention candidates)
 *   - Player-facing spoiler leaks (hidden stars, GM-ONLY / SECRET / SAVE cues)
 *   - campaign-graph.json & verse-atlas.json drift
 *   - Live Foundry broken @UUIDs, broken Regions, missing Sector<->System /
 *     Maw Portal / Border Gate teleports, navigation: true, dup pages, empty folders
 *
 * Outputs (unless --no-write):
 *   - <out-dir>/post-process-audit.json (full findings + compact Sector Corpus)
 *   - <out-dir>/post-process-report.md  (scannable Markdown summary + UUID cheat-sheet)
 *
 * Usage:
 *   node mcp-server/scripts/factory/audit-sector.mjs --sector <slug> [--offline] [--out-dir <dir>] [--no-write] [--json]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFoundryClient } from "../foundry-client.mjs";
import { findRepoRoot, loadCompendiumIndex } from "./lib/catalogs.mjs";
import { readJsonFile, resolveQueryScript, toPosixPath, writeJsonAtomic } from "./lib/manifest.mjs";

const UUID_LINK_RE = /@UUID\[([^\]]+)\]/g;
const COMP_UUID_RE = /^Compendium\.([^.]+\.[^.]+)\.([^.]+)\.([^.]+)$/;
const WORLD_UUID_RE = /^(Scene|Actor|JournalEntry|RollTable|Playlist)\.([^.]+)$/;
const SCENE_REGION_UUID_RE = /^Scene\.([^.]+)\.Region\.([^.]+)$/;
const LOCAL_REGION_UUID_RE = /^Region\.([^.]+)$/;

const GM_SPOILER_TOKENS = ["GM-ONLY", "Scene Brief (SAVE)", "SECRET:"];
const MAX_MENTION_CANDIDATES = 80;
const MAX_PAGE_SUMMARY_CHARS = 320;
const MAX_BIO_SUMMARY_CHARS = 260;

const GENERIC_ARCHETYPE_NAMES = new Set([
  "pilot", "spacer", "smuggler", "interceptor", "recon drone", "defense drone",
  "trooper", "rig", "cog", "probe", "maw guard", "hired gun", "generic orc",
  "coalition marine", "scrap auto-turret", "sun hopper", "ashigaru frame",
  "smuggler light freighter", "pirate interceptor skiff", "shogun", "shōgun",
  "warmage-marine"
]);

const STAR_ADJECTIVE_FOLLOW_RE = "(?!\\s+(?:Sector|Republic|Fleet|Command|High Command|Warmage|Picket|Ordnance|Deserter|Retaliation|Vessel|Corvette|Interceptor|Officer|Military|Nav|Quarantine|Logs|Shipping|Drop|Cleaner|Oni)\\b)";

function stripNonLinkableHtml(html) {
  return String(html ?? "")
    .replace(/@UUID\[[^\]]+\](?:\{[^}]*\})?/g, " ")
    .replace(/<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>/gi, " ")
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function runWithConcurrency(items, limit, fn) {
  if (!items.length) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  let idx = 0;
  const out = new Array(items.length);
  await Promise.all(
    Array.from({ length: cap }, async () => {
      while (idx < items.length) {
        const cur = idx++;
        out[cur] = await fn(items[cur], cur);
      }
    })
  );
  return out;
}

function cleanName(name) {
  return String(name ?? "").replace(/\s+/g, " ").trim();
}

function firstLine(name) {
  return String(name ?? "").split(/\r?\n/)[0].trim();
}

function normalizeTextKey(val) {
  return String(val ?? "")
    .replace(/["'“”‘’`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripHtml(text) {
  return String(text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateText(text, maxChars) {
  const clean = stripHtml(text);
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

function extractStarDisplayAliases(star) {
  const aliases = new Set();
  const lines = String(star?.name ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const bare = line.replace(/\([^)]*\)/g, "").replace(/\[[^\]]*\]/g, "").trim();
    if (bare.length >= 4) aliases.add(bare);
    const parenMatches = line.matchAll(/\(([^)]+)\)/g);
    for (const m of parenMatches) {
      const inner = m[1].trim();
      if (inner.length >= 4 && !/^(MAW|UNREACHABLE)$/i.test(inner)) {
        aliases.add(inner);
      }
    }
  }
  return [...aliases];
}

function runValidateCli(scriptPath, args = ["validate"]) {
  if (!fs.existsSync(scriptPath)) return null;
  try {
    const out = execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    return { ok: true, output: out };
  } catch (err) {
    return {
      ok: false,
      output: String(err.stdout || err.stderr || err.message).trim()
    };
  }
}

function isPlayerFacingJournalName(name) {
  const n = String(name ?? "");
  return /player handout|astrogation chart|player sensor scan/i.test(n);
}

function isGmGuideJournalName(name) {
  const n = String(name ?? "");
  return /gm system dossier|gm location guide|gm sector atlas/i.test(n);
}

function getPrimarySystemScene(manifest) {
  const scenes = manifest?.scenes ?? [];
  return (
    scenes.find((sc) => sc.role === "system") ??
    scenes.find((sc) => sc.key === "sys" || /-sys(tem)?$/i.test(sc.key ?? "")) ??
    scenes.find((sc) => /—\s*system\b/i.test(sc.name ?? "")) ??
    scenes[0] ??
    null
  );
}

function getPrimaryDossierJournal(manifest) {
  const journals = manifest?.journals ?? [];
  return (
    journals.find((j) => j.role === "dossier") ??
    journals.find((j) => j.key === "gm-dossier") ??
    journals.find((j) => /gm system dossier/i.test(j.name ?? "")) ??
    null
  );
}

function loadSystemRecords(repoRoot, sector, sectorSlug) {
  const systemsDir = path.join(repoRoot, "campaign-notes", "systems");
  if (!fs.existsSync(systemsDir)) return [];

  const sectorJsonSuffix = `sectors/${sectorSlug}/sector.json`;
  const sectorFolderPrefix = sector.foundry?.folderPath
    ? `${toPosixPath(sector.foundry.folderPath).replace(/\/+$/, "")}/`
    : null;

  const entries = fs
    .readdirSync(systemsDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && ent.name.toLowerCase().endsWith(".json"))
    .sort((a, b) => a.name.localeCompare(b.name));

  const records = [];
  for (const ent of entries) {
    const manifestPath = path.join(systemsDir, ent.name);
    let manifest;
    try {
      manifest = readJsonFile(manifestPath);
    } catch {
      continue;
    }

    const starChartNorm = toPosixPath(manifest.starChartJson || "");
    const rootFolderNorm = toPosixPath(manifest.rootFolder || "");
    const matchesChart = Boolean(starChartNorm) && starChartNorm.toLowerCase().endsWith(sectorJsonSuffix.toLowerCase());
    const matchesFolder = Boolean(sectorFolderPrefix) && rootFolderNorm.startsWith(sectorFolderPrefix);
    if (!matchesChart && !matchesFolder) continue;

    const slug = manifest.slug || ent.name.replace(/\.json$/i, "");
    const specDir = path.join(systemsDir, slug);
    const fullSpecPath = path.join(specDir, "system-spec.json");
    const rootSpecPath = path.join(specDir, "root-spec.json");
    let spec = null;
    let specPath = null;
    if (fs.existsSync(fullSpecPath)) {
      try {
        spec = readJsonFile(fullSpecPath);
        specPath = toPosixPath(path.relative(repoRoot, fullSpecPath));
      } catch {
        // leave null
      }
    } else if (fs.existsSync(rootSpecPath)) {
      try {
        spec = readJsonFile(rootSpecPath);
        specPath = toPosixPath(path.relative(repoRoot, rootSpecPath));
      } catch {
        // leave null
      }
    }

    records.push({
      slug,
      systemName: manifest.systemName || spec?.name || slug,
      manifestPath: toPosixPath(path.relative(repoRoot, manifestPath)),
      specPath,
      manifest,
      spec,
      primaryScene: getPrimarySystemScene(manifest),
      gmDossier: getPrimaryDossierJournal(manifest),
      matchedStar: null,
      matchMethod: null
    });
  }

  return records;
}

function matchManifestsToStars(stars, systemRecords) {
  const claimedStars = new Set();
  const claimedSystems = new Set();

  // Pass 1: exact systemSceneId match
  for (const rec of systemRecords) {
    if (claimedSystems.has(rec)) continue;
    const sceneIds = new Set((rec.manifest.scenes ?? []).map((sc) => sc.id).filter(Boolean));
    const hit = stars.find((st) => !claimedStars.has(st.id) && st.systemSceneId && sceneIds.has(st.systemSceneId));
    if (hit) {
      rec.matchedStar = hit;
      rec.matchMethod = "systemSceneId";
      claimedStars.add(hit.id);
      claimedSystems.add(rec);
    }
  }

  // Pass 2: exact spec.sector.starId match
  for (const rec of systemRecords) {
    if (claimedSystems.has(rec)) continue;
    const specStarId = rec.spec?.sector?.starId;
    if (!specStarId) continue;
    const hit = stars.find((st) => !claimedStars.has(st.id) && st.id === specStarId);
    if (hit) {
      rec.matchedStar = hit;
      rec.matchMethod = "spec.sector.starId";
      claimedStars.add(hit.id);
      claimedSystems.add(rec);
    }
  }

  // Pass 3: exact star.id === manifest.slug (case-insensitive)
  for (const rec of systemRecords) {
    if (claimedSystems.has(rec)) continue;
    const slugLow = rec.slug.toLowerCase();
    const hit = stars.find((st) => !claimedStars.has(st.id) && String(st.id).toLowerCase() === slugLow);
    if (hit) {
      rec.matchedStar = hit;
      rec.matchMethod = "star.id===slug";
      claimedStars.add(hit.id);
      claimedSystems.add(rec);
    }
  }

  // Pass 4: normalized first-line star.name matches manifest.slug or manifest.systemName
  for (const rec of systemRecords) {
    if (claimedSystems.has(rec)) continue;
    const slugKey = normalizeTextKey(rec.slug);
    const nameKey = normalizeTextKey(rec.systemName);
    const hit = stars.find((st) => {
      if (claimedStars.has(st.id)) return false;
      const starFirstKey = normalizeTextKey(firstLine(st.name));
      return starFirstKey && (starFirstKey === slugKey || starFirstKey === nameKey);
    });
    if (hit) {
      rec.matchedStar = hit;
      rec.matchMethod = "star.name";
      claimedStars.add(hit.id);
      claimedSystems.add(rec);
    }
  }

  return claimedStars;
}

function getLeakableStarIds(stars) {
  const out = [];
  for (const st of stars) {
    const id = String(st.id ?? "").trim();
    if (!id) continue;
    const clean = cleanName(st.name).toLowerCase();
    if (!clean.includes(id.toLowerCase())) {
      out.push({ id, name: cleanName(st.name), regex: new RegExp(`\\b${escapeRegex(id)}\\b`, "i") });
    }
  }
  return out;
}

function scanTextForIdLeaks(text, leakableIds, location, targetArr) {
  const plain = stripHtml(text);
  if (!plain) return;
  const src = String(location?.source ?? "");
  const scope = src === "sector-spec.json" || src.startsWith("spec:") ? "historical" : "live";
  for (const entry of leakableIds) {
    if (entry.regex.test(plain)) {
      const m = plain.match(entry.regex);
      const idx = m?.index ?? 0;
      const snippet = plain.slice(Math.max(0, idx - 35), Math.min(plain.length, idx + entry.id.length + 35)).trim();
      targetArr.push({
        leakedId: entry.id,
        canonicalName: entry.name,
        scope,
        ...location,
        snippet
      });
    }
  }
}

function collectCompendiumActorNames(compIndex) {
  const names = new Set();
  if (!compIndex?.exists) return names;
  for (const entry of compIndex.byUuid?.values?.() ?? []) {
    if (entry?.type === "Actor" && entry?.name) {
      names.add(normalizeTextKey(entry.name));
    }
  }
  return names;
}

function getCustomNamedNpcsForRecord(rec, compendiumActorNames) {
  const specActors = Array.isArray(rec.spec?.actors) ? rec.spec.actors : [];
  const importNames = new Set(
    (rec.spec?.importActors ?? []).map((a) => normalizeTextKey(a?.name)).filter(Boolean)
  );
  const importKeys = new Set(
    (rec.spec?.importActors ?? []).map((a) => String(a?.key ?? "").trim()).filter(Boolean)
  );
  const manifestActors = Array.isArray(rec.manifest?.actors) ? rec.manifest.actors : [];
  const manifestByKey = new Map();
  const manifestByName = new Map();
  for (const ma of manifestActors) {
    if (ma?.key) manifestByKey.set(ma.key, ma);
    if (ma?.name) manifestByName.set(normalizeTextKey(ma.name), ma);
  }

  const results = [];
  const seenIds = new Set();

  if (specActors.length > 0) {
    for (const sa of specActors) {
      if (sa?.category === 3) continue;
      if (sa?.type === "vehicle") continue;
      const norm = normalizeTextKey(sa?.name);
      if (!norm || importNames.has(norm)) continue;
      const ma = manifestByKey.get(sa.key) ?? manifestByName.get(norm) ?? null;
      const actorId = ma?.id ?? null;
      if (actorId && seenIds.has(actorId)) continue;
      if (actorId) seenIds.add(actorId);
      results.push({
        key: sa.key ?? null,
        id: actorId,
        name: sa.name,
        normName: norm,
        systemSlug: rec.slug,
        systemName: rec.systemName,
        folder: ma?.folder ?? rec.manifest.rootFolder ?? null,
        species: sa.species ?? sa.shorthand?.subtype ?? sa.shorthand?.creatureType ?? null,
        cr: sa.shorthand?.cr ?? sa.cr ?? null,
        biographySummary: sa.shorthand?.biography ? truncateText(sa.shorthand.biography, MAX_BIO_SUMMARY_CHARS) : null
      });
    }
    return results;
  }

  // Fallback when system-spec.json is absent: infer from manifest.actors minus compendium names
  for (const ma of manifestActors) {
    if (ma?.category === 3 || ma?.imported === true || ma?.source === "compendium") continue;
    if (ma?.key && importKeys.has(String(ma.key).trim())) continue;
    const norm = normalizeTextKey(ma?.name);
    if (!norm || GENERIC_ARCHETYPE_NAMES.has(norm) || compendiumActorNames.has(norm) || importNames.has(norm)) continue;
    if (ma?.id && seenIds.has(ma.id)) continue;
    if (ma?.id) seenIds.add(ma.id);
    results.push({
      key: ma.key ?? null,
      id: ma.id ?? null,
      name: ma.name,
      normName: norm,
      systemSlug: rec.slug,
      systemName: rec.systemName,
      folder: ma.folder ?? rec.manifest.rootFolder ?? null,
      species: null,
      cr: null,
      biographySummary: null
    });
  }
  return results;
}

function findGraphNodeForStar(graphNodes, star, rec) {
  const candidates = new Set();
  if (star?.id) candidates.add(String(star.id).toLowerCase());
  if (rec?.slug) candidates.add(String(rec.slug).toLowerCase());
  if (rec?.systemName) candidates.add(normalizeTextKey(rec.systemName));
  if (star?.name) candidates.add(normalizeTextKey(firstLine(star.name)));

  return (
    graphNodes.find((n) => candidates.has(String(n.id ?? "").toLowerCase())) ??
    graphNodes.find((n) => {
      if (n.type !== "system" && n.type !== "location" && n.type !== "station" && n.type !== "star") return false;
      const nName = normalizeTextKey(n.name);
      return nName && candidates.has(nName);
    }) ??
    (rec?.primaryScene?.id
      ? graphNodes.find((n) => n.foundryUuid === `Scene.${rec.primaryScene.id}`)
      : null) ??
    null
  );
}

function buildGraphSubgraph(graph, sector, systemRecords) {
  if (!graph) return { nodes: [], edges: [] };
  const allNodes = graph.nodes ?? [];
  const allEdges = graph.edges ?? [];
  const byId = new Map(allNodes.map((n) => [n.id, n]));
  const adj = new Map();
  for (const n of allNodes) adj.set(n.id, []);
  for (const e of allEdges) {
    if (adj.has(e.from)) adj.get(e.from).push({ other: e.to, edge: e });
    if (adj.has(e.to)) adj.get(e.to).push({ other: e.from, edge: e });
  }

  const seedIds = new Set();
  const pcIds = new Set();
  const sectorCodeLow = String(sector.sectorCode ?? "").toLowerCase();
  const sectorSlugLow = String(sector.slug ?? "").toLowerCase();
  const matchTokens = new Set([sectorCodeLow, sectorSlugLow].filter(Boolean));
  for (const st of sector.stars ?? []) matchTokens.add(String(st.id).toLowerCase());
  for (const rec of systemRecords) matchTokens.add(String(rec.slug).toLowerCase());

  for (const n of allNodes) {
    const idLow = String(n.id ?? "").toLowerCase();
    const locLow = String(n.location ?? "").toLowerCase();
    const tags = (n.tags ?? []).map((t) => String(t).toLowerCase());
    if (n.type === "pc") {
      pcIds.add(n.id);
    }
    if (
      matchTokens.has(idLow) ||
      matchTokens.has(locLow) ||
      tags.some((t) => matchTokens.has(t))
    ) {
      seedIds.add(n.id);
    }
  }

  const visited = new Set([...seedIds, ...pcIds]);
  const queue = [...seedIds].map((id) => ({ id, depth: 0 }));
  const edgeSet = new Set();
  while (queue.length > 0) {
    const { id, depth } = queue.shift();
    if (depth >= 2) continue;
    for (const item of adj.get(id) ?? []) {
      edgeSet.add(item.edge);
      if (!visited.has(item.other)) {
        visited.add(item.other);
        queue.push({ id: item.other, depth: depth + 1 });
      }
    }
  }

  // Include direct (1-hop) edges for PCs without cascading depth-2 into unrelated sectors
  for (const pcId of pcIds) {
    for (const item of adj.get(pcId) ?? []) {
      edgeSet.add(item.edge);
      visited.add(item.other);
    }
  }

  return {
    nodes: [...visited].map((id) => byId.get(id)).filter(Boolean),
    edges: [...edgeSet]
  };
}

/**
 * Formats a sector post-processing audit report as scannable Markdown with UUID cheat-sheet.
 */
export function formatSectorAuditMarkdown(report, { includeHistorical = false } = {}) {
  const counts = report.summary ?? {};
  const lines = [
    `# Sector Post-Processing Audit — ${report.sectorName} (\`${report.sectorCode}\`)`,
    "",
    `- **Generated:** ${report.checkedAt} (${report.mode} mode)`,
    `- **Status:** **${report.ok ? "CLEAN" : "DISCREPANCIES FOUND"}**`,
    `- **Built Systems Discovered:** **${report.systems.length}** (${counts.unbuiltStars ?? 0} unbuilt planned stars)`,
    `- **Quest Compendium Journal:** ${report.questJournalId ? `\`JournalEntry.${report.questJournalId}\`` : "**Missing** (recommended to create)"}`,
    "",
    "## Issue Summary",
    "| Category | Count |",
    "| :--- | ---: |",
    `| Star ↔ Manifest Sync Issues | ${report.starSyncIssues.length} |`,
    `| Leaked Draft Star IDs (Live / Historical) | ${counts.liveIdLeakIssues ?? report.idLeakIssues.filter((l) => l.scope !== "historical").length} / ${counts.historicalIdLeakIssues ?? report.idLeakIssues.filter((l) => l.scope === "historical").length} |`,
    `| Duplicate Custom Named NPCs | ${report.duplicateActors.length} |`,
    `| Missing Cross-Links (Atlas / Chart / Quest) | ${report.missingCrossLinks.filter((c) => c.kind !== "candidate-crosslink").length} |`,
    `| Candidate Cross-System \`@UUID\` Links | ${report.missingCrossLinks.filter((c) => c.kind === "candidate-crosslink").length} |`,
    `| Player-Facing Spoiler Leaks | ${report.spoilerLeaks.length} |`,
    `| Graph / Verse-Atlas Drift | ${report.graphSyncIssues.length} |`,
    `| Broken \`@UUID\` Links (Live) | ${report.brokenUuids.length} |`,
    `| Broken Region Teleports (Live) | ${report.brokenRegions.length} |`,
    `| Sector / Maw / Gate Traversal Issues (Live) | ${report.traversalIssues.length} |`,
    `| Hygiene Issues (Nav / Dup Pages / Empty Folders / SAVE Briefs) | ${report.hygieneIssues.length} |`
  ];

  lines.push("", "## Built Systems Inventory", "| Star ID | Star Name | System Slug | Match | Primary Scene UUID | GM Dossier UUID |", "| :--- | :--- | :--- | :--- | :--- | :--- |");
  for (const sys of report.systems) {
    lines.push(
      `| \`${sys.starId ?? "—"}\` | ${sys.starName ?? "—"} | \`${sys.slug}\` | ${sys.matchMethod ?? "UNMATCHED"} | ${sys.primarySceneId ? `\`Scene.${sys.primarySceneId}\`` : "—"} | ${sys.gmDossierId ? `\`JournalEntry.${sys.gmDossierId}\`` : "—"} |`
    );
  }

  if (report.unbuiltStars.length > 0) {
    lines.push("", "### Unbuilt Planned Stars (Informational)");
    for (const st of report.unbuiltStars) {
      lines.push(`- \`${st.id}\` — **${cleanName(st.name)}**${st.hidden ? " *(hidden)*" : ""}`);
    }
  }

  if (report.starSyncIssues.length > 0) {
    lines.push("", "## Star ↔ Manifest Sync Issues");
    for (const iss of report.starSyncIssues) {
      lines.push(`- **[${iss.kind}]** ${iss.message}`);
    }
  }

  const shownLeaks =
    report.mode === "live" && !includeHistorical
      ? report.idLeakIssues.filter((lk) => lk.scope !== "historical")
      : report.idLeakIssues;
  const hiddenHistoricalCount = report.idLeakIssues.length - shownLeaks.length;
  if (shownLeaks.length > 0) {
    lines.push("", `## Leaked Draft Star IDs (${shownLeaks.length}${hiddenHistoricalCount > 0 ? ` live; ${hiddenHistoricalCount} historical omitted` : ""})`);
    for (const lk of shownLeaks.slice(0, 60)) {
      lines.push(`- \`${lk.leakedId}\` (→ *${lk.canonicalName}*) in **${lk.source}** (${lk.location}): *"${lk.snippet}"*`);
    }
    if (shownLeaks.length > 60) lines.push(`- *...and ${shownLeaks.length - 60} more in \`post-process-audit.json\`.*`);
  } else if (hiddenHistoricalCount > 0) {
    lines.push("", `## Leaked Draft Star IDs (0 live; ${hiddenHistoricalCount} historical in local build specs omitted — pass \`--include-historical\` to list)`);
  }

  if (report.duplicateActors.length > 0) {
    lines.push("", "## Duplicate Custom Named NPCs");
    for (const dup of report.duplicateActors) {
      const refs = dup.instances.map((i) => `\`Actor.${i.id ?? "?"}\` (${i.systemSlug})`).join(", ");
      lines.push(`- **${dup.displayName}** — ${dup.instances.length} instances: ${refs}`);
    }
  }

  const requiredLinks = report.missingCrossLinks.filter((c) => c.kind !== "candidate-crosslink");
  const candidateLinks = report.missingCrossLinks.filter((c) => c.kind === "candidate-crosslink");
  if (requiredLinks.length > 0) {
    lines.push("", "## Missing Required Cross-Links");
    for (const mc of requiredLinks) {
      lines.push(`- **[${mc.kind}]** ${mc.message}`);
    }
  }
  if (candidateLinks.length > 0) {
    lines.push("", `## Candidate Cross-System \`@UUID\` Links (${candidateLinks.length})`);
    for (const mc of candidateLinks.slice(0, 40)) {
      lines.push(`- **${mc.fromJournal}** / *${mc.pageName}*: mentions **${mc.targetName}** → \`${mc.suggestedUuid}\``);
    }
    if (candidateLinks.length > 40) lines.push(`- *...and ${candidateLinks.length - 40} more in \`post-process-audit.json\`.*`);
  }

  if (report.spoilerLeaks.length > 0) {
    lines.push("", "## Player-Facing Spoiler Leaks");
    for (const sp of report.spoilerLeaks) {
      lines.push(`- **${sp.journalName}** / *${sp.pageName}*: leaked \`${sp.term}\` (${sp.kind})`);
    }
  }

  if (report.graphSyncIssues.length > 0) {
    lines.push("", "## Graph & Verse-Atlas Sync Issues");
    for (const gi of report.graphSyncIssues) {
      lines.push(`- **[${gi.kind}]** ${gi.message}`);
    }
  }

  if (report.brokenUuids.length > 0) {
    lines.push("", "## Broken `@UUID` Links (Live)");
    for (const b of report.brokenUuids.slice(0, 50)) {
      lines.push(`- **${b.journalName}** / *${b.pageName}*: \`${b.uuid}\` (${b.reason})`);
    }
  }

  if (report.brokenRegions.length > 0) {
    lines.push("", "## Broken Region Teleports (Live)");
    for (const br of report.brokenRegions.slice(0, 50)) {
      lines.push(`- **${br.sceneName}** / *${br.regionName}*: \`${br.target}\` (${br.reason})`);
    }
  }

  if (report.traversalIssues.length > 0) {
    lines.push("", "## Sector / Maw / Border Gate Traversal Issues (Live)");
    for (const ti of report.traversalIssues) {
      lines.push(`- **[${ti.kind}]** ${ti.message}`);
    }
  }

  if (report.hygieneIssues.length > 0) {
    lines.push("", "## Sector Hygiene Issues (Live)");
    for (const hi of report.hygieneIssues.slice(0, 50)) {
      lines.push(`- **[${hi.kind}]** ${hi.message}`);
    }
  }

  // UUID Reference Cheat-Sheet
  const ui = report.corpus?.uuidIndex ?? {};
  lines.push("", "## Exact UUID Reference Cheat-Sheet");
  if ((ui.scenes ?? []).length > 0) {
    lines.push("", "### Scenes");
    for (const sc of ui.scenes) {
      lines.push(`- \`@UUID[Scene.${sc.id}]{${sc.name}}\`${sc.systemSlug ? ` *(${sc.systemSlug})*` : " *(sector)*"}`);
    }
  }
  if ((ui.actors ?? []).length > 0) {
    lines.push("", "### Custom Named NPCs (Category 2)");
    for (const ac of ui.actors) {
      lines.push(`- \`@UUID[Actor.${ac.id}]{${ac.name}}\` *(${ac.systemSlug})*`);
    }
  }
  if ((ui.journals ?? []).length > 0) {
    lines.push("", "### Key Journals");
    for (const jr of ui.journals) {
      lines.push(`- \`@UUID[JournalEntry.${jr.id}]{${jr.name}}\``);
    }
  }
  if ((ui.rollTables ?? []).length > 0) {
    lines.push("", "### RollTables");
    for (const rt of ui.rollTables) {
      lines.push(`- \`@UUID[RollTable.${rt.id}]{${rt.name}}\``);
    }
  }
  if ((ui.loot ?? []).length > 0) {
    lines.push("", "### Loot Compendium Items");
    for (const lt of ui.loot.slice(0, 60)) {
      lines.push(`- \`@UUID[${lt.uuid}]{${lt.name}}\` *(${lt.systemSlug})*`);
    }
    if (ui.loot.length > 60) lines.push(`- *...and ${ui.loot.length - 60} more in \`post-process-audit.json\`.*`);
  }

  return lines.join("\n") + "\n";
}

/**
 * Runs a read-only sector post-processing audit and extracts a compact Sector Corpus.
 */
export async function auditSector(client, opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const sectorSlug = opts.sectorSlug;
  if (!sectorSlug) throw new Error("sectorSlug is required.");

  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency) || 4));
  const sectorDir = path.join(repoRoot, "campaign-notes", "sectors", sectorSlug);
  const sectorJsonPath = path.join(sectorDir, "sector.json");
  if (!fs.existsSync(sectorJsonPath)) {
    throw new Error(`sector.json not found for "${sectorSlug}" at ${sectorJsonPath}`);
  }

  const sector = readJsonFile(sectorJsonPath);
  const sectorSpecPath = path.join(sectorDir, "sector-spec.json");
  const sectorSpec = fs.existsSync(sectorSpecPath) ? readJsonFile(sectorSpecPath) : null;
  const handoffBriefPath = path.join(sectorDir, "handoff-brief.md");
  const hasHandoffBrief = fs.existsSync(handoffBriefPath);
  const handoffBriefPreview = hasHandoffBrief
    ? fs.readFileSync(handoffBriefPath, "utf8").split(/\r?\n/).slice(0, 20).join("\n")
    : null;

  const atlasPath = path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json");
  const verseAtlas = fs.existsSync(atlasPath) ? readJsonFile(atlasPath) : null;
  const graphPath = path.join(repoRoot, "campaign-notes", "campaign-graph.json");
  const campaignGraph = fs.existsSync(graphPath) ? readJsonFile(graphPath) : null;
  const compIndex = loadCompendiumIndex(repoRoot);
  const compendiumActorNames = collectCompendiumActorNames(compIndex);

  const stars = sector.stars ?? [];
  const systemRecords = loadSystemRecords(repoRoot, sector, sectorSlug);
  matchManifestsToStars(stars, systemRecords);

  // Build quick lookup sets
  const sectorFolderPath = sector.foundry?.folderPath
    ? toPosixPath(sector.foundry.folderPath).replace(/\/+$/, "")
    : null;

  // Live Foundry fetch (optional)
  let live = null;
  const liveJournalsById = new Map();
  const liveNotesBySceneId = new Map();
  const idSets = {
    Scene: new Set(),
    Actor: new Set(),
    JournalEntry: new Set(),
    RollTable: new Set(),
    Playlist: new Set()
  };

  if (client) {
    const [scenesRaw, actorsRaw, journalsRaw, foldersRaw, tablesRaw, playlistsRaw] = await Promise.all([
      client.request("scenes.list", {}),
      client.request("actors.list", { limit: 5000 }),
      client.request("journals.list", {}),
      client.request("folders.list", {}),
      client.request("rolltables.manage", { operation: "list" }),
      client.request("playlists.manage", { operation: "list" })
    ]);

    const scenes = Array.isArray(scenesRaw) ? scenesRaw : (scenesRaw?.scenes ?? []);
    const actors = Array.isArray(actorsRaw) ? actorsRaw : (actorsRaw?.actors ?? []);
    const journals = Array.isArray(journalsRaw) ? journalsRaw : (journalsRaw?.journals ?? []);
    const folders = Array.isArray(foldersRaw) ? foldersRaw : (foldersRaw?.folders ?? []);
    const tables = Array.isArray(tablesRaw) ? tablesRaw : (tablesRaw?.tables ?? []);
    const playlists = Array.isArray(playlistsRaw) ? playlistsRaw : (playlistsRaw?.playlists ?? []);

    idSets.Scene = new Set(scenes.map((s) => s.id).filter(Boolean));
    idSets.Actor = new Set(actors.map((a) => a.id).filter(Boolean));
    idSets.JournalEntry = new Set(journals.map((j) => j.id).filter(Boolean));
    idSets.RollTable = new Set(tables.map((t) => t.id).filter(Boolean));
    idSets.Playlist = new Set(playlists.map((p) => p.id).filter(Boolean));

    // Identify sector-owned doc IDs
    const manifestSceneIds = new Set();
    const manifestJournalIds = new Set();
    const manifestActorIds = new Set();
    const manifestTableIds = new Set(sector.foundry?.rollTableIds ?? []);
    for (const rec of systemRecords) {
      for (const s of rec.manifest.scenes ?? []) if (s?.id) manifestSceneIds.add(s.id);
      for (const j of rec.manifest.journals ?? []) if (j?.id) manifestJournalIds.add(j.id);
      for (const a of rec.manifest.actors ?? []) if (a?.id) manifestActorIds.add(a.id);
      for (const t of rec.manifest.rollTables ?? []) if (t?.id) manifestTableIds.add(t.id);
    }
    if (sector.foundry?.sceneId) manifestSceneIds.add(sector.foundry.sceneId);
    for (const jid of [
      sector.foundry?.atlasJournalId,
      sector.foundry?.handoutJournalId,
      sector.foundry?.mapNotesJournalId,
      sector.foundry?.questJournalId
    ]) {
      if (jid) manifestJournalIds.add(jid);
    }

    const inSectorFolder = (folder) => {
      if (!sectorFolderPath || !folder) return false;
      const fp = toPosixPath(folder);
      return fp === sectorFolderPath || fp.startsWith(`${sectorFolderPath}/`);
    };

    const sectorScenes = scenes.filter((s) => inSectorFolder(s.folder) || manifestSceneIds.has(s.id));
    const sectorJournals = journals.filter((j) => inSectorFolder(j.folder) || manifestJournalIds.has(j.id));
    const sectorActors = actors.filter((a) => inSectorFolder(a.folder) || manifestActorIds.has(a.id));
    const sectorTables = tables.filter((t) => inSectorFolder(t.folder) || manifestTableIds.has(t.id));
    const sectorPlaylists = playlists.filter((p) => inSectorFolder(p.folder) || p.id === sector.foundry?.playlistId);

    // Fetch full sector journals concurrently
    await runWithConcurrency(sectorJournals, concurrency, async (jSum) => {
      try {
        const full = await client.request("journals.get", { journalId: jSum.id, contentMode: "html" });
        liveJournalsById.set(jSum.id, full);
      } catch {
        // leave uncached
      }
    });

    // Fetch chart notes & regions concurrently
    const regionsByScene = new Map();
    const allSectorRegions = [];
    await runWithConcurrency(sectorScenes, concurrency, async (sc) => {
      try {
        const regRes = await client.request("regions.list", { sceneId: sc.id });
        const regs = Array.isArray(regRes) ? regRes : (regRes?.regions ?? []);
        regionsByScene.set(sc.id, regs);
        for (const r of regs) allSectorRegions.push({ sceneId: sc.id, sceneName: sc.name, region: r });
      } catch {
        // ignore
      }
      if (sc.id === sector.foundry?.sceneId) {
        try {
          const nRes = await client.request("notes.list", { sceneId: sc.id });
          liveNotesBySceneId.set(sc.id, Array.isArray(nRes) ? nRes : (nRes?.notes ?? []));
        } catch {
          // ignore
        }
      }
    });

    live = {
      scenes,
      actors,
      journals,
      folders,
      tables,
      playlists,
      sectorScenes,
      sectorJournals,
      sectorActors,
      sectorTables,
      sectorPlaylists,
      regionsByScene,
      allSectorRegions,
      inSectorFolder
    };
  }

  // 1. Star <-> manifest synchronization
  const starSyncIssues = [];
  const matchedStarIds = new Set();
  for (const rec of systemRecords) {
    if (!rec.matchedStar) {
      starSyncIssues.push({
        kind: "unmatched-manifest",
        systemSlug: rec.slug,
        message: `System manifest "${rec.manifestPath}" belongs to ${sectorSlug} but matched no star in sector.json.`
      });
      continue;
    }
    const st = rec.matchedStar;
    matchedStarIds.add(st.id);
    if (!st.built) {
      starSyncIssues.push({
        kind: "star-not-marked-built",
        starId: st.id,
        systemSlug: rec.slug,
        message: `Star "${st.id}" (${cleanName(st.name)}) has built: false in sector.json, but manifest "${rec.manifestPath}" exists.`
      });
    }
    const primarySceneId = rec.primaryScene?.id ?? null;
    if (primarySceneId && st.systemSceneId !== primarySceneId) {
      starSyncIssues.push({
        kind: "scene-id-mismatch",
        starId: st.id,
        systemSlug: rec.slug,
        expected: primarySceneId,
        actual: st.systemSceneId ?? null,
        message: `Star "${st.id}" has systemSceneId "${st.systemSceneId ?? "null"}", expected "${primarySceneId}" from "${rec.manifestPath}".`
      });
    }
  }

  const unbuiltStars = [];
  for (const st of stars) {
    if (st.built) {
      if (!st.systemSceneId) {
        starSyncIssues.push({
          kind: "built-missing-scene-id",
          starId: st.id,
          message: `Star "${st.id}" (${cleanName(st.name)}) is marked built: true but has no systemSceneId.`
        });
      }
      if (!matchedStarIds.has(st.id)) {
        starSyncIssues.push({
          kind: "built-missing-manifest",
          starId: st.id,
          message: `Star "${st.id}" (${cleanName(st.name)}) is marked built: true but no matching system manifest was found.`
        });
      }
    } else if (!st.unreachable) {
      unbuiltStars.push({
        id: st.id,
        name: cleanName(st.name),
        hidden: Boolean(st.hidden),
        faction: st.faction ?? null
      });
    }
  }

  // 2. Leaked draft/internal star IDs
  const idLeakIssues = [];
  const leakableIds = getLeakableStarIds(stars);
  for (const f of sector.factions ?? []) {
    scanTextForIdLeaks(f.goal, leakableIds, { source: "sector.json", location: `factions[${f.name}].goal` }, idLeakIssues);
    scanTextForIdLeaks(f.clock, leakableIds, { source: "sector.json", location: `factions[${f.name}].clock` }, idLeakIssues);
  }
  for (const st of stars) {
    scanTextForIdLeaks(st.hook, leakableIds, { source: "sector.json", location: `stars[${st.id}].hook` }, idLeakIssues);
  }
  for (const l of sector.lanes ?? []) {
    scanTextForIdLeaks(l.notes, leakableIds, { source: "sector.json", location: `lanes[${l.from}→${l.to}].notes` }, idLeakIssues);
  }

  if (sectorSpec) {
    for (const sc of sectorSpec.scenes ?? []) {
      for (const n of sc.notes ?? []) {
        scanTextForIdLeaks(n.description, leakableIds, { source: "sector-spec.json", location: `note:${n.label}` }, idLeakIssues);
      }
    }
    for (const j of sectorSpec.journals ?? []) {
      for (const p of j.pages ?? []) {
        if (p.type === "image") continue;
        scanTextForIdLeaks(p.content, leakableIds, { source: "sector-spec.json", location: `journal:${j.name}/${p.name}` }, idLeakIssues);
      }
    }
    for (const rt of sectorSpec.rollTables ?? []) {
      for (const r of rt.results ?? []) {
        scanTextForIdLeaks(r.description ?? r.text, leakableIds, { source: "sector-spec.json", location: `rollTable:${rt.name}/${r.name ?? ""}` }, idLeakIssues);
      }
    }
  }

  // System journals: live if connected, else local system-spec.json
  const sysJournalSources = [];
  if (live) {
    const sectorChartJournalIds = new Set(
      [sector.foundry?.atlasJournalId, sector.foundry?.handoutJournalId, sector.foundry?.mapNotesJournalId, sector.foundry?.questJournalId].filter(Boolean)
    );
    for (const [jid, jDoc] of liveJournalsById.entries()) {
      if (sectorChartJournalIds.has(jid)) continue;
      for (const p of jDoc.pages ?? []) {
        if (p.type === "image") continue;
        scanTextForIdLeaks(p.content, leakableIds, { source: `Foundry:${jDoc.name}`, location: `page:${p.name}` }, idLeakIssues);
        sysJournalSources.push({ journalId: jid, journalName: jDoc.name, pageName: p.name ?? "", content: p.content ?? "" });
      }
    }
  } else {
    for (const rec of systemRecords) {
      for (const j of rec.spec?.journals ?? []) {
        for (const p of j.pages ?? []) {
          if (p.type === "image") continue;
          scanTextForIdLeaks(p.content, leakableIds, { source: `spec:${rec.slug}/${j.name}`, location: `page:${p.name}` }, idLeakIssues);
          sysJournalSources.push({ journalId: null, journalName: j.name, systemSlug: rec.slug, pageName: p.name ?? "", content: p.content ?? "" });
        }
      }
      for (const sc of rec.spec?.scenes ?? []) {
        for (const n of sc.notes ?? []) {
          scanTextForIdLeaks(n.description, leakableIds, { source: `spec:${rec.slug}/${sc.name}`, location: `note:${n.label}` }, idLeakIssues);
        }
      }
    }
  }

  // 3. Duplicate Category-2 custom named NPCs across systems
  const allNamedNpcs = [];
  const npcByNormName = new Map();
  for (const rec of systemRecords) {
    const customNpcs = getCustomNamedNpcsForRecord(rec, compendiumActorNames);
    for (const npc of customNpcs) {
      allNamedNpcs.push(npc);
      if (!npcByNormName.has(npc.normName)) npcByNormName.set(npc.normName, []);
      npcByNormName.get(npc.normName).push(npc);
    }
  }

  const duplicateActors = [];
  for (const [normName, instances] of npcByNormName.entries()) {
    const distinctIds = new Set(instances.map((i) => i.id).filter(Boolean));
    if (distinctIds.size >= 2 || (distinctIds.size === 0 && instances.length >= 2 && new Set(instances.map((i) => i.systemSlug)).size >= 2)) {
      duplicateActors.push({
        normName,
        displayName: instances[0].name,
        instances: instances.map((i) => ({
          id: i.id,
          name: i.name,
          systemSlug: i.systemSlug,
          systemName: i.systemName,
          folder: i.folder
        }))
      });
    }
  }

  // 4. Missing cross-links (Atlas, Chart Map Notes, Quest Compendium, and plain-text candidates)
  const missingCrossLinks = [];
  if (!sector.foundry?.questJournalId) {
    missingCrossLinks.push({
      kind: "missing-quest-compendium",
      message: `No foundry.questJournalId recorded in sector.json — create "<Sector Name> — GM Quest & Arc Compendium" via post-process-sector.`
    });
  }

  let atlasCombinedText = "";
  if (live && sector.foundry?.atlasJournalId && liveJournalsById.has(sector.foundry.atlasJournalId)) {
    atlasCombinedText = (liveJournalsById.get(sector.foundry.atlasJournalId).pages ?? [])
      .map((p) => String(p.content ?? ""))
      .join("\n");
  } else if (sectorSpec) {
    const atlasJ = (sectorSpec.journals ?? []).find((j) => j.role === "atlas" || j.key === "atlas");
    atlasCombinedText = (atlasJ?.pages ?? []).map((p) => String(p.content ?? "")).join("\n");
  }

  if (sector.foundry?.questJournalId && atlasCombinedText && !atlasCombinedText.includes(`JournalEntry.${sector.foundry.questJournalId}`)) {
    missingCrossLinks.push({
      kind: "atlas-missing-quest-link",
      targetUuid: `JournalEntry.${sector.foundry.questJournalId}`,
      message: `GM Sector Atlas does not link to Quest Compendium @UUID[JournalEntry.${sector.foundry.questJournalId}].`
    });
  }

  let chartNotesText = "";
  if (live && sector.foundry?.mapNotesJournalId && liveJournalsById.has(sector.foundry.mapNotesJournalId)) {
    chartNotesText = (liveJournalsById.get(sector.foundry.mapNotesJournalId).pages ?? [])
      .map((p) => String(p.content ?? ""))
      .join("\n");
  } else if (sectorSpec) {
    const chartSc = (sectorSpec.scenes ?? []).find((sc) => sc.role === "sector-chart") ?? sectorSpec.scenes?.[0];
    chartNotesText = (chartSc?.notes ?? []).map((n) => String(n.description ?? "")).join("\n");
  }

  for (const rec of systemRecords) {
    if (rec.primaryScene?.id) {
      const sceneUuid = `Scene.${rec.primaryScene.id}`;
      if (atlasCombinedText && !atlasCombinedText.includes(sceneUuid)) {
        missingCrossLinks.push({
          kind: "atlas-missing-scene-link",
          systemSlug: rec.slug,
          targetUuid: sceneUuid,
          message: `GM Sector Atlas is missing @UUID[${sceneUuid}] for built system "${rec.systemName}".`
        });
      }
      if (chartNotesText && !chartNotesText.includes(sceneUuid)) {
        missingCrossLinks.push({
          kind: "chart-note-missing-scene-link",
          systemSlug: rec.slug,
          targetUuid: sceneUuid,
          message: `Sector Star Chart map notes are missing @UUID[${sceneUuid}] for built system "${rec.systemName}".`
        });
      }
    }
    if (rec.gmDossier?.id) {
      const dossierUuid = `JournalEntry.${rec.gmDossier.id}`;
      if (atlasCombinedText && !atlasCombinedText.includes(dossierUuid)) {
        missingCrossLinks.push({
          kind: "atlas-missing-dossier-link",
          systemSlug: rec.slug,
          targetUuid: dossierUuid,
          message: `GM Sector Atlas is missing @UUID[${dossierUuid}] for "${rec.gmDossier.name}".`
        });
      }
    }
  }

  // Plain-text cross-system mention candidates in GM guides/dossiers
  const targetSystems = systemRecords
    .filter((r) => r.primaryScene?.id)
    .map((r) => {
      const aliases = new Set([cleanName(r.systemName)]);
      if (r.matchedStar) {
        for (const a of extractStarDisplayAliases(r.matchedStar)) aliases.add(a);
      }
      return {
        slug: r.slug,
        name: r.systemName,
        uuid: `Scene.${r.primaryScene.id}`,
        regexes: [...aliases]
          .filter((a) => a.length >= 4 && !/^(system|orbit|station|outpost)$/i.test(a))
          .map((a) => new RegExp(`\\b${escapeRegex(a)}\\b${STAR_ADJECTIVE_FOLLOW_RE}`, "i"))
      };
    });

  const targetNpcs = allNamedNpcs
    .filter((n) => n.id && n.name && n.name.length >= 5 && !GENERIC_ARCHETYPE_NAMES.has(normalizeTextKey(n.name)))
    .map((n) => ({
      systemSlug: n.systemSlug,
      name: n.name,
      uuid: `Actor.${n.id}`,
      regex: new RegExp(`\\b${escapeRegex(n.name.replace(/"[^"]+"/g, "").trim())}\\b`, "i")
    }))
    .filter((n) => n.regex.source.length >= 8);

  const seenCandidates = new Set();
  for (const src of sysJournalSources) {
    if (!isGmGuideJournalName(src.journalName)) continue;
    const plain = stripNonLinkableHtml(src.content);
    if (!plain) continue;
    const ownerPrefix = src.systemSlug ? `${src.systemSlug}` : null;

    for (const tgt of targetSystems) {
      if (ownerPrefix && ownerPrefix === tgt.slug) continue;
      if (src.journalName.toLowerCase().startsWith(tgt.name.toLowerCase())) continue;
      if (src.content.includes(tgt.uuid)) continue;
      if (tgt.regexes.some((rx) => rx.test(plain))) {
        const key = `${src.journalName}|${src.pageName}|${tgt.uuid}`;
        if (!seenCandidates.has(key) && seenCandidates.size < MAX_MENTION_CANDIDATES) {
          seenCandidates.add(key);
          missingCrossLinks.push({
            kind: "candidate-crosslink",
            journalId: src.journalId ?? null,
            fromJournal: src.journalName,
            pageName: src.pageName,
            targetName: tgt.name,
            suggestedUuid: tgt.uuid
          });
        }
      }
    }

    for (const npc of targetNpcs) {
      if (ownerPrefix && ownerPrefix === npc.systemSlug) continue;
      if (src.content.includes(npc.uuid)) continue;
      if (npc.regex.test(plain)) {
        const key = `${src.journalName}|${src.pageName}|${npc.uuid}`;
        if (!seenCandidates.has(key) && seenCandidates.size < MAX_MENTION_CANDIDATES) {
          seenCandidates.add(key);
          missingCrossLinks.push({
            kind: "candidate-crosslink",
            journalId: src.journalId ?? null,
            fromJournal: src.journalName,
            pageName: src.pageName,
            targetName: npc.name,
            suggestedUuid: npc.uuid
          });
        }
      }
    }
  }

  // 5. Player-facing spoiler leaks
  const spoilerLeaks = [];
  const hiddenTerms = [];
  for (const st of stars.filter((s) => s.hidden)) {
    for (const alias of extractStarDisplayAliases(st)) {
      hiddenTerms.push({ term: alias, kind: "hidden-star", regex: new RegExp(`\\b${escapeRegex(alias)}\\b`, "i") });
    }
  }
  const gmTokenChecks = GM_SPOILER_TOKENS.map((tok) => ({
    term: tok,
    kind: "gm-marker",
    regex: new RegExp(escapeRegex(tok), "i")
  }));
  const allSpoilerChecks = [...hiddenTerms, ...gmTokenChecks];

  const playerSources = [];
  if (live) {
    for (const [jid, jDoc] of liveJournalsById.entries()) {
      if (jDoc.ownership && typeof jDoc.ownership.default === "number" && jDoc.ownership.default === 0) {
        continue;
      }
      if (jid === sector.foundry?.handoutJournalId || isPlayerFacingJournalName(jDoc.name)) {
        for (const p of jDoc.pages ?? []) {
          if (p.type === "image") continue;
          playerSources.push({ journalName: jDoc.name, pageName: p.name ?? "", content: p.content ?? "" });
        }
      }
    }
  } else {
    if (sectorSpec) {
      for (const j of sectorSpec.journals ?? []) {
        if (j.gmOnly === true) continue;
        if (j.role === "handout" || isPlayerFacingJournalName(j.name)) {
          for (const p of j.pages ?? []) {
            if (p.type === "image") continue;
            playerSources.push({ journalName: j.name, pageName: p.name ?? "", content: p.content ?? "" });
          }
        }
      }
    }
    for (const rec of systemRecords) {
      for (const j of rec.spec?.journals ?? []) {
        if (j.gmOnly === true) continue;
        if (j.role === "handout" || isPlayerFacingJournalName(j.name)) {
          for (const p of j.pages ?? []) {
            if (p.type === "image") continue;
            playerSources.push({ journalName: j.name, pageName: p.name ?? "", content: p.content ?? "" });
          }
        }
      }
    }
  }

  for (const ps of playerSources) {
    const plain = stripHtml(ps.content);
    for (const chk of allSpoilerChecks) {
      if (chk.regex.test(plain)) {
        spoilerLeaks.push({
          journalName: ps.journalName,
          pageName: ps.pageName,
          term: chk.term,
          kind: chk.kind
        });
      }
    }
  }

  // 6. Graph & verse-atlas sync checks
  const graphSyncIssues = [];
  const notesDir = path.join(repoRoot, "campaign-notes");
  const queryGraphScript = resolveQueryScript("query-graph.mjs", repoRoot);
  const querySectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
  const graphValidation =
    queryGraphScript && fs.existsSync(path.join(notesDir, "campaign-graph.json"))
      ? runValidateCli(queryGraphScript, ["--repo-root", repoRoot, "validate"])
      : null;
  const sectorValidation = querySectorScript
    ? runValidateCli(querySectorScript, ["--repo-root", repoRoot, "validate", sectorSlug])
    : null;
  if (graphValidation && !graphValidation.ok) {
    graphSyncIssues.push({ kind: "graph-validate-fail", message: graphValidation.output });
  }
  if (sectorValidation && !sectorValidation.ok) {
    graphSyncIssues.push({ kind: "sector-validate-fail", message: sectorValidation.output });
  }

  if (campaignGraph) {
    const graphNodes = campaignGraph.nodes ?? [];
    for (const rec of systemRecords) {
      if (!rec.matchedStar) continue;
      const gNode = findGraphNodeForStar(graphNodes, rec.matchedStar, rec);
      if (!gNode) {
        graphSyncIssues.push({
          kind: "graph-missing-star-node",
          starId: rec.matchedStar.id,
          systemSlug: rec.slug,
          message: `Built system "${rec.systemName}" (star "${rec.matchedStar.id}") has no node in campaign-graph.json.`
        });
      } else {
        if (/^(planned|unbuilt|stub|draft)$/i.test(String(gNode.status ?? ""))) {
          graphSyncIssues.push({
            kind: "graph-stale-status",
            nodeId: gNode.id,
            status: gNode.status,
            message: `Graph node "${gNode.id}" still has status "${gNode.status}" despite system "${rec.slug}" being built.`
          });
        }
        const expectedUuid = rec.primaryScene?.id ? `Scene.${rec.primaryScene.id}` : null;
        if (expectedUuid && gNode.foundryUuid && gNode.foundryUuid !== expectedUuid) {
          graphSyncIssues.push({
            kind: "graph-uuid-mismatch",
            nodeId: gNode.id,
            expected: expectedUuid,
            actual: gNode.foundryUuid,
            message: `Graph node "${gNode.id}" has foundryUuid "${gNode.foundryUuid}", expected "${expectedUuid}".`
          });
        } else if (expectedUuid && !gNode.foundryUuid) {
          graphSyncIssues.push({
            kind: "graph-missing-uuid",
            nodeId: gNode.id,
            expected: expectedUuid,
            message: `Graph node "${gNode.id}" is missing foundryUuid "${expectedUuid}".`
          });
        }
      }
    }
  }

  if (verseAtlas) {
    const atlasEntry = verseAtlas.sectors?.[sector.sectorCode];
    if (!atlasEntry) {
      graphSyncIssues.push({
        kind: "verse-atlas-missing-sector",
        message: `Sector "${sector.sectorCode}" is missing from verse-atlas.json.`
      });
    } else if (sector.foundry?.sceneId && atlasEntry.foundrySceneId !== sector.foundry.sceneId) {
      graphSyncIssues.push({
        kind: "verse-atlas-scene-mismatch",
        expected: sector.foundry.sceneId,
        actual: atlasEntry.foundrySceneId ?? null,
        message: `verse-atlas.json foundrySceneId "${atlasEntry.foundrySceneId ?? "null"}" differs from sector.json "${sector.foundry.sceneId}".`
      });
    }
  }

  // 7. Live Foundry Checks
  const brokenUuids = [];
  const brokenRegions = [];
  const traversalIssues = [];
  const hygieneIssues = [];

  if (live) {
    const regionIdsByScene = new Map();
    for (const [sid, regs] of live.regionsByScene.entries()) {
      regionIdsByScene.set(sid, new Set(regs.map((r) => r.id).filter(Boolean)));
    }

    // 7a. Broken @UUIDs & duplicate journal pages in sector journals
    for (const [jid, jDoc] of liveJournalsById.entries()) {
      const pageCounts = new Map();
      for (const p of jDoc.pages ?? []) {
        const pName = String(p?.name ?? "").trim();
        if (pName) {
          const key = pName.toLowerCase();
          const prev = pageCounts.get(key);
          if (prev) prev.count++;
          else pageCounts.set(key, { pageName: pName, count: 1 });
        }
        const content = typeof p?.content === "string" ? p.content : "";
        if (!content.includes("@UUID[")) continue;
        UUID_LINK_RE.lastIndex = 0;
        let m;
        while ((m = UUID_LINK_RE.exec(content)) !== null) {
          const uuid = m[1].trim();
          const wm = WORLD_UUID_RE.exec(uuid);
          if (wm) {
            const [, docType, docId] = wm;
            if (!idSets[docType]?.has(docId)) {
              brokenUuids.push({
                journalId: jid,
                journalName: jDoc.name,
                pageName: p.name ?? "",
                uuid,
                reason: `missing live ${docType}`
              });
            }
            continue;
          }
          const cm = COMP_UUID_RE.exec(uuid);
          if (cm && compIndex.exists) {
            const packId = cm[1];
            if (compIndex.indexedPacks.has(packId) && !compIndex.byUuid.has(uuid)) {
              brokenUuids.push({
                journalId: jid,
                journalName: jDoc.name,
                pageName: p.name ?? "",
                uuid,
                reason: `missing in cached pack ${packId}`
              });
            }
          }
        }
      }
      for (const info of pageCounts.values()) {
        if (info.count > 1) {
          hygieneIssues.push({
            kind: "duplicate-journal-page",
            journalId: jid,
            message: `Journal "${jDoc.name}" has duplicate page "${info.pageName}" (${info.count}x).`
          });
        }
      }
    }

    // 7b. Broken Region destinations
    const regionTargetsFromScene = new Map();
    const recordTarget = (fromId, toId) => {
      if (!fromId || !toId) return;
      if (!regionTargetsFromScene.has(fromId)) regionTargetsFromScene.set(fromId, new Set());
      regionTargetsFromScene.get(fromId).add(toId);
    };

    const sceneIdByNameLower = new Map();
    for (const sc of live.scenes) {
      if (sc?.name && sc?.id) {
        sceneIdByNameLower.set(String(sc.name).trim().toLowerCase(), sc.id);
      }
    }
    const SMART_TRANSIT_NAME_RE = /^(?:ship-to-ship|ship-to-crew|crew-to-ship|standard)\s*:\s*(.+)$/i;

    for (const { sceneId, sceneName, region } of live.allSectorRegions) {
      const regionName = region?.name ?? region?.id ?? "Unnamed Region";
      const transit = region?.transit;
      let hasTransitTarget = false;
      if (transit?.toSceneId) {
        hasTransitTarget = true;
        recordTarget(sceneId, transit.toSceneId);
        if (!idSets.Scene.has(transit.toSceneId)) {
          brokenRegions.push({ sceneId, sceneName, regionId: region.id, regionName, target: `Scene.${transit.toSceneId}`, reason: "missing transit target Scene" });
        } else if (transit.toRegionId && regionIdsByScene.has(transit.toSceneId) && !regionIdsByScene.get(transit.toSceneId).has(transit.toRegionId)) {
          brokenRegions.push({ sceneId, sceneName, regionId: region.id, regionName, target: `Scene.${transit.toSceneId}.Region.${transit.toRegionId}`, reason: "missing transit target Region" });
        }
      }

      for (const b of region?.behaviors ?? []) {
        if (!hasTransitTarget && b?.type === "executeScript" && typeof b?.name === "string") {
          const sm = SMART_TRANSIT_NAME_RE.exec(b.name.trim());
          if (sm) {
            const targetSceneId = sceneIdByNameLower.get(sm[1].trim().toLowerCase());
            if (targetSceneId) {
              recordTarget(sceneId, targetSceneId);
            }
          }
          continue;
        }
        if (b?.type !== "teleportToken") continue;
        const sys = b.system ?? {};
        const dests = Array.isArray(sys.destinations) ? sys.destinations : (sys.destination ? [sys.destination] : []);
        for (const dest of dests) {
          if (typeof dest !== "string") continue;
          const sm = SCENE_REGION_UUID_RE.exec(dest.trim());
          if (sm) {
            const [, targetSceneId, targetRegionId] = sm;
            recordTarget(sceneId, targetSceneId);
            if (!idSets.Scene.has(targetSceneId)) {
              brokenRegions.push({ sceneId, sceneName, regionId: region.id, regionName, target: dest, reason: "missing teleport target Scene" });
            } else if (regionIdsByScene.has(targetSceneId) && !regionIdsByScene.get(targetSceneId).has(targetRegionId)) {
              brokenRegions.push({ sceneId, sceneName, regionId: region.id, regionName, target: dest, reason: "missing teleport target Region" });
            }
            continue;
          }
          const lm = LOCAL_REGION_UUID_RE.exec(dest.trim());
          if (lm) {
            const [, targetRegionId] = lm;
            if (regionIdsByScene.has(sceneId) && !regionIdsByScene.get(sceneId).has(targetRegionId)) {
              brokenRegions.push({ sceneId, sceneName, regionId: region.id, regionName, target: dest, reason: "missing local teleport target Region" });
            }
          }
        }
      }
    }

    // 7c. Sector <-> System, Maw Portal, and Border Gate checks
    const chartSceneId = sector.foundry?.sceneId ?? null;
    if (chartSceneId && !idSets.Scene.has(chartSceneId)) {
      traversalIssues.push({
        kind: "missing-sector-chart-scene",
        message: `sector.json foundry.sceneId "${chartSceneId}" not found in live Foundry scenes.`
      });
    } else if (chartSceneId) {
      const outboundFromChart = regionTargetsFromScene.get(chartSceneId) ?? new Set();
      for (const rec of systemRecords) {
        const sysSceneId = rec.primaryScene?.id;
        if (!sysSceneId) continue;
        if (!outboundFromChart.has(sysSceneId)) {
          traversalIssues.push({
            kind: "missing-chart-to-system-link",
            systemSlug: rec.slug,
            targetSceneId: sysSceneId,
            message: `Sector Star Chart has no Region linking to "${rec.systemName}" (Scene.${sysSceneId}).`
          });
        }
        const outboundFromSys = regionTargetsFromScene.get(sysSceneId) ?? new Set();
        if (!outboundFromSys.has(chartSceneId)) {
          traversalIssues.push({
            kind: "missing-system-to-chart-link",
            systemSlug: rec.slug,
            fromSceneId: sysSceneId,
            message: `System "${rec.systemName}" (Scene.${sysSceneId}) has no return Region linking to Sector Star Chart (Scene.${chartSceneId}).`
          });
        }
        if (rec.matchedStar && (rec.matchedStar.maw || rec.matchedStar.tier === "maw")) {
          const childSceneIds = (rec.manifest.scenes ?? []).map((sc) => sc.id).filter((id) => id && id !== sysSceneId);
          const hasMawPortalBack = childSceneIds.some((cid) => (regionTargetsFromScene.get(cid) ?? new Set()).has(chartSceneId));
          if (!hasMawPortalBack) {
            traversalIssues.push({
              kind: "missing-maw-portal-link",
              systemSlug: rec.slug,
              message: `Maw Station system "${rec.systemName}" has no orbital/child scene Region linking back to Sector Star Chart (Scene.${chartSceneId}).`
            });
          }
        }
      }

      // Border Gates against built neighbor sectors in verse-atlas.json
      for (const gate of sector.borderGates ?? []) {
        const neighborEntry = verseAtlas?.sectors?.[gate.targetSectorCode];
        const neighborSceneId = neighborEntry?.foundrySceneId ?? null;
        if (!neighborSceneId) continue;
        if (gate.targetSceneId !== neighborSceneId) {
          traversalIssues.push({
            kind: "border-gate-target-mismatch",
            gateId: gate.id,
            expected: neighborSceneId,
            actual: gate.targetSceneId ?? null,
            message: `Border gate "${gate.id}" targetSceneId is "${gate.targetSceneId ?? "null"}", but verse-atlas.json has built neighbor ${gate.targetSectorCode} at Scene.${neighborSceneId}.`
          });
        }
        if (!outboundFromChart.has(neighborSceneId)) {
          traversalIssues.push({
            kind: "missing-border-gate-region",
            gateId: gate.id,
            targetSceneId: neighborSceneId,
            message: `Sector Star Chart has no Border Gate Region to built neighbor ${gate.targetSectorCode} (Scene.${neighborSceneId}).`
          });
        }
      }
    }

    // 7d. Sector-scoped hygiene checks
    for (const sc of live.sectorScenes) {
      if (sc.navigation === true) {
        hygieneIssues.push({
          kind: "pinned-navigation",
          sceneId: sc.id,
          message: `Scene "${sc.name}" (Scene.${sc.id}) has navigation: true.`
        });
      }
    }

    // Check tactical/orbital scenes with SAVE notes or missing Scene Brief (SAVE)
    for (const rec of systemRecords) {
      for (const sc of rec.manifest.scenes ?? []) {
        const specScene = (rec.spec?.scenes ?? []).find((ss) => ss.key === sc.key || ss.name === sc.name);
        if (!specScene || specScene.role === "system") continue;
        if (specScene.save) {
          const notesJ = (rec.manifest.journals ?? []).find((j) =>
            j.name && sc.name && j.name.toLowerCase().includes(sc.name.toLowerCase()) && /map notes/i.test(j.name)
          );
          const liveNotesJ = notesJ?.id ? liveJournalsById.get(notesJ.id) : null;
          const hasSavePage = (liveNotesJ?.pages ?? []).some((p) => /scene brief \(save\)/i.test(p.name ?? ""));
          if (!hasSavePage) {
            hygieneIssues.push({
              kind: "missing-save-brief-page",
              sceneId: sc.id,
              message: `Scene "${sc.name}" defines SAVE data in spec but live Map Notes journal lacks "Scene Brief (SAVE)" page.`
            });
          }
        }
      }
    }

    // Empty folders inside sector hierarchy
    const usedFolderIds = new Set();
    const usedFolderPathsByType = new Map();
    const mark = (type, doc) => {
      if (doc?.folderId) usedFolderIds.add(doc.folderId);
      if (doc?.folder) {
        if (!usedFolderPathsByType.has(type)) usedFolderPathsByType.set(type, new Set());
        usedFolderPathsByType.get(type).add(doc.folder);
      }
    };
    for (const s of live.scenes) mark("Scene", s);
    for (const a of live.actors) mark("Actor", a);
    for (const j of live.journals) mark("JournalEntry", j);
    for (const t of live.tables) mark("RollTable", t);
    for (const p of live.playlists) mark("Playlist", p);

    const parentFolderIds = new Set(live.folders.map((f) => f.parentId).filter(Boolean));
    for (const f of live.folders) {
      if (!live.inSectorFolder(f.path)) continue;
      if (parentFolderIds.has(f.id) || usedFolderIds.has(f.id)) continue;
      if (usedFolderPathsByType.get(f.type)?.has(f.path)) continue;
      hygieneIssues.push({
        kind: "empty-folder",
        folderId: f.id,
        message: `Empty [${f.type}] folder: "${f.path}" (${f.id}).`
      });
    }

    // Stale manifest IDs in sector systems
    for (const rec of systemRecords) {
      for (const s of rec.manifest.scenes ?? []) {
        if (s?.id && !idSets.Scene.has(s.id)) {
          hygieneIssues.push({ kind: "stale-manifest-id", message: `${rec.manifestPath}: Scene "${s.name}" (${s.id}) missing in Foundry.` });
        }
      }
      for (const j of rec.manifest.journals ?? []) {
        if (j?.id && !idSets.JournalEntry.has(j.id)) {
          hygieneIssues.push({ kind: "stale-manifest-id", message: `${rec.manifestPath}: JournalEntry "${j.name}" (${j.id}) missing in Foundry.` });
        }
      }
      for (const a of rec.manifest.actors ?? []) {
        if (a?.id && !idSets.Actor.has(a.id)) {
          hygieneIssues.push({ kind: "stale-manifest-id", message: `${rec.manifestPath}: Actor "${a.name}" (${a.id}) missing in Foundry.` });
        }
      }
    }
  }

  // 8. Build compact Sector Corpus for semantic review & Quest Compendium drafting
  const uuidScenes = [];
  if (sector.foundry?.sceneId) {
    uuidScenes.push({ id: sector.foundry.sceneId, name: `${sector.sectorCode} — ${sector.sectorName} — Star Chart`, systemSlug: null });
  }
  const uuidJournals = [];
  for (const [label, jid] of [
    [`${sector.sectorName} — GM Sector Atlas`, sector.foundry?.atlasJournalId],
    [`${sector.sectorName} — Astrogation Chart (Player Handout)`, sector.foundry?.handoutJournalId],
    [`${sector.sectorName} — GM Quest & Arc Compendium`, sector.foundry?.questJournalId]
  ]) {
    if (jid) uuidJournals.push({ id: jid, name: label, systemSlug: null });
  }
  const uuidRollTables = [];
  if (live) {
    for (const rt of live.sectorTables) uuidRollTables.push({ id: rt.id, name: rt.name });
  } else if (sectorSpec) {
    for (const tid of sector.foundry?.rollTableIds ?? []) {
      uuidRollTables.push({ id: tid, name: `Sector RollTable (${tid})` });
    }
  }
  const uuidLoot = [];
  const seenLoot = new Set();

  const corpusSystems = systemRecords.map((rec) => {
    const scenesSummary = (rec.manifest.scenes ?? []).map((sc) => {
      const specScene = (rec.spec?.scenes ?? []).find((ss) => ss.key === sc.key || ss.name === sc.name);
      uuidScenes.push({ id: sc.id, name: sc.name, systemSlug: rec.slug });
      return {
        id: sc.id,
        key: sc.key ?? null,
        name: sc.name,
        role: sc.role ?? specScene?.role ?? null,
        save: specScene?.save ?? null
      };
    });

    const npcs = allNamedNpcs
      .filter((n) => n.systemSlug === rec.slug)
      .map((n) => ({
        id: n.id,
        name: n.name,
        species: n.species,
        cr: n.cr,
        biographySummary: n.biographySummary
      }));

    const lootItems = (rec.manifest.loot ?? []).map((lt) => {
      const item = { name: lt.name, uuid: lt.uuid ?? null, systemSlug: rec.slug };
      if (lt.uuid && !seenLoot.has(lt.uuid)) {
        seenLoot.add(lt.uuid);
        uuidLoot.push(item);
      }
      return { name: lt.name, uuid: lt.uuid ?? null };
    });

    const journalsSummary = (rec.manifest.journals ?? [])
      .filter((j) => !/map notes$/i.test(j.name ?? ""))
      .map((j) => {
        uuidJournals.push({ id: j.id, name: j.name, systemSlug: rec.slug });
        const liveJ = liveJournalsById.get(j.id);
        const specJ = (rec.spec?.journals ?? []).find((sj) => sj.key === j.key || sj.name === j.name);
        const pagesSrc = liveJ?.pages ?? specJ?.pages ?? [];
        return {
          id: j.id,
          name: j.name,
          role: j.role ?? specJ?.role ?? null,
          pages: pagesSrc
            .filter((p) => p.type !== "image")
            .map((p) => ({
              name: p.name,
              summary: truncateText(p.content ?? "", MAX_PAGE_SUMMARY_CHARS)
            }))
        };
      });

    for (const rt of rec.manifest.rollTables ?? []) {
      if (rt?.id && !uuidRollTables.some((x) => x.id === rt.id)) {
        uuidRollTables.push({ id: rt.id, name: rt.name ?? rt.key ?? rt.id });
      }
    }

    return {
      slug: rec.slug,
      systemName: rec.systemName,
      starId: rec.matchedStar?.id ?? null,
      starName: rec.matchedStar ? cleanName(rec.matchedStar.name) : null,
      matchMethod: rec.matchMethod,
      partyLevel: rec.manifest.partyLevel ?? rec.spec?.partyLevel ?? null,
      primarySceneId: rec.primaryScene?.id ?? null,
      gmDossierId: rec.gmDossier?.id ?? null,
      plotSpine: rec.spec?.plotSpine ?? null,
      scenes: scenesSummary,
      namedNpcs: npcs,
      loot: lootItems,
      journals: journalsSummary,
      rollTables: (rec.manifest.rollTables ?? []).map((rt) => ({ id: rt.id, name: rt.name ?? rt.key }))
    };
  });

  const uuidActors = allNamedNpcs
    .filter((n) => n.id)
    .map((n) => ({ id: n.id, name: n.name, systemSlug: n.systemSlug }));

  const hasCriticalIssues =
    starSyncIssues.length > 0 ||
    spoilerLeaks.length > 0 ||
    brokenUuids.length > 0 ||
    brokenRegions.length > 0 ||
    traversalIssues.length > 0 ||
    duplicateActors.length > 0 ||
    graphSyncIssues.some((g) => g.kind === "graph-validate-fail" || g.kind === "sector-validate-fail" || g.kind === "verse-atlas-scene-mismatch");

  const liveIdLeakIssues = idLeakIssues.filter((l) => l.scope !== "historical").length;
  const historicalIdLeakIssues = idLeakIssues.length - liveIdLeakIssues;

  const report = {
    ok: !hasCriticalIssues && (live ? liveIdLeakIssues === 0 : idLeakIssues.length === 0),
    mode: live ? "live" : "offline",
    checkedAt: new Date().toISOString(),
    sectorSlug,
    sectorCode: sector.sectorCode,
    sectorName: sector.sectorName,
    questJournalId: sector.foundry?.questJournalId ?? null,
    summary: {
      builtSystems: systemRecords.length,
      unbuiltStars: unbuiltStars.length,
      starSyncIssues: starSyncIssues.length,
      idLeakIssues: idLeakIssues.length,
      liveIdLeakIssues,
      historicalIdLeakIssues,
      duplicateActors: duplicateActors.length,
      missingCrossLinks: missingCrossLinks.length,
      spoilerLeaks: spoilerLeaks.length,
      graphSyncIssues: graphSyncIssues.length,
      brokenUuids: brokenUuids.length,
      brokenRegions: brokenRegions.length,
      traversalIssues: traversalIssues.length,
      hygieneIssues: hygieneIssues.length
    },
    systems: corpusSystems.map((s) => ({
      slug: s.slug,
      systemName: s.systemName,
      starId: s.starId,
      starName: s.starName,
      matchMethod: s.matchMethod,
      primarySceneId: s.primarySceneId,
      gmDossierId: s.gmDossierId
    })),
    unbuiltStars,
    starSyncIssues,
    idLeakIssues,
    duplicateActors,
    missingCrossLinks,
    spoilerLeaks,
    graphSyncIssues,
    brokenUuids,
    brokenRegions,
    traversalIssues,
    hygieneIssues,
    corpus: {
      sector: {
        sectorCode: sector.sectorCode,
        sectorName: sector.sectorName,
        slug: sector.slug ?? sectorSlug,
        theme: sector.theme ?? null,
        foundry: sector.foundry ?? {},
        stars,
        borderGates: sector.borderGates ?? [],
        lanes: sector.lanes ?? [],
        factions: sector.factions ?? []
      },
      hasHandoffBrief,
      handoffBriefPath: hasHandoffBrief ? toPosixPath(path.relative(repoRoot, handoffBriefPath)) : null,
      handoffBriefPreview,
      graphSubgraph: buildGraphSubgraph(campaignGraph, sector, systemRecords),
      uuidIndex: {
        scenes: uuidScenes,
        actors: uuidActors,
        journals: uuidJournals,
        rollTables: uuidRollTables,
        loot: uuidLoot
      },
      systems: corpusSystems
    }
  };

  if (opts.writeFiles !== false) {
    const outDir = opts.outDir ? path.resolve(opts.outDir) : sectorDir;
    fs.mkdirSync(outDir, { recursive: true });
    writeJsonAtomic(path.join(outDir, "post-process-audit.json"), report, { compact: true });
    fs.writeFileSync(
      path.join(outDir, "post-process-report.md"),
      formatSectorAuditMarkdown(report, { includeHistorical: Boolean(opts.includeHistorical) }),
      "utf8"
    );
    report.outputFiles = {
      auditJson: toPosixPath(path.join(outDir, "post-process-audit.json")),
      reportMd: toPosixPath(path.join(outDir, "post-process-report.md"))
    };
    if (live) {
      const liveJournalsCache = {
        generatedAt: report.checkedAt,
        sectorSlug,
        journals: Object.fromEntries(
          [...liveJournalsById.entries()].map(([jid, jDoc]) => [
            jid,
            {
              id: jDoc.id ?? jid,
              name: jDoc.name ?? "",
              folder: jDoc.folder ?? null,
              ownership: jDoc.ownership ?? null,
              pages: (jDoc.pages ?? []).map((p) => ({
                id: p.id,
                name: p.name ?? "",
                type: p.type ?? "text",
                sort: p.sort ?? 0,
                content: p.content ?? null,
                src: p.src ?? null
              }))
            }
          ])
        )
      };
      const cachePath = path.join(outDir, "post-process-live-journals.json");
      writeJsonAtomic(cachePath, liveJournalsCache, { compact: true });
      report.outputFiles.liveJournalsJson = toPosixPath(cachePath);
    }
  }

  return report;
}

export function formatSectorAuditSummary(report) {
  const c = report.summary ?? {};
  const nonZero = [];
  const push = (label, n) => { if (Number(n) > 0) nonZero.push(`${label}=${n}`); };
  push("starSync", report.starSyncIssues?.length);
  push("liveIdLeaks", c.liveIdLeakIssues ?? report.idLeakIssues?.filter((l) => l.scope !== "historical").length);
  push("historicalIdLeaks", c.historicalIdLeakIssues ?? report.idLeakIssues?.filter((l) => l.scope === "historical").length);
  push("duplicateActors", report.duplicateActors?.length);
  push("requiredCrossLinks", report.missingCrossLinks?.filter((x) => x.kind !== "candidate-crosslink").length);
  push("candidateCrossLinks", report.missingCrossLinks?.filter((x) => x.kind === "candidate-crosslink").length);
  push("spoilerLeaks", report.spoilerLeaks?.length);
  push("graphSync", report.graphSyncIssues?.length);
  push("brokenUuids", report.brokenUuids?.length);
  push("brokenRegions", report.brokenRegions?.length);
  push("traversal", report.traversalIssues?.length);
  push("hygiene", report.hygieneIssues?.length);

  return {
    ok: Boolean(report.ok),
    sectorSlug: report.sectorSlug,
    sectorCode: report.sectorCode,
    sectorName: report.sectorName,
    mode: report.mode,
    systemsBuilt: report.systems?.length ?? 0,
    unbuiltStars: report.unbuiltStars?.length ?? 0,
    questJournalId: report.questJournalId ?? null,
    issues: nonZero,
    outputFiles: report.outputFiles ?? null
  };
}

/**
 * Slices cached post-process-audit.json / post-process-live-journals.json without reading full 300KB+ blobs.
 */
export function querySectorAudit(sectorDir, querySpec) {
  const auditPath = path.join(sectorDir, "post-process-audit.json");
  if (!fs.existsSync(auditPath)) {
    throw new Error(`Audit cache not found: ${auditPath}. Run audit-sector.mjs first.`);
  }
  const report = readJsonFile(auditPath);
  const spec = String(querySpec ?? "summary").trim();
  const low = spec.toLowerCase();

  if (low === "summary") return formatSectorAuditSummary(report);
  if (low === "issues") {
    return {
      ok: report.ok,
      starSyncIssues: report.starSyncIssues,
      liveIdLeaks: (report.idLeakIssues ?? []).filter((l) => l.scope !== "historical"),
      duplicateActors: report.duplicateActors,
      requiredCrossLinks: (report.missingCrossLinks ?? []).filter((c) => c.kind !== "candidate-crosslink"),
      spoilerLeaks: report.spoilerLeaks,
      graphSyncIssues: report.graphSyncIssues,
      brokenUuids: report.brokenUuids,
      brokenRegions: report.brokenRegions,
      traversalIssues: report.traversalIssues,
      hygieneIssues: report.hygieneIssues
    };
  }
  if (low === "leaks") {
    return (report.idLeakIssues ?? []).filter((l) => l.scope !== "historical");
  }
  if (low === "candidates" || low.startsWith("candidates:")) {
    const filter = spec.includes(":") ? spec.slice(spec.indexOf(":") + 1).trim().toLowerCase() : "";
    const all = (report.missingCrossLinks ?? []).filter((c) => c.kind === "candidate-crosslink");
    return filter
      ? all.filter((c) => String(c.fromJournal ?? "").toLowerCase().includes(filter) || String(c.journalId ?? "").toLowerCase() === filter)
      : all;
  }
  if (low === "systems") {
    return (report.corpus?.systems ?? []).map((s) => ({
      slug: s.slug,
      systemName: s.systemName,
      starId: s.starId,
      primarySceneId: s.primarySceneId,
      gmDossierId: s.gmDossierId,
      sceneCount: s.scenes?.length ?? 0,
      actorCount: s.actors?.length ?? 0,
      lootCount: s.loot?.length ?? 0
    }));
  }
  if (low.startsWith("system:")) {
    const target = spec.slice("system:".length).trim().toLowerCase();
    const hit = (report.corpus?.systems ?? []).find(
      (s) => String(s.slug ?? "").toLowerCase() === target || String(s.starId ?? "").toLowerCase() === target
    );
    if (!hit) throw new Error(`System "${target}" not found in audit corpus.`);
    return hit;
  }
  if (low.startsWith("journal:")) {
    const cachePath = path.join(sectorDir, "post-process-live-journals.json");
    if (!fs.existsSync(cachePath)) {
      throw new Error(`Live journals cache not found: ${cachePath}. Run live audit-sector.mjs first.`);
    }
    const cache = readJsonFile(cachePath)?.journals ?? {};
    const rest = spec.slice("journal:".length);
    const sepIdx = rest.indexOf(":");
    const jRef = (sepIdx >= 0 ? rest.slice(0, sepIdx) : rest).trim();
    const pageFilter = sepIdx >= 0 ? rest.slice(sepIdx + 1).trim() : "";
    const jDoc =
      cache[jRef] ??
      Object.values(cache).find((j) => String(j.name ?? "").toLowerCase() === jRef.toLowerCase()) ??
      Object.values(cache).find((j) => String(j.name ?? "").toLowerCase().includes(jRef.toLowerCase()));
    if (!jDoc) throw new Error(`Journal "${jRef}" not found in live journals cache.`);
    if (!pageFilter) {
      return {
        id: jDoc.id,
        name: jDoc.name,
        folder: jDoc.folder,
        ownership: jDoc.ownership,
        pages: (jDoc.pages ?? []).map((p) => ({
          id: p.id,
          name: p.name,
          type: p.type,
          chars: String(p.content ?? "").length
        }))
      };
    }
    const pLow = pageFilter.toLowerCase();
    const matched = (jDoc.pages ?? []).filter(
      (p) => String(p.id ?? "").toLowerCase() === pLow || String(p.name ?? "").toLowerCase().includes(pLow)
    );
    return { id: jDoc.id, name: jDoc.name, pages: matched };
  }
  if (low === "graph") {
    return report.corpus?.graphSubgraph ?? { nodes: [], edges: [] };
  }
  throw new Error(
    `Unknown --query "${spec}". Supported: summary, issues, leaks, candidates[:journal], systems, system:<slug>, journal:<idOrName>[:page], graph.`
  );
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    sectorSlug: null,
    offline: false,
    outDir: null,
    writeFiles: true,
    json: false,
    stdout: false,
    pretty: false,
    includeHistorical: false,
    query: null
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--sector") opts.sectorSlug = args[++i];
    else if (a === "--offline") opts.offline = true;
    else if (a === "--out-dir") opts.outDir = args[++i];
    else if (a === "--no-write") opts.writeFiles = false;
    else if (a === "--json") opts.json = true;
    else if (a === "--stdout") opts.stdout = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (a === "--include-historical") opts.includeHistorical = true;
    else if (a === "--query") opts.query = args[++i];
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.sectorSlug) {
    console.error(
      "Usage: node mcp-server/scripts/factory/audit-sector.mjs --sector <slug> [--offline] [--out-dir <dir>] [--no-write] [--stdout] [--json] [--pretty] [--include-historical] [--query <slice>]"
    );
    process.exit(1);
  }
  try {
    const repoRoot = findRepoRoot();
    if (opts.query) {
      const sectorDir = opts.outDir
        ? path.resolve(opts.outDir)
        : path.join(repoRoot, "campaign-notes", "sectors", opts.sectorSlug);
      const sliced = querySectorAudit(sectorDir, opts.query);
      console.log(JSON.stringify(sliced, null, opts.pretty ? 2 : 0));
      process.exit(0);
    }
    const report = opts.offline
      ? await auditSector(null, { repoRoot, ...opts })
      : await withFoundryClient((client) => auditSector(client, { repoRoot, ...opts }));
    if (opts.json) {
      console.log(JSON.stringify(report, null, opts.pretty ? 2 : 0));
    } else if (opts.stdout || opts.writeFiles === false) {
      console.log(formatSectorAuditMarkdown(report, { includeHistorical: opts.includeHistorical }));
    } else {
      console.log(JSON.stringify(formatSectorAuditSummary(report)));
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  }
}
