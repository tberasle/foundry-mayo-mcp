#!/usr/bin/env node
/**
 * Automated Phase 5 Read-Only World Hygiene Sweep.
 *
 * Scans live Foundry VTT over the local WS proxy (zero mutations) for:
 *   - Broken @UUID[DocType.id] / @UUID[Compendium.<pack>.<type>.<id>] links in journals
 *   - Scenes pinned with navigation: true
 *   - Empty sidebar folders (no documents, no child folders)
 *   - Stale verse-atlas.json foundrySceneId references
 *   - Local query-graph.mjs validate & query-sector.mjs validate results
 *
 * Usage:
 *   node mcp-server/scripts/factory/audit-world.mjs [--json]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withFoundryClient } from "../foundry-client.mjs";
import { findRepoRoot, loadCompendiumIndex } from "./lib/catalogs.mjs";
import { readJsonFile, resolveQueryScript, toPosixPath } from "./lib/manifest.mjs";

const UUID_LINK_RE = /@UUID\[([^\]]+)\]/g;
const COMP_UUID_RE = /^Compendium\.([^.]+\.[^.]+)\.([^.]+)\.([^.]+)$/;
const WORLD_UUID_RE = /^(Scene|Actor|JournalEntry|RollTable|Playlist)\.([^.]+)$/;
const SCENE_REGION_UUID_RE = /^Scene\.([^.]+)\.Region\.([^.]+)$/;
const LOCAL_REGION_UUID_RE = /^Region\.([^.]+)$/;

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

function runValidateCli(scriptPath, args = ["validate"]) {
  if (!scriptPath || !fs.existsSync(scriptPath)) return null;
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

function findManifestFiles(repoRoot) {
  const files = [];
  const systemsDir = path.join(repoRoot, "campaign-notes", "systems");
  if (fs.existsSync(systemsDir)) {
    for (const ent of fs.readdirSync(systemsDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.toLowerCase().endsWith(".json")) {
        files.push(path.join(systemsDir, ent.name));
      }
    }
  }
  const shipsDir = path.join(repoRoot, "campaign-notes", "ship-interiors");
  if (fs.existsSync(shipsDir)) {
    for (const mfg of fs.readdirSync(shipsDir, { withFileTypes: true })) {
      if (!mfg.isDirectory()) continue;
      const mfgPath = path.join(shipsDir, mfg.name);
      for (const ship of fs.readdirSync(mfgPath, { withFileTypes: true })) {
        if (!ship.isDirectory()) continue;
        const manifestPath = path.join(mfgPath, ship.name, "manifest.json");
        if (fs.existsSync(manifestPath)) files.push(manifestPath);
      }
    }
  }
  return files.sort();
}

/**
 * Formats an audit report as concise Markdown for post-session debriefs.
 */
export function formatAuditMarkdown(report) {
  const lines = [
    `## World Hygiene Sweep (${report.ok ? "CLEAN" : "ISSUES FOUND"})`,
    `- Broken journal \`@UUID\` links: **${report.brokenUuids.length}**`,
    `- Broken RollTable results: **${report.brokenRollTableResults?.length ?? 0}**`,
    `- Broken Region teleport destinations: **${report.brokenRegions?.length ?? 0}**`,
    `- Scenes with \`navigation: true\`: **${report.pinnedNavScenes.length}**`,
    `- Empty sidebar folders: **${report.emptyFolders.length}**`,
    `- Duplicate journal page names: **${report.duplicateJournalPages?.length ?? 0}**`,
    `- Stale \`verse-atlas.json\` scene IDs: **${report.staleAtlasScenes.length}**`,
    `- Stale system/ship manifest IDs: **${report.staleManifests?.length ?? 0}**`
  ];

  if (report.brokenUuids.length > 0) {
    lines.push("", "### Broken `@UUID` Links");
    for (const b of report.brokenUuids.slice(0, 50)) {
      lines.push(`- **${b.journalName}** / *${b.pageName}*: \`${b.uuid}\` (${b.reason})`);
    }
    if (report.brokenUuids.length > 50) {
      lines.push(`- *...and ${report.brokenUuids.length - 50} more.*`);
    }
  }
  if ((report.brokenRollTableResults?.length ?? 0) > 0) {
    lines.push("", "### Broken RollTable Results");
    for (const bt of report.brokenRollTableResults.slice(0, 50)) {
      lines.push(`- **${bt.tableName}** / *${bt.resultName || "(unnamed)"}*: \`${bt.uuid}\` (${bt.reason})`);
    }
    if (report.brokenRollTableResults.length > 50) {
      lines.push(`- *...and ${report.brokenRollTableResults.length - 50} more.*`);
    }
  }
  if ((report.brokenRegions?.length ?? 0) > 0) {
    lines.push("", "### Broken Region Teleport Destinations");
    for (const br of report.brokenRegions.slice(0, 50)) {
      lines.push(`- **${br.sceneName}** / *${br.regionName}*: \`${br.target}\` (${br.reason})`);
    }
  }
  if (report.pinnedNavScenes.length > 0) {
    lines.push("", "### Scenes Pinned in Top Nav (`navigation: true`)");
    for (const s of report.pinnedNavScenes) {
      lines.push(`- **${s.name}** (\`${s.id}\`${s.folder ? `, folder: \`${s.folder}\`` : ""})`);
    }
  }
  if (report.emptyFolders.length > 0) {
    lines.push("", "### Empty Sidebar Folders");
    for (const f of report.emptyFolders) {
      lines.push(`- \`[${f.type}]\` **${f.path}** (\`${f.id}\`)`);
    }
  }
  if ((report.duplicateJournalPages?.length ?? 0) > 0) {
    lines.push("", "### Duplicate Journal Page Names");
    for (const dup of report.duplicateJournalPages) {
      lines.push(`- **${dup.journalName}**: *"${dup.pageName}"* appears **${dup.count}x**`);
    }
  }
  if (report.staleAtlasScenes.length > 0) {
    lines.push("", "### Stale `verse-atlas.json` Scene IDs");
    for (const a of report.staleAtlasScenes) {
      lines.push(`- Sector \`${a.sectorCode}\` (${a.slug}): \`${a.foundrySceneId}\` not found in live Foundry scenes.`);
    }
  }
  if ((report.staleManifests?.length ?? 0) > 0) {
    lines.push("", "### Stale System / Ship Manifest IDs");
    for (const sm of report.staleManifests.slice(0, 50)) {
      lines.push(`- \`${sm.manifestPath}\`: \`[${sm.docType}]\` **${sm.name}** (\`${sm.docId}\`) not found in live Foundry.`);
    }
  }
  if (report.graphValidation) {
    lines.push("", `- **\`query-graph.mjs validate\`:** ${report.graphValidation.ok ? "OK" : `FAIL — ${report.graphValidation.output}`}`);
  }
  if (report.sectorValidation) {
    lines.push(`- **\`query-sector.mjs validate\`:** ${report.sectorValidation.ok ? "OK" : `FAIL — ${report.sectorValidation.output}`}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Runs a read-only hygiene audit against a connected FoundryProxyClient.
 */
export async function auditWorld(client, opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency) || 4));
  const compIndex = loadCompendiumIndex(repoRoot);

  const [scenesRaw, actorsRaw, journalsRaw, foldersRaw, tablesRaw, playlistsRaw, compendiumsRaw] = await Promise.all([
    client.request("scenes.list", {}),
    client.request("actors.list", { limit: 5000 }),
    client.request("journals.list", {}),
    client.request("folders.list", {}),
    client.request("rolltables.manage", { operation: "list" }),
    client.request("playlists.manage", { operation: "list" }),
    client.request("compendiums.list", {}).catch(() => null)
  ]);

  const scenes = Array.isArray(scenesRaw) ? scenesRaw : (scenesRaw?.scenes ?? []);
  const actors = Array.isArray(actorsRaw) ? actorsRaw : (actorsRaw?.actors ?? []);
  const journals = Array.isArray(journalsRaw) ? journalsRaw : (journalsRaw?.journals ?? []);
  const folders = Array.isArray(foldersRaw) ? foldersRaw : (foldersRaw?.folders ?? []);
  const tables = Array.isArray(tablesRaw) ? tablesRaw : (tablesRaw?.tables ?? []);
  const playlists = Array.isArray(playlistsRaw) ? playlistsRaw : (playlistsRaw?.playlists ?? []);
  const compendiums = Array.isArray(compendiumsRaw) ? compendiumsRaw : (compendiumsRaw?.compendiums ?? null);
  const livePackIds = Array.isArray(compendiums)
    ? new Set(compendiums.map((p) => p?.collection).filter(Boolean))
    : null;

  const idSets = {
    Scene: new Set(scenes.map((s) => s.id).filter(Boolean)),
    Actor: new Set(actors.map((a) => a.id).filter(Boolean)),
    JournalEntry: new Set(journals.map((j) => j.id).filter(Boolean)),
    RollTable: new Set(tables.map((t) => t.id).filter(Boolean)),
    Playlist: new Set(playlists.map((p) => p.id).filter(Boolean))
  };

  const checkUuidRef = (uuid) => {
    const clean = String(uuid ?? "").trim();
    if (!clean) return null;
    const wm = WORLD_UUID_RE.exec(clean);
    if (wm) {
      const [, docType, docId] = wm;
      if (!idSets[docType]?.has(docId)) {
        return `missing live ${docType}`;
      }
      return null;
    }
    const cm = COMP_UUID_RE.exec(clean);
    if (cm) {
      const packId = cm[1];
      if (livePackIds && !livePackIds.has(packId)) {
        return `missing compendium pack ${packId}`;
      }
      if (compIndex.exists && compIndex.indexedPacks.has(packId) && !compIndex.byUuid.has(clean)) {
        return `missing in cached pack ${packId}`;
      }
    }
    return null;
  };

  // 1. Scan all journals for broken @UUID references & duplicate page names
  const brokenUuids = [];
  const duplicateJournalPages = [];
  await runWithConcurrency(journals, concurrency, async (jSummary) => {
    let full;
    try {
      full = await client.request("journals.get", { journalId: jSummary.id, contentMode: "html" });
    } catch {
      return;
    }
    const pages = Array.isArray(full?.pages) ? full.pages : [];
    const pageCounts = new Map();
    for (const p of pages) {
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
        const reason = checkUuidRef(uuid);
        if (reason) {
          brokenUuids.push({
            journalId: jSummary.id,
            journalName: jSummary.name,
            pageName: p.name ?? "",
            uuid,
            reason
          });
        }
      }
    }
    for (const info of pageCounts.values()) {
      if (info.count > 1) {
        duplicateJournalPages.push({
          journalId: jSummary.id,
          journalName: jSummary.name,
          pageName: info.pageName,
          count: info.count
        });
      }
    }
  });

  // 1a. Scan all RollTables for broken documentUuid and @UUID description references
  const brokenRollTableResults = [];
  await runWithConcurrency(tables, concurrency, async (tSummary) => {
    const full = await client.request("rolltables.manage", { operation: "get", tableId: tSummary.id }).catch(() => null);
    for (const r of full?.results ?? []) {
      const resultName = String(r?.name ?? "").trim();
      if (typeof r?.documentUuid === "string" && r.documentUuid.trim()) {
        const docUuid = r.documentUuid.trim();
        const reason = checkUuidRef(docUuid);
        if (reason) {
          brokenRollTableResults.push({
            tableId: tSummary.id,
            tableName: tSummary.name,
            resultName,
            uuid: docUuid,
            reason
          });
        }
      }
      const desc = typeof r?.description === "string" ? r.description : "";
      if (desc.includes("@UUID[")) {
        UUID_LINK_RE.lastIndex = 0;
        let m;
        while ((m = UUID_LINK_RE.exec(desc)) !== null) {
          const uuid = m[1].trim();
          const reason = checkUuidRef(uuid);
          if (reason) {
            brokenRollTableResults.push({
              tableId: tSummary.id,
              tableName: tSummary.name,
              resultName,
              uuid,
              reason
            });
          }
        }
      }
    }
  });

  // 1b. Scan all scenes' Regions for broken teleport destinations (smart transit & teleportToken)
  const brokenRegions = [];
  const regionsByScene = new Map();
  const allSceneRegions = [];
  await runWithConcurrency(scenes, concurrency, async (scene) => {
    let res;
    try {
      res = await client.request("regions.list", { sceneId: scene.id });
    } catch {
      return;
    }
    const regs = Array.isArray(res) ? res : (res?.regions ?? []);
    const regIds = new Set();
    for (const r of regs) {
      if (r?.id) regIds.add(r.id);
      allSceneRegions.push({ sceneId: scene.id, sceneName: scene.name, region: r });
    }
    regionsByScene.set(scene.id, regIds);
  });

  for (const { sceneId, sceneName, region } of allSceneRegions) {
    const regionName = region?.name ?? region?.id ?? "Unnamed Region";
    // Smart transit metadata exposed by regions.mjs
    const transit = region?.transit;
    if (transit?.toSceneId) {
      if (!idSets.Scene.has(transit.toSceneId)) {
        brokenRegions.push({
          sceneId,
          sceneName,
          regionId: region.id,
          regionName,
          target: `Scene.${transit.toSceneId}`,
          reason: "missing transit target Scene"
        });
      } else if (
        transit.toRegionId &&
        regionsByScene.has(transit.toSceneId) &&
        !regionsByScene.get(transit.toSceneId).has(transit.toRegionId)
      ) {
        brokenRegions.push({
          sceneId,
          sceneName,
          regionId: region.id,
          regionName,
          target: `Scene.${transit.toSceneId}.Region.${transit.toRegionId}`,
          reason: "missing transit target Region"
        });
      }
    }

    // Standard teleportToken behaviors
    for (const b of region?.behaviors ?? []) {
      if (b?.type !== "teleportToken") continue;
      const sys = b.system ?? {};
      const dests = Array.isArray(sys.destinations)
        ? sys.destinations
        : sys.destination
          ? [sys.destination]
          : [];
      for (const dest of dests) {
        if (typeof dest !== "string") continue;
        const sm = SCENE_REGION_UUID_RE.exec(dest.trim());
        if (sm) {
          const [, targetSceneId, targetRegionId] = sm;
          if (!idSets.Scene.has(targetSceneId)) {
            brokenRegions.push({
              sceneId,
              sceneName,
              regionId: region.id,
              regionName,
              target: dest,
              reason: "missing teleport target Scene"
            });
          } else if (
            regionsByScene.has(targetSceneId) &&
            !regionsByScene.get(targetSceneId).has(targetRegionId)
          ) {
            brokenRegions.push({
              sceneId,
              sceneName,
              regionId: region.id,
              regionName,
              target: dest,
              reason: "missing teleport target Region"
            });
          }
          continue;
        }
        const lm = LOCAL_REGION_UUID_RE.exec(dest.trim());
        if (lm) {
          const [, targetRegionId] = lm;
          if (regionsByScene.has(sceneId) && !regionsByScene.get(sceneId).has(targetRegionId)) {
            brokenRegions.push({
              sceneId,
              sceneName,
              regionId: region.id,
              regionName,
              target: dest,
              reason: "missing local teleport target Region"
            });
          }
        }
      }
    }
  }

  // 2. Scenes pinned with navigation: true
  const pinnedNavScenes = scenes
    .filter((s) => s.navigation === true)
    .map((s) => ({ id: s.id, name: s.name, folder: s.folder ?? null }));

  // 3. Empty sidebar folders (0 documents AND 0 child folders)
  const usedFolderIds = new Set();
  const usedFolderPathsByType = new Map();
  const markDocFolder = (type, doc) => {
    if (doc?.folderId) usedFolderIds.add(doc.folderId);
    if (doc?.folder) {
      if (!usedFolderPathsByType.has(type)) usedFolderPathsByType.set(type, new Set());
      usedFolderPathsByType.get(type).add(doc.folder);
    }
  };
  for (const s of scenes) markDocFolder("Scene", s);
  for (const a of actors) markDocFolder("Actor", a);
  for (const j of journals) markDocFolder("JournalEntry", j);
  for (const t of tables) markDocFolder("RollTable", t);
  for (const p of playlists) markDocFolder("Playlist", p);

  const auditedFolderTypes = new Set(["Scene", "Actor", "JournalEntry", "RollTable", "Playlist"]);
  const parentFolderIds = new Set(folders.map((f) => f.parentId).filter(Boolean));
  const emptyFolders = folders
    .filter((f) => {
      if (!auditedFolderTypes.has(f.type)) return false;
      if (parentFolderIds.has(f.id)) return false;
      if (usedFolderIds.has(f.id)) return false;
      const pathsForType = usedFolderPathsByType.get(f.type);
      if (pathsForType && f.path && pathsForType.has(f.path)) return false;
      return true;
    })
    .map((f) => ({ id: f.id, type: f.type, name: f.name, path: f.path }));

  // 4. Cross-check verse-atlas.json foundrySceneId references
  const staleAtlasScenes = [];
  const atlasPath = path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json");
  if (fs.existsSync(atlasPath)) {
    try {
      const atlas = readJsonFile(atlasPath);
      for (const [code, entry] of Object.entries(atlas?.sectors ?? {})) {
        const sid = entry?.foundrySceneId;
        if (sid && !idSets.Scene.has(sid)) {
          staleAtlasScenes.push({ sectorCode: code, slug: entry.slug ?? "", foundrySceneId: sid });
        }
      }
    } catch {
      // ignore malformed atlas here; query-sector handles it
    }
  }

  // 4b. Cross-check system & ship manifests against live Foundry IDs
  const staleManifests = [];
  for (const manifestFile of findManifestFiles(repoRoot)) {
    let data;
    try {
      data = readJsonFile(manifestFile);
    } catch {
      continue;
    }
    const relPath = toPosixPath(path.relative(repoRoot, manifestFile));
    const checkEntries = (arr, docType, idGetter) => {
      if (!Array.isArray(arr)) return;
      for (const entry of arr) {
        const docId = idGetter(entry);
        if (docId && !idSets[docType].has(docId)) {
          staleManifests.push({
            manifestPath: relPath,
            docType,
            docId,
            name: entry?.name ?? entry?.key ?? docId
          });
        }
      }
    };
    checkEntries(data?.scenes, "Scene", (e) => e?.id ?? e?.sceneId);
    checkEntries(data?.decks, "Scene", (e) => e?.sceneId ?? e?.id);
    checkEntries(data?.actors, "Actor", (e) => e?.id);
    checkEntries(data?.journals, "JournalEntry", (e) => e?.id);
    checkEntries(data?.rollTables, "RollTable", (e) => e?.id);
  }

  // 5. Run local validators if present
  const notesDir = path.join(repoRoot, "campaign-notes");
  const queryGraphScript = resolveQueryScript("query-graph.mjs", repoRoot);
  const querySectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
  const graphValidation =
    queryGraphScript && fs.existsSync(path.join(notesDir, "campaign-graph.json"))
      ? runValidateCli(queryGraphScript, ["--repo-root", repoRoot, "validate"])
      : null;
  const sectorValidation =
    querySectorScript && fs.existsSync(path.join(notesDir, "sectors"))
      ? runValidateCli(querySectorScript, ["--repo-root", repoRoot, "validate"])
      : null;

  const ok =
    brokenUuids.length === 0 &&
    brokenRollTableResults.length === 0 &&
    brokenRegions.length === 0 &&
    staleAtlasScenes.length === 0 &&
    staleManifests.length === 0 &&
    (graphValidation ? graphValidation.ok : true) &&
    (sectorValidation ? sectorValidation.ok : true);

  return {
    ok,
    checkedAt: new Date().toISOString(),
    counts: {
      scenes: scenes.length,
      actors: actors.length,
      journals: journals.length,
      folders: folders.length,
      rollTables: tables.length,
      playlists: playlists.length
    },
    brokenUuids,
    brokenRollTableResults,
    brokenRegions,
    pinnedNavScenes,
    emptyFolders,
    duplicateJournalPages,
    staleAtlasScenes,
    staleManifests,
    graphValidation,
    sectorValidation
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const wantJson = process.argv.includes("--json");
  try {
    const report = await withFoundryClient((client) => auditWorld(client));
    if (wantJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatAuditMarkdown(report));
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  }
}
