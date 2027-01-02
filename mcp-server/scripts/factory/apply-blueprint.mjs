#!/usr/bin/env node
/**
 * Deterministic Foundry VTT Compiler (Phases 4–6) over the existing WS mcp-proxy bridge.
 *
 * Usage:
 *   node mcp-server/scripts/factory/apply-blueprint.mjs <specPath> [--dry-run] [--sync] [--only <targets>] [--concurrency <1..6>] [--skip-files] [--allow-custom-audio] [--skip-sector] [--json]
 *
 * Dry-run mode emits the complete ordered execution plan with zero Foundry mutations.
 * Live mode executes: folders -> pre-upload (SHA-256 deduped, bounded concurrency) -> scenes
 * -> loot -> actors (+ archive) -> RollTables -> journals -> walls/lights/tokens/notes/sounds
 * (bounded concurrency) -> playlist (+ assignToScene) -> links -> optional sector tie-in
 * -> manifest -> optional local compendium-index.json update.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markdownToFoundryHtml } from "../../dist/markdown.js";
import { withFoundryClient } from "../foundry-client.mjs";
import { upsertCompendiumCacheEntries } from "../query-compendium.mjs";
import { assembleBlueprint } from "./assemble-spec.mjs";
import { findAssembledSpecIfFresh } from "./build-review.mjs";
import { findRepoRoot, LIGHT_PRESET_SPECS } from "./lib/catalogs.mjs";
import { upsertCampaignGraph } from "./lib/graph.mjs";
import {
  getManifestPath,
  hashFileSha256,
  readExistingManifest,
  readJsonFile,
  resolveQueryScript,
  toPosixPath,
  writeJsonAtomic,
  writeManifest
} from "./lib/manifest.mjs";
import {
  createEmptyResolvedMap,
  extractRefs,
  resolveDollarRef,
  resolveRefsToUuid
} from "./lib/refs.mjs";
import {
  hasSaveBrief,
  renderSaveBriefMarkdown,
  SAVE_BRIEF_PAGE_NAME,
  validateBlueprint
} from "./lib/schema.mjs";

function hasGraphPatch(graph) {
  return Boolean(
    graph &&
      (graph.nodes?.length ||
        graph.edges?.length ||
        graph.removeNodeIds?.length ||
        graph.removeEdges?.length)
  );
}

const FOLDER_TYPES_DEFAULT = ["Scene", "JournalEntry", "Actor"];
const DETAIL_SUBSTEPS = new Set(["walls", "lights", "tokens", "notes", "sounds", "regions", "cues"]);
const VALID_ONLY_TOKENS = new Set([
  "folders",
  "scenes",
  "walls",
  "lights",
  "tokens",
  "notes",
  "sounds",
  "regions",
  "cues",
  "loot",
  "actors",
  "rollTables",
  "journals",
  "playlist",
  "links",
  "sector"
]);

function resolveLocal(relPath, repoRoot) {
  return path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
}

/**
 * Runs async `fn` over `items` with a bounded concurrency pool (never exceeds `limit` in-flight).
 */
async function runWithConcurrency(items, limit, fn) {
  if (!items.length) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let nextIdx = 0;
  let firstErr = null;

  const workers = Array.from({ length: cap }, async () => {
    while (nextIdx < items.length && !firstErr) {
      const idx = nextIdx++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        firstErr = err;
        break;
      }
    }
  });
  await Promise.all(workers);
  if (firstErr) throw firstErr;
  return results;
}

function parseOnlySpec(onlyOpt) {
  if (!onlyOpt) return null;
  const rawList = Array.isArray(onlyOpt)
    ? onlyOpt
    : String(onlyOpt)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  if (rawList.length === 0) return null;

  const stages = new Set();
  const sceneKeys = new Set();
  const journalKeys = new Set();
  for (const token of rawList) {
    if (token.startsWith("scenes:")) {
      const key = token.slice("scenes:".length).trim();
      if (!key) throw new Error(`Invalid --only target "${token}": expected scenes:<key>.`);
      stages.add("scenes");
      sceneKeys.add(key);
    } else if (token.startsWith("journals:")) {
      const key = token.slice("journals:".length).trim();
      if (!key) throw new Error(`Invalid --only target "${token}": expected journals:<key>.`);
      stages.add("journals");
      journalKeys.add(key);
    } else if (VALID_ONLY_TOKENS.has(token)) {
      stages.add(token);
    } else {
      throw new Error(
        `Unknown --only target "${token}". Valid: ${[...VALID_ONLY_TOKENS].join(", ")}, scenes:<key>, journals:<key>.`
      );
    }
  }
  return { stages, sceneKeys, journalKeys };
}

function shouldRunStage(onlyFilter, stage) {
  if (!onlyFilter) return true;
  if (onlyFilter.stages.has(stage)) return true;
  if (stage === "scene-detail") {
    return (
      onlyFilter.stages.has("scenes") ||
      [...DETAIL_SUBSTEPS].some((d) => onlyFilter.stages.has(d))
    );
  }
  return false;
}

function shouldRunSceneDetailSubstep(onlyFilter, substep) {
  if (!onlyFilter) return true;
  const hasExplicitDetail = [...DETAIL_SUBSTEPS].some((d) => onlyFilter.stages.has(d));
  if (hasExplicitDetail) return onlyFilter.stages.has(substep);
  return onlyFilter.stages.has("scenes");
}

function shouldRunScene(onlyFilter, sceneKey) {
  if (!onlyFilter) return true;
  if (onlyFilter.sceneKeys.size > 0) return onlyFilter.sceneKeys.has(sceneKey);
  return true;
}

function shouldRunJournal(onlyFilter, journalKey) {
  if (!onlyFilter) return true;
  if (onlyFilter.journalKeys?.size > 0) return onlyFilter.journalKeys.has(journalKey);
  return true;
}

/**
 * Collects unique world sidebar folder entries sorted shallowest-first.
 * Never includes "Playlist" (playlists.manage auto-creates Playlist folders).
 */
function collectFolders(spec) {
  const map = new Map();
  const add = (folderPath, type, color) => {
    if (!folderPath || type === "Playlist") return;
    const key = `${type}::${folderPath}`;
    if (!map.has(key)) {
      map.set(key, { type, path: folderPath, color: color ?? undefined });
    } else if (color && !map.get(key).color) {
      map.get(key).color = color;
    }
  };

  for (const f of spec.folders ?? []) {
    const types = f.types?.length ? f.types : FOLDER_TYPES_DEFAULT;
    for (const t of types) {
      add(f.path, t, f.color);
    }
  }
  for (const s of spec.scenes) {
    add(s.folderPath, "Scene");
    if (s.notes.length > 0 || hasSaveBrief(s.save)) add(s.notesJournalFolderPath, "JournalEntry");
  }
  for (const a of spec.actors) {
    add(a.folderPath, "Actor");
  }
  for (const j of spec.journals) {
    add(j.folderPath, "JournalEntry");
  }
  for (const rt of spec.rollTables) {
    add(rt.folderPath, "RollTable");
  }

  return [...map.values()].sort((a, b) => {
    const da = a.path.split("/").filter(Boolean).length;
    const db = b.path.split("/").filter(Boolean).length;
    if (da !== db) return da - db;
    return a.path.localeCompare(b.path) || a.type.localeCompare(b.type);
  });
}

function getExistingFileHashes(existingManifest, spec) {
  if (!existingManifest) return {};
  if (spec.kind === "sector") {
    return existingManifest.foundry?.fileHashes && typeof existingManifest.foundry.fileHashes === "object"
      ? { ...existingManifest.foundry.fileHashes }
      : {};
  }
  return existingManifest.fileHashes && typeof existingManifest.fileHashes === "object"
    ? { ...existingManifest.fileHashes }
    : {};
}

function findExistingScene(existingManifest, spec, scene) {
  if (!existingManifest) return null;
  if (spec.kind === "ship-interior") {
    const decks = Array.isArray(existingManifest.decks) ? existingManifest.decks : [];
    const hit =
      decks.find((d) => d.key && d.key === scene.key) ??
      decks.find((d) => d.name?.toLowerCase() === scene.name.toLowerCase());
    return hit
      ? {
          id: hit.sceneId ?? hit.id,
          key: hit.key ?? scene.key,
          name: hit.name,
          role: hit.role ?? scene.role ?? "ship-deck",
          tier: hit.tier ?? scene.tier ?? "M",
          deckNumber: hit.deckNumber ?? scene.deckNumber ?? null,
          folderPath: hit.folderPath ?? scene.folderPath,
          localMapPath: hit.localMapPath ?? "",
          foundryMapPath: hit.foundryMapPath ?? "",
          compendiumSceneUuid: hit.compendiumSceneUuid ?? "",
          sceneWidth: hit.sceneWidth ?? null,
          sceneHeight: hit.sceneHeight ?? null,
          gridSize: hit.gridSize ?? scene.gridSize ?? 100,
          startAreaNormalized: hit.startAreaNormalized ?? null,
          walls: hit.wallCount ?? hit.walls ?? 0,
          lights: hit.lightCount ?? hit.lights ?? 0,
          notes: hit.noteCount ?? hit.notes ?? 0,
          tokens: hit.tokenCount ?? hit.tokens ?? 0,
          sounds: hit.soundCount ?? hit.sounds ?? 0
        }
      : null;
  }
  if (spec.kind === "sector") {
    if (existingManifest.foundry?.sceneId) {
      const fHashes = existingManifest.foundry.fileHashes ?? {};
      const localKey = scene.localMapPath ? toPosixPath(scene.localMapPath) : "";
      const cachedMapPath = localKey ? (fHashes[localKey]?.foundryPath ?? "") : "";
      return {
        id: existingManifest.foundry.sceneId,
        key: scene.key,
        name: scene.name,
        role: scene.role ?? "sector-chart",
        foundryMapPath: cachedMapPath
      };
    }
    return null;
  }
  const scenes = Array.isArray(existingManifest.scenes) ? existingManifest.scenes : [];
  const hit =
    scenes.find((s) => s.key && s.key === scene.key) ??
    scenes.find((s) => s.name?.toLowerCase() === scene.name.toLowerCase());
  return hit ? { ...hit } : null;
}

function findExistingActor(existingManifest, actor) {
  if (!existingManifest) return null;
  const list = Array.isArray(existingManifest.actors) ? existingManifest.actors : [];
  return (
    list.find((a) => a.key && a.key === actor.key) ??
    list.find((a) => a.name?.toLowerCase() === actor.name.toLowerCase()) ??
    null
  );
}

function findExistingJournal(existingManifest, journal) {
  if (!existingManifest) return null;
  const list = Array.isArray(existingManifest.journals) ? existingManifest.journals : [];
  const direct =
    list.find((j) => j.key && j.key === journal.key) ??
    list.find((j) => j.name?.toLowerCase() === journal.name.toLowerCase()) ??
    null;
  if (direct) return direct;
  // Sector manifests nest journal IDs under foundry.*
  if (existingManifest.foundry) {
    const f = existingManifest.foundry;
    const isAtlas = journal.role === "atlas" || /atlas/i.test(journal.name || "");
    const isHandout = journal.role === "handout" || /handout|astrogation/i.test(journal.name || "");
    const isNotes = journal.role === "notes";
    if (isAtlas && f.atlasJournalId) return { id: f.atlasJournalId, key: journal.key, name: journal.name, role: "atlas" };
    if (isHandout && f.handoutJournalId) return { id: f.handoutJournalId, key: journal.key, name: journal.name, role: "handout" };
    if (isNotes && f.mapNotesJournalId) return { id: f.mapNotesJournalId, key: journal.key, name: journal.name, role: "notes" };
  }
  return null;
}

function findExistingRollTable(existingManifest, rt, rtIndex = 0) {
  if (!existingManifest) return null;
  const list = Array.isArray(existingManifest.rollTables) ? existingManifest.rollTables : [];
  const direct =
    list.find((t) => t.key && t.key === rt.key) ??
    list.find((t) => t.name?.toLowerCase() === rt.name.toLowerCase()) ??
    null;
  if (direct) return direct;
  const fIds = existingManifest.foundry?.rollTableIds;
  if (Array.isArray(fIds) && fIds[rtIndex]) {
    return { id: fIds[rtIndex], key: rt.key, name: rt.name, uuid: `RollTable.${fIds[rtIndex]}` };
  }
  return null;
}

function findExistingLoot(existingManifest, item) {
  if (!existingManifest) return null;
  const list = Array.isArray(existingManifest.loot) ? existingManifest.loot : [];
  return (
    list.find((l) => l.key && l.key === item.key) ??
    list.find((l) => l.name?.toLowerCase() === item.name.toLowerCase()) ??
    null
  );
}

function collectUploadJobs(spec, repoRoot, onlyFilter, isSync, existingHashes) {
  const seen = new Map();
  const add = (relPath, targetDir) => {
    if (!relPath) return;
    const posix = toPosixPath(relPath);
    const dedupeKey = `${posix}::${targetDir}`;
    if (seen.has(dedupeKey)) return;
    const absPath = resolveLocal(relPath, repoRoot);
    let sha256 = null;
    if (fs.existsSync(absPath)) {
      try {
        sha256 = hashFileSha256(absPath);
      } catch {
        sha256 = null;
      }
    }
    const prev = existingHashes?.[posix];
    const unchanged = Boolean(isSync && sha256 && prev?.sha256 === sha256 && prev?.foundryPath);
    seen.set(dedupeKey, {
      posix,
      absPath,
      targetDir,
      sha256,
      unchanged,
      cachedFoundryPath: unchanged ? prev.foundryPath : null
    });
  };

  if (shouldRunStage(onlyFilter, "scenes")) {
    if (spec.kind === "sector" && spec.sectorMeta?.gmChartLocalPath) {
      add(spec.sectorMeta.gmChartLocalPath, `assets/foundry-mayo-mcp/maps/sectors/${spec.slug}`);
    }
    for (const s of spec.scenes) {
      if (!shouldRunScene(onlyFilter, s.key)) continue;
      if (s.mode === "import" || !s.localMapPath) continue;
      add(s.localMapPath, s.uploadDir);
    }
  }
  if (shouldRunStage(onlyFilter, "actors")) {
    for (const a of spec.actors) {
      if (a.mode !== "custom") continue;
      if (a.portraitLocalPath) add(a.portraitLocalPath, a.uploadPortraitDir);
      if (a.tokenLocalPath) add(a.tokenLocalPath, a.uploadTokenDir);
    }
  }
  return [...seen.values()];
}

function buildDryRunPlan(spec, repoRoot, { sync = false, onlyFilter = null, existingManifest = null } = {}) {
  const folders = collectFolders(spec);
  const existingHashes = sync ? getExistingFileHashes(existingManifest, spec) : {};
  const uploadJobs = collectUploadJobs(spec, repoRoot, onlyFilter, sync, existingHashes);
  const uploadByKey = new Map(uploadJobs.map((j) => [`${j.posix}::${j.targetDir}`, j]));
  const ops = [];
  let n = 1;
  const push = (step, action, summary) => ops.push({ order: n++, step, action, summary });

  push("preflight", "world.status", `Verify Foundry GM connection & world metadata${sync ? " (sync mode)" : ""}`);
  if (!sync && spec.kind === "ship-interior" && spec.ship?.ensureCompendium !== false) {
    push("compendium", "compendiums.create_pack", "Ensure DarkMatter Ship Interiors Scene compendium exists");
  }
  if (shouldRunStage(onlyFilter, "folders")) {
    for (const f of folders) {
      push("folders", "folders.create", `${f.type}: ${f.path}${f.color ? ` (${f.color})` : ""}`);
    }
  }
  if (shouldRunStage(onlyFilter, "scenes")) {
    if (spec.kind === "sector" && spec.sectorMeta?.gmChartLocalPath) {
      const targetDir = `assets/foundry-mayo-mcp/maps/sectors/${spec.slug}`;
      const job = uploadByKey.get(`${toPosixPath(spec.sectorMeta.gmChartLocalPath)}::${targetDir}`);
      push(
        "scenes",
        job?.unchanged ? "sync:skip-upload" : "files.upload",
        `${job?.unchanged ? "Unchanged (SHA-256) " : "Upload "}GM overlay ${toPosixPath(spec.sectorMeta.gmChartLocalPath)} -> ${targetDir}`
      );
    }
    for (const s of spec.scenes) {
      if (!shouldRunScene(onlyFilter, s.key)) continue;
      const existingScene = sync ? findExistingScene(existingManifest, spec, s) : null;
      if (s.mode === "import") {
        if (existingScene) {
          push("scenes", "scenes.update", `Update existing imported "${s.name}" (${existingScene.id})`);
        } else {
          push("scenes", "compendiums.import", `Import deck template "${s.name}" (${s.compendiumUuid}) -> ${s.folderPath}`);
        }
        continue;
      }
      const job = uploadByKey.get(`${toPosixPath(s.localMapPath)}::${s.uploadDir}`);
      push(
        "scenes",
        job?.unchanged ? "sync:skip-upload" : "files.upload",
        `${job?.unchanged ? "Unchanged (SHA-256) " : "Upload "}${toPosixPath(s.localMapPath)} -> ${s.uploadDir}`
      );
      if (existingScene) {
        push("scenes", "scenes.update", `Update existing "${s.name}" (${existingScene.id})`);
      } else {
        push("scenes", "scenes.create", `Create "${s.name}" (${s.folderPath})`);
        if (Object.keys(s.updates).length > 0) {
          push("scenes", "scenes.update", `Apply updates on "${s.name}"`);
        }
      }
    }
  }
  if (shouldRunStage(onlyFilter, "loot")) {
    for (const item of spec.loot) {
      if (item.mode === "existing") {
        push("loot", "noop:existing", `Register existing UUID for ${item.key}: ${item.uuid}`);
      } else {
        push("loot", "compendiums.upsert_item", `Upsert "${item.name}" into ${item.packId} (${item.folderPath || "root"})`);
      }
    }
  }
  if (shouldRunStage(onlyFilter, "actors")) {
    if (spec.actors.length > 0 && !sync) {
      push("actors", "actors.list", "Check existing world actors to avoid duplicates");
    }
    for (const a of spec.actors) {
      const existingActor = sync ? findExistingActor(existingManifest, a) : null;
      if (a.mode === "import") {
        push(
          "actors",
          existingActor ? "sync:reuse-actor" : "compendiums.import",
          `${existingActor ? "Reuse" : "Import"} "${a.name}" (${a.uuid}) -> ${a.folderPath}`
        );
      } else {
        if (a.portraitLocalPath) {
          const job = uploadByKey.get(`${toPosixPath(a.portraitLocalPath)}::${a.uploadPortraitDir}`);
          push(
            "actors",
            job?.unchanged ? "sync:skip-upload" : "files.upload",
            `${job?.unchanged ? "Unchanged (SHA-256) " : "Upload "}portrait ${toPosixPath(a.portraitLocalPath)} -> ${a.uploadPortraitDir}`
          );
        }
        if (a.tokenLocalPath) {
          const job = uploadByKey.get(`${toPosixPath(a.tokenLocalPath)}::${a.uploadTokenDir}`);
          push(
            "actors",
            job?.unchanged ? "sync:skip-upload" : "files.upload",
            `${job?.unchanged ? "Unchanged (SHA-256) " : "Upload "}token ${toPosixPath(a.tokenLocalPath)} -> ${a.uploadTokenDir}`
          );
        }
        push(
          "actors",
          existingActor ? "actors.update" : "actors.create",
          `${existingActor ? "Update existing" : "Create custom"} actor "${a.name}" -> ${a.folderPath} (batch: ${spec.batch})`
        );
        if (a.archive?.enabled) {
          push("actors", "compendiums.upsert_actor", `Archive "${a.archive.genericName || a.name}" -> ${a.archive.packId || "world.darkmatter-generated"}/${a.archive.folderPath || "Reusable Archetypes"}`);
        }
      }
    }
  }
  if (shouldRunStage(onlyFilter, "rollTables")) {
    for (const rt of spec.rollTables) {
      push("rollTables", "rolltables.manage", `createOrUpdate "${rt.name}" (${rt.results.length} entries)`);
    }
  }
  if (shouldRunStage(onlyFilter, "journals")) {
    for (const j of spec.journals) {
      if (!shouldRunJournal(onlyFilter, j.key)) continue;
      const existingJ = sync ? findExistingJournal(existingManifest, j) : null;
      if (existingJ) {
        push("journals", "journals.upsert_page", `Update existing "${j.name}" (${j.pages.length} pages)`);
      } else {
        push("journals", "journals.create", `Create "${j.name}" (${j.pages.length} pages, gmOnly: ${j.gmOnly})`);
      }
    }
  }
  if (shouldRunStage(onlyFilter, "scene-detail")) {
    for (const s of spec.scenes) {
      if (!shouldRunScene(onlyFilter, s.key)) continue;
      if (shouldRunSceneDetailSubstep(onlyFilter, "walls") && (s.polylines.length > 0 || s.walls.length > 0)) {
        push("scene-detail", "scenes.walls_lights", `addWalls on "${s.name}" (${s.polylines.length} polylines, ${s.walls.length} segments)`);
      }
      if (shouldRunSceneDetailSubstep(onlyFilter, "lights") && s.lights.length > 0) {
        push("scene-detail", "scenes.walls_lights", `addLights on "${s.name}" (${s.lights.length} lights)`);
      }
      if (shouldRunSceneDetailSubstep(onlyFilter, "tokens") && s.tokens.length > 0) {
        push("scene-detail", "tokens.place", `Place ${s.tokens.length} token(s) on "${s.name}"`);
      }
      if (shouldRunSceneDetailSubstep(onlyFilter, "notes")) {
        const hasSave = hasSaveBrief(s.save);
        if (s.notes.length > 0) {
          push("scene-detail", "notes.place", `Place ${s.notes.length} GM map note(s) on "${s.name}"`);
        }
        if (hasSave) {
          const existingNotesJ = sync
            ? findExistingJournal(existingManifest, { name: s.notesJournalName, role: "notes" })
            : null;
          const saveAction = s.notes.length > 0 || existingNotesJ?.id ? "journals.upsert_page" : "journals.create";
          push("scene-detail", saveAction, `Write "${SAVE_BRIEF_PAGE_NAME}" page in "${s.notesJournalName}" (sort: 0)`);
        }
        if ((s.notes.length > 0 || hasSave) && s.updates?.journal === undefined && s.updates?.journalId === undefined) {
          push(
            "scene-detail",
            "scenes.update",
            `Bind "${s.name}" Journal Notes -> "${s.notesJournalName}"${hasSave ? ` / "${SAVE_BRIEF_PAGE_NAME}"` : ""}`
          );
        }
      }
      if (shouldRunSceneDetailSubstep(onlyFilter, "sounds") && s.sounds.length > 0) {
        push("scene-detail", "scenes.sounds", `addSounds on "${s.name}" (${s.sounds.length} loop(s))`);
      }
      if (shouldRunSceneDetailSubstep(onlyFilter, "regions") && (s.regions ?? []).length > 0) {
        push("scene-detail", "regions.create", `Create ${s.regions.length} story/environment region(s) on "${s.name}"`);
      }
      if (shouldRunSceneDetailSubstep(onlyFilter, "cues") && (s.cues ?? []).length > 0) {
        push("scene-detail", "cues.manage", `Configure ${s.cues.length} Scene Cue(s) on "${s.name}"`);
      }
    }
  }
  if (shouldRunStage(onlyFilter, "playlist") && spec.playlist) {
    push("playlist", "playlists.manage", `createOrUpdate "${spec.playlist.name}" (${spec.playlist.sounds.length} track(s))`);
    for (const s of spec.scenes) {
      if (s.musicTrack) {
        push("playlist", "playlists.manage", `assignToScene "${s.name}" <- "${s.musicTrack}"`);
      }
    }
  }
  if (shouldRunStage(onlyFilter, "links")) {
    const internalOldCount = (existingManifest?.links ?? []).filter(
      (l) => (l.scope ?? "internal") === "internal"
    ).length;
    if (sync && internalOldCount > 0) {
      push("links", "regions.delete", `Clear ${internalOldCount} prior internal region link(s) before re-linking`);
    }
    for (const l of spec.links) {
      push("links", "regions.link_scenes", `${l.fromSceneKey || l.fromSceneId} <-> ${l.toSceneKey || l.toSceneId} (${l.transitMode})`);
    }
  }
  if (shouldRunStage(onlyFilter, "sector") && spec.sector?.sectorSlug) {
    push("sector", "local:sector.json", `Update star "${spec.sector.starId || spec.sector.newStar?.id}" in ${spec.sector.sectorSlug}/sector.json + validate`);
    if (spec.sector.rerenderChart !== false) push("sector", "ps1:render-starmap.ps1", `Re-render sector_chart.jpg for ${spec.sector.sectorSlug}`);
    if (spec.sector.updateSectorScene !== false) push("sector", "files.upload+scenes.update", `Update Sector Scene background image`);
    if (spec.sector.sectorLink) push("sector", "regions.link_scenes", `Wire Sector Chart <-> "${spec.sector.sectorLink.toSceneKey}" (ship-to-ship)`);
    if (spec.sector.mawPortalLink) push("sector", "regions.link_scenes", `Wire Maw Portal Vortex "${spec.sector.mawPortalLink.fromSceneKey}" -> ${spec.sector.sectorName || spec.sector.sectorSlug} Star-Chart (ship-to-ship)`);
  }
  if (!sync && spec.kind === "sector" && spec.sectorMeta?.syncVerseAtlas !== false) {
    push("sector-sync", "local:verse-atlas.json", `Register sector "${spec.slug}" and claimed canon stars in campaign-notes/sectors/verse-atlas.json`);
  }
  if (spec.kind === "ship-interior" && spec.ship?.archiveDecks) {
    const archCfg = typeof spec.ship.archiveDecks === "object" ? spec.ship.archiveDecks : {};
    const archPack = archCfg.packId || "world.darkmatter-ship-interiors";
    const archFolder = archCfg.folderPath || `${spec.ship.manufacturer}/${spec.name}`;
    for (const s of spec.scenes) {
      if (!shouldRunScene(onlyFilter, s.key)) continue;
      push("archive-decks", "compendiums.upsert_scene", `Archive deck "${s.name}" -> ${archPack}/${archFolder}`);
    }
  }
  if (hasGraphPatch(spec.graph)) {
    const parts = [];
    if (spec.graph.nodes?.length) parts.push(`upsert ${spec.graph.nodes.length} node(s)`);
    if (spec.graph.edges?.length) parts.push(`upsert ${spec.graph.edges.length} edge(s)`);
    if (spec.graph.removeNodeIds?.length) parts.push(`remove ${spec.graph.removeNodeIds.length} node(s)`);
    if (spec.graph.removeEdges?.length) parts.push(`remove ${spec.graph.removeEdges.length} edge(s)`);
    push(
      "graph-sync",
      "local:campaign-graph.json",
      `Sync campaign-graph.json (${parts.join(", ")})`
    );
  }
  push("manifest", "local:manifest", `Write ${toPosixPath(path.relative(repoRoot, getManifestPath(spec, repoRoot)))}`);

  return {
    ok: true,
    dryRun: true,
    sync,
    ...(onlyFilter ? { only: [...onlyFilter.stages] } : {}),
    slug: spec.slug,
    kind: spec.kind,
    batch: spec.batch,
    rootFolder: spec.rootFolder,
    operationCount: ops.length,
    manifestPath: toPosixPath(getManifestPath(spec, repoRoot)),
    operations: ops
  };
}

function renderHtmlWithRefs(md, resolved, allowUnresolvedKinds = null) {
  if (!md) return "";
  const withUuids = resolveRefsToUuid(md, resolved, { allowUnresolvedKinds });
  return markdownToFoundryHtml(withUuids);
}

/**
 * Compiles a blueprint against a connected FoundryProxyClient (or compatible mock client).
 */
export async function compileBlueprint(rawSpec, client, opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : findRepoRoot();
  const skipFiles = Boolean(opts.skipFiles);
  const allowCustomAudio = Boolean(opts.allowCustomAudio);
  const skipSector = Boolean(opts.skipSector);
  const dryRun = Boolean(opts.dryRun);
  const onlyFilter = parseOnlySpec(opts.only);
  const sync = Boolean(opts.sync || onlyFilter);
  const concurrency = Math.max(1, Math.min(6, Number(opts.concurrency) || 3));

  const validation = validateBlueprint(rawSpec, { repoRoot, skipFiles, allowCustomAudio });
  if (!validation.ok) {
    const err = new Error(`Blueprint validation failed (${validation.errors.length} error(s)):\n- ${validation.errors.join("\n- ")}`);
    err.validation = validation;
    throw err;
  }
  const spec = validation.normalized;
  const manifestPath = getManifestPath(spec, repoRoot);
  const existingManifest = sync ? readExistingManifest(manifestPath) : null;
  if (sync && !existingManifest) {
    throw new Error(
      `--sync requires an existing manifest at "${toPosixPath(manifestPath)}". Run apply-blueprint.mjs without --sync first.`
    );
  }

  if (dryRun) {
    return buildDryRunPlan(spec, repoRoot, { sync, onlyFilter, existingManifest });
  }

  const resolved = createEmptyResolvedMap();
  const existingHashes = sync ? getExistingFileHashes(existingManifest, spec) : {};
  const fileHashes = { ...existingHashes };
  const skippedUploads = [];
  const compCacheUpdates = [];

  const existingPlaylistId =
    existingManifest?.playlistId ?? existingManifest?.foundry?.playlistId ?? null;
  const hydratedScenes = (() => {
    if (!sync || !existingManifest) return [];
    if (Array.isArray(existingManifest.scenes)) return [...existingManifest.scenes];
    if (spec.kind === "ship-interior" && Array.isArray(existingManifest.decks)) {
      return existingManifest.decks.map((d) => ({
        key: d.key ?? "",
        id: d.sceneId ?? d.id,
        name: d.name,
        role: d.role ?? "ship-deck",
        tier: d.tier ?? "M",
        deckNumber: d.deckNumber ?? null,
        folderPath: d.folderPath ?? spec.rootFolder,
        localMapPath: d.localMapPath ?? "",
        foundryMapPath: d.foundryMapPath ?? "",
        compendiumSceneUuid: d.compendiumSceneUuid ?? "",
        sceneWidth: d.sceneWidth ?? null,
        sceneHeight: d.sceneHeight ?? null,
        gridSize: d.gridSize ?? 100,
        startAreaNormalized: d.startAreaNormalized ?? null,
        walls: d.wallCount ?? d.walls ?? 0,
        lights: d.lightCount ?? d.lights ?? 0,
        notes: d.noteCount ?? d.notes ?? 0,
        tokens: d.tokenCount ?? d.tokens ?? 0,
        sounds: d.soundCount ?? d.sounds ?? 0
      }));
    }
    if (spec.kind === "sector" && existingManifest.foundry?.sceneId) {
      const s0 = spec.scenes[0];
      const fHashes = existingManifest.foundry.fileHashes ?? {};
      const localKey = s0?.localMapPath ? toPosixPath(s0.localMapPath) : "";
      return [
        {
          key: s0?.key ?? "sector",
          id: existingManifest.foundry.sceneId,
          name: s0?.name ?? spec.name,
          role: "sector-chart",
          foundryMapPath: localKey ? (fHashes[localKey]?.foundryPath ?? "") : ""
        }
      ];
    }
    return [];
  })();

  const buildState = {
    folders: sync && Array.isArray(existingManifest?.folders) ? [...existingManifest.folders] : [],
    scenes: hydratedScenes,
    journals: sync && Array.isArray(existingManifest?.journals) ? [...existingManifest.journals] : [],
    actors: sync && Array.isArray(existingManifest?.actors) ? [...existingManifest.actors] : [],
    loot: sync && Array.isArray(existingManifest?.loot) ? [...existingManifest.loot] : [],
    rollTables: sync && Array.isArray(existingManifest?.rollTables) ? [...existingManifest.rollTables] : [],
    links: sync && Array.isArray(existingManifest?.links) ? [...existingManifest.links] : [],
    playlist: sync && existingPlaylistId ? { id: existingPlaylistId, name: spec.playlist?.name ?? "" } : null,
    fileHashes
  };

  // Pre-populate resolved maps from existing manifest in sync mode
  if (sync && existingManifest) {
    for (const s of spec.scenes) {
      const ex = findExistingScene(existingManifest, spec, s);
      if (ex?.id) resolved.scene.set(s.key, { id: ex.id, name: s.name, uuid: `Scene.${ex.id}` });
    }
    for (const a of spec.actors) {
      const ex = findExistingActor(existingManifest, a);
      if (ex?.id) resolved.actor.set(a.key, { id: ex.id, name: a.name, uuid: `Actor.${ex.id}` });
    }
    for (const l of spec.loot) {
      const ex = findExistingLoot(existingManifest, l);
      if (ex?.uuid) resolved.loot.set(l.key, { id: ex.id ?? null, name: l.name, uuid: ex.uuid });
      else if (l.mode === "existing" && l.uuid) resolved.loot.set(l.key, { id: null, name: l.name, uuid: l.uuid });
    }
    for (const j of spec.journals) {
      const ex = findExistingJournal(existingManifest, j);
      if (ex?.id) resolved.journal.set(j.key, { id: ex.id, name: j.name, uuid: `JournalEntry.${ex.id}` });
    }
    for (let ri = 0; ri < spec.rollTables.length; ri++) {
      const rt = spec.rollTables[ri];
      const ex = findExistingRollTable(existingManifest, rt, ri);
      if (ex?.id) resolved.table.set(rt.key, { id: ex.id, name: rt.name, uuid: ex.uuid ?? `RollTable.${ex.id}` });
    }
  }

  const createdIds = {
    folders: [],
    scenes: [],
    actors: [],
    loot: [],
    rollTables: [],
    journals: [],
    playlistId: null
  };
  const sceneMetaByKey = new Map();
  let uploadedCount = 0;
  let currentStep = "preflight";

  const upsertBuildStateEntry = (arr, matchFn, entry) => {
    const idx = arr.findIndex(matchFn);
    if (idx >= 0) arr[idx] = { ...arr[idx], ...entry };
    else arr.push(entry);
  };

  try {
    // 1. Health check
    await client.request("world.status", { includeModules: false });

    // 2. Ensure ship-interiors compendium if standalone ship interior
    if (!sync && spec.kind === "ship-interior" && spec.ship?.ensureCompendium !== false) {
      currentStep = "compendium";
      await client.request("compendiums.create_pack", {
        label: "DarkMatter Ship Interiors",
        name: "darkmatter-ship-interiors",
        type: "Scene",
        folderName: "DarkMatter Generated",
        folderColor: "#1d4ed8"
      });
    }

    // 3. Create Option A folders sequentially (shallowest-first, avoids duplicate-folder races)
    if (shouldRunStage(onlyFilter, "folders")) {
      currentStep = "folders";
      const foldersToCreate = collectFolders(spec);
      for (const f of foldersToCreate) {
        const res = await client.request("folders.create", {
          path: f.path,
          type: f.type,
          ...(f.color ? { color: f.color } : {}),
          batch: spec.batch,
          source: spec.source
        });
        const fid = res?.id ?? res?.folder?.id ?? "";
        upsertBuildStateEntry(
          buildState.folders,
          (ex) => ex.type === f.type && ex.path === f.path,
          { id: fid, type: f.type, path: f.path }
        );
        if (fid) createdIds.folders.push(fid);
      }
    }

    // 3b. Pre-upload unique local assets with SHA-256 dedupe and bounded concurrency
    const uploadResults = new Map(); // `${posix}::${targetDir}` -> { path, dimensions }
    const uploadJobs = collectUploadJobs(spec, repoRoot, onlyFilter, sync, existingHashes);
    if (uploadJobs.length > 0) {
      currentStep = "uploads";
      const toUpload = [];
      for (const job of uploadJobs) {
        if (job.unchanged) {
          uploadResults.set(`${job.posix}::${job.targetDir}`, {
            path: job.cachedFoundryPath,
            dimensions: null
          });
          skippedUploads.push(job.posix);
        } else {
          toUpload.push(job);
        }
      }
      await runWithConcurrency(toUpload, concurrency, async (job) => {
        const uploaded = await client.uploadFile(job.absPath, { targetDir: job.targetDir });
        uploadResults.set(`${job.posix}::${job.targetDir}`, uploaded);
        uploadedCount++;
        if (job.sha256) {
          fileHashes[job.posix] = { sha256: job.sha256, foundryPath: toPosixPath(uploaded.path) };
        }
      });
    }

    const getUploaded = (relPath, targetDir) => {
      if (!relPath) return null;
      return uploadResults.get(`${toPosixPath(relPath)}::${targetDir}`) ?? null;
    };

    // 4. Create or Update Scenes (pass target sceneDims directly to scenes.create)
    for (const s of spec.scenes) {
      const ex = sync ? findExistingScene(existingManifest, spec, s) : null;
      if (ex?.id) {
        sceneMetaByKey.set(s.key, {
          key: s.key,
          id: ex.id,
          name: s.name,
          role: s.role ?? ex.role ?? "surface",
          tier: s.tier ?? ex.tier ?? "M",
          planet: s.planet ?? ex.planet ?? "",
          deckNumber: s.deckNumber ?? ex.deckNumber ?? null,
          folderPath: s.folderPath,
          localMapPath: s.localMapPath ? toPosixPath(s.localMapPath) : "",
          foundryMapPath: toPosixPath(ex.foundryMapPath ?? ""),
          compendiumSceneUuid: ex.compendiumSceneUuid ?? s.compendiumUuid ?? "",
          sceneWidth: s.sceneDims?.width ?? ex.sceneWidth ?? null,
          sceneHeight: s.sceneDims?.height ?? ex.sceneHeight ?? null,
          gridSize: s.gridSize,
          startAreaNormalized: s.startArea ? { x: s.startArea.x, y: s.startArea.y } : (ex.startAreaNormalized ?? null),
          walls: ex.walls ?? 0,
          lights: ex.lights ?? 0,
          notes: ex.notes ?? 0,
          tokens: ex.tokens ?? 0,
          sounds: ex.sounds ?? 0
        });
      }
    }

    if (shouldRunStage(onlyFilter, "scenes")) {
      currentStep = "scenes";
      for (const s of spec.scenes) {
        if (!shouldRunScene(onlyFilter, s.key)) continue;
        const uploaded = getUploaded(s.localMapPath, s.uploadDir);
        const existingScene = sync ? findExistingScene(existingManifest, spec, s) : null;

        const isSpaceRole = ["system", "orbit", "sector-chart"].includes(s.role);
        const spaceScale = s.role === "sector-chart" ? "sector" : s.role === "system" ? "system" : "orbit";
        const spaceVisionConfig = isSpaceRole
          ? {
              enabled: s.spaceVision?.enabled !== false,
              scale: s.spaceVision?.scale ?? spaceScale,
              interference: s.spaceVision?.interference ?? 1,
              starmapUnlocked: s.spaceVision?.starmapUnlocked ?? false,
              starmapOverlaySrc:
                s.role === "sector-chart"
                  ? (s.spaceVision?.starmapOverlaySrc ?? uploaded?.path ?? null)
                  : (s.spaceVision?.starmapOverlaySrc ?? null)
            }
          : null;
        const sectorFogOpts =
          s.role === "sector-chart" && spaceVisionConfig?.enabled
            ? {
                fogOverlay: spaceVisionConfig.starmapUnlocked ? spaceVisionConfig.starmapOverlaySrc : null,
                fogUnexploredColor: spaceVisionConfig.starmapUnlocked ? "#c8dff2" : "#050811",
                fogExploredColor: spaceVisionConfig.starmapUnlocked ? "#e2effa" : "#a8c2dc"
              }
            : isSpaceRole && spaceVisionConfig?.enabled
              ? {
                  fogUnexploredColor: "#050811",
                  fogExploredColor: "#a8c2dc"
                }
              : {};

        if (existingScene?.id) {
          const updates =
            s.mode === "import"
              ? {
                  name: s.name,
                  navigation: Boolean(s.navigation),
                  ...(s.updates ?? {})
                }
              : {
                  name: s.name,
                  ...(uploaded?.path ? { "background.src": uploaded.path } : {}),
                  ...(s.sceneDims?.width ? { width: s.sceneDims.width } : uploaded?.dimensions?.width ? { width: uploaded.dimensions.width } : {}),
                  ...(s.sceneDims?.height ? { height: s.sceneDims.height } : uploaded?.dimensions?.height ? { height: uploaded.dimensions.height } : {}),
                  ...(s.gridSize !== undefined ? { "grid.size": s.gridSize } : {}),
                  ...(s.gridType !== undefined ? { "grid.type": s.gridType } : {}),
                  ...(s.gridDistance !== undefined ? { "grid.distance": s.gridDistance } : {}),
                  ...(s.gridUnits !== undefined ? { "grid.units": s.gridUnits } : {}),
                  ...(s.padding !== undefined ? { padding: s.padding } : {}),
                  navigation: Boolean(s.navigation),
                  ...(s.tokenVision !== undefined ? { tokenVision: s.tokenVision } : {}),
                  ...(s.fogExploration !== undefined ? { fogExploration: s.fogExploration } : {}),
                  ...(s.darkness !== undefined ? { "environment.darknessLevel": s.darkness } : {}),
                  ...(s.globalLight !== undefined ? { "environment.globalLight.enabled": s.globalLight, "environment.globalLight.bright": s.globalLight } : {}),
                  ...(spaceVisionConfig ? { spaceVision: spaceVisionConfig } : {}),
                  ...(s.initial && typeof s.initial === "object" ? { initial: s.initial } : {}),
                  ...(s.arrivalBanner !== undefined ? { arrivalBanner: s.arrivalBanner } : {}),
                  ...sectorFogOpts,
                  weather: s.weather ?? "",
                  ...(s.updates ?? {})
                };
          await client.request("scenes.update", {
            sceneId: existingScene.id,
            folderPath: s.folderPath,
            updates
          });
          resolved.scene.set(s.key, { id: existingScene.id, name: s.name, uuid: `Scene.${existingScene.id}` });
          const prevMeta = sceneMetaByKey.get(s.key) ?? {};
          sceneMetaByKey.set(s.key, {
            ...prevMeta,
            key: s.key,
            id: existingScene.id,
            name: s.name,
            role: s.role ?? prevMeta.role ?? "surface",
            tier: s.tier ?? prevMeta.tier ?? "M",
            planet: s.planet ?? prevMeta.planet ?? "",
            deckNumber: s.deckNumber ?? prevMeta.deckNumber ?? null,
            folderPath: s.folderPath,
            localMapPath: s.localMapPath ? toPosixPath(s.localMapPath) : "",
            foundryMapPath: toPosixPath(uploaded?.path ?? existingScene.foundryMapPath ?? ""),
            compendiumSceneUuid: prevMeta.compendiumSceneUuid ?? s.compendiumUuid ?? "",
            sceneWidth: s.sceneDims?.width ?? uploaded?.dimensions?.width ?? prevMeta.sceneWidth ?? null,
            sceneHeight: s.sceneDims?.height ?? uploaded?.dimensions?.height ?? prevMeta.sceneHeight ?? null,
            gridSize: s.gridSize,
            startAreaNormalized: s.startArea ? { x: s.startArea.x, y: s.startArea.y } : (prevMeta.startAreaNormalized ?? null)
          });
        } else if (s.mode === "import") {
          const imported = await client.request("compendiums.import", {
            uuid: s.compendiumUuid,
            folderPath: s.folderPath,
            batch: spec.batch,
            source: spec.source
          });
          const sceneId = imported?.id;
          if (!sceneId) throw new Error(`compendiums.import returned no id for scene "${s.name}".`);
          const sceneUpdates = {
            name: s.name,
            navigation: Boolean(s.navigation),
            ...(s.updates ?? {})
          };
          await client.request("scenes.update", { sceneId, updates: sceneUpdates });
          resolved.scene.set(s.key, { id: sceneId, name: s.name, uuid: `Scene.${sceneId}` });
          createdIds.scenes.push(sceneId);
          sceneMetaByKey.set(s.key, {
            key: s.key,
            id: sceneId,
            name: s.name,
            role: s.role ?? "ship-deck",
            tier: s.tier ?? "M",
            planet: s.planet ?? "",
            deckNumber: s.deckNumber ?? null,
            folderPath: s.folderPath,
            localMapPath: s.localMapPath ? toPosixPath(s.localMapPath) : "",
            foundryMapPath: "",
            compendiumSceneUuid: s.compendiumUuid,
            sceneWidth: s.sceneDims?.width ?? null,
            sceneHeight: s.sceneDims?.height ?? null,
            gridSize: s.gridSize,
            startAreaNormalized: s.startArea ? { x: s.startArea.x, y: s.startArea.y } : null,
            walls: 0,
            lights: 0,
            notes: 0,
            tokens: 0,
            sounds: 0
          });
        } else {
          const created = await client.request("scenes.create", {
            name: s.name,
            background: uploaded.path,
            width: s.sceneDims?.width ?? uploaded.dimensions?.width,
            height: s.sceneDims?.height ?? uploaded.dimensions?.height,
            gridSize: s.gridSize,
            ...(s.gridType !== undefined ? { gridType: s.gridType } : {}),
            ...(s.gridDistance !== undefined ? { gridDistance: s.gridDistance } : {}),
            ...(s.gridUnits !== undefined ? { gridUnits: s.gridUnits } : {}),
            padding: s.padding,
            navigation: Boolean(s.navigation),
            ...(s.tokenVision !== undefined ? { tokenVision: s.tokenVision } : {}),
            ...(s.fogExploration !== undefined ? { fogExploration: s.fogExploration } : {}),
            ...(spaceVisionConfig ? { spaceVision: spaceVisionConfig } : {}),
            ...sectorFogOpts,
            ...(s.darkness !== undefined ? { darkness: s.darkness } : {}),
            ...(s.globalLight !== undefined ? { globalLight: s.globalLight } : {}),
            ...(s.initial && typeof s.initial === "object" ? { initial: s.initial } : {}),
            ...(s.arrivalBanner && typeof s.arrivalBanner === "object" ? { arrivalBanner: s.arrivalBanner } : {}),
            weather: s.weather ?? "",
            folderPath: s.folderPath,
            batch: spec.batch,
            source: spec.source
          });

          const sceneId = created?.id ?? created?.scene?.id;
          if (!sceneId) throw new Error(`scenes.create returned no id for "${s.name}".`);

          const sceneUpdates = { ...(s.updates ?? {}) };
          if (Object.keys(sceneUpdates).length > 0) {
            await client.request("scenes.update", { sceneId, updates: sceneUpdates });
          }

          resolved.scene.set(s.key, { id: sceneId, name: s.name, uuid: `Scene.${sceneId}` });
          createdIds.scenes.push(sceneId);
          sceneMetaByKey.set(s.key, {
            key: s.key,
            id: sceneId,
            name: s.name,
            role: s.role ?? "surface",
            tier: s.tier ?? "M",
            planet: s.planet ?? "",
            deckNumber: s.deckNumber ?? null,
            folderPath: s.folderPath,
            localMapPath: toPosixPath(s.localMapPath),
            foundryMapPath: toPosixPath(uploaded.path),
            sceneWidth: s.sceneDims?.width ?? uploaded.dimensions?.width ?? null,
            sceneHeight: s.sceneDims?.height ?? uploaded.dimensions?.height ?? null,
            gridSize: s.gridSize,
            startAreaNormalized: s.startArea ? { x: s.startArea.x, y: s.startArea.y } : null,
            walls: 0,
            lights: 0,
            notes: 0,
            tokens: 0,
            sounds: 0
          });
        }
      }
    }

    // Optional Sector GM Secret-Star Overlay upload result
    let uploadedGmChartPath = "";
    if (spec.kind === "sector" && spec.sectorMeta?.gmChartLocalPath) {
      const upGm = getUploaded(
        spec.sectorMeta.gmChartLocalPath,
        `assets/foundry-mayo-mcp/maps/sectors/${spec.slug}`
      );
      if (upGm?.path) uploadedGmChartPath = toPosixPath(upGm.path);
    }

    // 5. Seed Loot Items (before actors so $loot.* resolves)
    // Two-pass order: register all "existing" UUIDs first, allow forward @REF[loot:*] in Pass 1,
    // and re-upsert items with forward refs in Pass 2 once every custom loot item has a UUID.
    if (shouldRunStage(onlyFilter, "loot")) {
      currentStep = "loot";
      for (const item of spec.loot) {
        if (item.mode !== "existing") continue;
        resolved.loot.set(item.key, { id: null, name: item.name, uuid: item.uuid });
        upsertBuildStateEntry(
          buildState.loot,
          (ex) => ex.key === item.key,
          { key: item.key, name: item.name, mode: "existing", uuid: item.uuid }
        );
      }
      const forwardLootItems = [];
      for (const item of spec.loot) {
        if (item.mode === "existing") continue;
        const hasForwardLootRef =
          extractRefs(item.description ?? "").some((r) => r.kind === "loot" && !resolved.loot.has(r.key)) ||
          extractRefs(item.action?.description ?? "").some((r) => r.kind === "loot" && !resolved.loot.has(r.key));
        const allowForwardLoot = hasForwardLootRef ? new Set(["loot"]) : null;
        const descHtml = item.description ? renderHtmlWithRefs(item.description, resolved, allowForwardLoot) : "";
        let preparedAction;
        if (item.action) {
          preparedAction = {
            ...item.action,
            descriptionHtml: item.action.description
              ? renderHtmlWithRefs(item.action.description, resolved, allowForwardLoot)
              : descHtml
          };
        }
        const payloadBase = {
          packId: item.packId,
          name: item.name,
          type: item.type || "loot",
          ...(item.img ? { img: item.img } : {}),
          ...(item.folderPath ? { folderPath: item.folderPath } : {}),
          ...(item.folderColor ? { folderColor: item.folderColor } : {}),
          ...(item.quantity !== undefined ? { quantity: item.quantity } : {}),
          ...(item.weight !== null && item.weight !== undefined ? { weight: item.weight } : {}),
          ...(item.price !== null && item.price !== undefined ? { price: item.price } : {}),
          ...(item.rarity !== undefined ? { rarity: item.rarity } : {}),
          ...(item.subtype ? { subtype: item.subtype } : {}),
          ...(item.properties?.length ? { properties: item.properties } : {}),
          ...(item.uses ? { uses: item.uses } : {}),
          ...(item.system ? { system: item.system } : {}),
          batch: spec.batch,
          source: spec.source
        };
        const res = await client.request("compendiums.upsert_item", {
          ...payloadBase,
          descriptionHtml: descHtml,
          ...(preparedAction ? { action: preparedAction } : {}),
          overwrite: item.overwrite
        });
        if (hasForwardLootRef) {
          forwardLootItems.push({ item, payloadBase });
        }
        const uuid = res?.uuid ?? `Compendium.${item.packId}.Item.${res?.id}`;
        resolved.loot.set(item.key, { id: res?.id ?? null, name: item.name, uuid });
        createdIds.loot.push(uuid);
        upsertBuildStateEntry(
          buildState.loot,
          (ex) => ex.key === item.key,
          { key: item.key, id: res?.id ?? null, name: item.name, mode: "upsert", uuid, packId: item.packId }
        );
        compCacheUpdates.push({
          packId: item.packId,
          id: res?.id ?? uuid.split(".").pop(),
          uuid,
          name: item.name,
          type: item.type || "loot",
          cr: null,
          folder: item.folderPath || null
        });
      }
      // Pass 2: resolve forward @REF[loot:*] descriptions now that every loot UUID exists
      for (const { item, payloadBase } of forwardLootItems) {
        const descHtml = item.description ? renderHtmlWithRefs(item.description, resolved) : "";
        let preparedAction;
        if (item.action) {
          preparedAction = {
            ...item.action,
            descriptionHtml: item.action.description
              ? renderHtmlWithRefs(item.action.description, resolved)
              : descHtml
          };
        }
        await client.request("compendiums.upsert_item", {
          ...payloadBase,
          descriptionHtml: descHtml,
          ...(preparedAction ? { action: preparedAction } : {}),
          overwrite: true
        });
      }
    }

    // 6. Seed Actors (import Category 1/4, create/update Category 2/3, archive Category 3)
    if (shouldRunStage(onlyFilter, "actors")) {
      currentStep = "actors";
      let existingActors = [];
      if (spec.actors.some((a) => a.mode === "import" && a.reuseExistingInWorld)) {
        const listRes = await client.request("actors.list", { limit: 2000 });
        existingActors = Array.isArray(listRes) ? listRes : (listRes?.actors ?? []);
      }

      const forwardActorBios = [];
      for (const a of spec.actors) {
        const existingManifestActor = sync ? findExistingActor(existingManifest, a) : null;
        if (a.mode === "import") {
          let actorId = existingManifestActor?.id ?? null;
          if (!actorId) {
            const match = a.reuseExistingInWorld
              ? existingActors.find((ex) => ex.name?.toLowerCase() === a.name.toLowerCase())
              : null;
            if (match) {
              actorId = match.id;
            } else {
              const imported = await client.request("compendiums.import", {
                uuid: a.uuid,
                folderPath: a.folderPath,
                batch: spec.batch,
                source: spec.source
              });
              actorId = imported?.id;
              if (!actorId) throw new Error(`compendiums.import returned no id for "${a.name}".`);
              createdIds.actors.push(actorId);
              existingActors.push({ id: actorId, name: a.name });
            }
          }
          resolved.actor.set(a.key, { id: actorId, name: a.name, uuid: `Actor.${actorId}` });
          upsertBuildStateEntry(
            buildState.actors,
            (ex) => (ex.key && ex.key === a.key) || ex.name?.toLowerCase() === a.name.toLowerCase(),
            {
              key: a.key,
              id: actorId,
              name: a.name,
              mode: "reused",
              folderPath: a.folderPath,
              compendiumUuid: a.uuid,
              localPortraitPath: "",
              localTokenPath: ""
            }
          );
        } else {
          const upPortrait = getUploaded(a.portraitLocalPath, a.uploadPortraitDir);
          const upToken = getUploaded(a.tokenLocalPath, a.uploadTokenDir);
          const portraitPath = upPortrait?.path ?? a.img ?? undefined;
          const tokenPath = upToken?.path ?? undefined;

          const protoBase = a.prototypeToken ? { ...a.prototypeToken } : {};
          const protoToken = {
            ...protoBase,
            ...(a.disposition !== undefined ? { disposition: a.disposition } : {}),
            texture: {
              ...(protoBase.texture ?? {}),
              ...(tokenPath || portraitPath ? { src: tokenPath || portraitPath } : {})
            }
          };

          const rawBio = a.shorthand?.biography ?? "";
          const hasForwardActorRef = extractRefs(rawBio).some(
            (r) => r.kind === "actor" && !resolved.actor.has(r.key)
          );
          const allowForwardActor = hasForwardActorRef ? new Set(["actor"]) : null;

          const normalizedShorthand = a.shorthand
            ? {
                ...a.shorthand,
                ...(a.shorthand.biography
                  ? { biography: renderHtmlWithRefs(a.shorthand.biography, resolved, allowForwardActor) }
                  : {})
              }
            : undefined;

          const normalizedActions = a.actions.map((act) => ({
            ...act,
            ...(act.description
              ? { descriptionHtml: renderHtmlWithRefs(act.description, resolved) }
              : {})
          }));

          const resolvedItemUuids = a.compendiumItemUuids.map((u) => resolveDollarRef(u, resolved));

          let actorId;
          if (sync && existingManifestActor?.id) {
            await client.request("actors.update", {
              actorId: existingManifestActor.id,
              name: a.name,
              ...(portraitPath ? { img: portraitPath } : {}),
              folderPath: a.folderPath,
              ...(normalizedShorthand ? { shorthand: normalizedShorthand } : {}),
              ...(a.system ? { system: a.system } : {}),
              prototypeToken: protoToken,
              replaceItems: true,
              actions: normalizedActions,
              compendiumItemUuids: resolvedItemUuids,
              items: a.items
            });
            actorId = existingManifestActor.id;
          } else {
            const created = await client.request("actors.create", {
              name: a.name,
              type: a.type || "npc",
              ...(portraitPath ? { img: portraitPath } : {}),
              folderPath: a.folderPath,
              ...(normalizedShorthand ? { shorthand: normalizedShorthand } : {}),
              ...(a.system ? { system: a.system } : {}),
              prototypeToken: protoToken,
              ...(normalizedActions.length > 0 ? { actions: normalizedActions } : {}),
              ...(resolvedItemUuids.length > 0 ? { compendiumItemUuids: resolvedItemUuids } : {}),
              ...(a.items.length > 0 ? { items: a.items } : {}),
              batch: spec.batch,
              source: spec.source
            });
            actorId = created?.id ?? created?.actor?.id;
            if (!actorId) throw new Error(`actors.create returned no id for "${a.name}".`);
            createdIds.actors.push(actorId);
          }

          let archivedUuid = existingManifestActor?.compendiumUuid ?? "";
          if (a.archive?.enabled) {
            const archPack = a.archive.packId || "world.darkmatter-generated";
            const archName = a.archive.genericName || a.name;
            const archFolder = a.archive.folderPath || "Reusable Archetypes";
            const archRes = await client.request("compendiums.upsert_actor", {
              packId: archPack,
              name: archName,
              type: a.type || "npc",
              ...(portraitPath ? { img: portraitPath } : {}),
              folderPath: archFolder,
              folderColor: a.archive.folderColor || "#0f766e",
              ...(normalizedShorthand ? { shorthand: normalizedShorthand } : {}),
              ...(a.system ? { system: a.system } : {}),
              prototypeToken: protoToken,
              ...(normalizedActions.length > 0 ? { actions: normalizedActions } : {}),
              ...(resolvedItemUuids.length > 0 ? { compendiumItemUuids: resolvedItemUuids } : {}),
              ...(a.items.length > 0 ? { items: a.items } : {}),
              overwrite: true,
              batch: spec.batch,
              source: "create-actor-reusable"
            });
            archivedUuid = archRes?.uuid ?? "";
            if (archivedUuid) {
              compCacheUpdates.push({
                packId: archPack,
                id: archRes?.id ?? archivedUuid.split(".").pop(),
                uuid: archivedUuid,
                name: archName,
                type: a.type || "npc",
                cr: a.cr ?? a.shorthand?.cr ?? null,
                folder: archFolder
              });
            }
          }

          if (hasForwardActorRef) {
            forwardActorBios.push({
              actorKey: a.key,
              actorId,
              biography: rawBio,
              archive: a.archive,
              baseArchivePayload: {
                packId: a.archive?.packId || "world.darkmatter-generated",
                name: a.archive?.genericName || a.name,
                type: a.type || "npc",
                ...(portraitPath ? { img: portraitPath } : {}),
                folderPath: a.archive?.folderPath || "Reusable Archetypes",
                folderColor: a.archive?.folderColor || "#0f766e",
                shorthand: a.shorthand ? { ...a.shorthand } : undefined,
                ...(a.system ? { system: a.system } : {}),
                prototypeToken: protoToken,
                ...(normalizedActions.length > 0 ? { actions: normalizedActions } : {}),
                ...(resolvedItemUuids.length > 0 ? { compendiumItemUuids: resolvedItemUuids } : {}),
                ...(a.items.length > 0 ? { items: a.items } : {}),
                overwrite: true,
                batch: spec.batch,
                source: "create-actor-reusable"
              }
            });
          }

          resolved.actor.set(a.key, { id: actorId, name: a.name, uuid: `Actor.${actorId}` });
          upsertBuildStateEntry(
            buildState.actors,
            (ex) => (ex.key && ex.key === a.key) || ex.name?.toLowerCase() === a.name.toLowerCase(),
            {
              key: a.key,
              id: actorId,
              name: a.name,
              mode: a.archive?.enabled ? "custom-archived" : "custom",
              folderPath: a.folderPath,
              compendiumUuid: archivedUuid,
              localPortraitPath: toPosixPath(a.portraitLocalPath ?? ""),
              localTokenPath: toPosixPath(a.tokenLocalPath ?? "")
            }
          );
        }
      }

      // 2nd pass: resolve forward @REF[actor:...] links inside actor biographies
      for (const item of forwardActorBios) {
        const resolvedBio = renderHtmlWithRefs(item.biography, resolved);
        await client.request("actors.update", {
          actorId: item.actorId,
          shorthand: { biography: resolvedBio }
        });
        if (item.archive?.enabled) {
          await client.request("compendiums.upsert_actor", {
            ...item.baseArchivePayload,
            shorthand: {
              ...(item.baseArchivePayload.shorthand ?? {}),
              biography: resolvedBio
            }
          });
        }
      }
    }

    // 7. Seed RollTables (scenes, actors, loot all resolved)
    if (shouldRunStage(onlyFilter, "rollTables")) {
      currentStep = "rollTables";
      for (let ri = 0; ri < spec.rollTables.length; ri++) {
        const rt = spec.rollTables[ri];
        const existingRt = sync ? findExistingRollTable(existingManifest, rt, ri) : null;
        const preparedResults = rt.results.map((r) => {
          const rawText = r.description ?? r.text;
          return {
            ...r,
            ...(rawText ? { description: renderHtmlWithRefs(rawText, resolved) } : {}),
            ...(r.documentUuid ? { documentUuid: resolveDollarRef(r.documentUuid, resolved) } : {})
          };
        });
        const res = await client.request("rolltables.manage", {
          operation: "createOrUpdate",
          ...(existingRt?.id ? { tableId: existingRt.id } : {}),
          name: rt.name,
          ...(rt.description ? { description: renderHtmlWithRefs(rt.description, resolved) } : {}),
          ...(rt.formula ? { formula: rt.formula } : {}),
          ...(rt.replacement !== undefined ? { replacement: rt.replacement } : {}),
          ...(rt.displayRoll !== undefined ? { displayRoll: rt.displayRoll } : {}),
          gmOnly: rt.gmOnly !== false,
          ...(rt.img ? { img: rt.img } : {}),
          folderPath: rt.folderPath,
          results: preparedResults,
          batch: spec.batch,
          source: spec.source
        });
        const tid = res?.table?.id ?? res?.id;
        const tuuid = res?.table?.uuid ?? res?.uuid ?? `RollTable.${tid}`;
        if (!tid) throw new Error(`rolltables.manage returned no id for "${rt.name}".`);
        resolved.table.set(rt.key, { id: tid, name: rt.name, uuid: tuuid });
        createdIds.rollTables.push(tid);
        upsertBuildStateEntry(
          buildState.rollTables,
          (ex) => (ex.key && ex.key === rt.key) || ex.name?.toLowerCase() === rt.name.toLowerCase(),
          { id: tid, key: rt.key, name: rt.name, uuid: tuuid, folderPath: rt.folderPath }
        );
      }
    }

    // 8. Create or Update Journals (2nd-pass upsert for any @REF[journal:...] forward refs)
    if (shouldRunStage(onlyFilter, "journals")) {
      currentStep = "journals";
      const forwardJournalPages = [];
      for (const j of spec.journals) {
        if (!shouldRunJournal(onlyFilter, j.key)) continue;
        const allowForward = new Set(["journal"]);
        const firstScene = spec.scenes[0];
        const primaryLocalKey = firstScene?.localMapPath ? toPosixPath(firstScene.localMapPath) : "";
        const primaryChartPath =
          (firstScene ? sceneMetaByKey.get(firstScene.key)?.foundryMapPath : "") ||
          (primaryLocalKey ? (fileHashes[primaryLocalKey]?.foundryPath ?? "") : "") ||
          "";
        const gmLocalKey = spec.sectorMeta?.gmChartLocalPath ? toPosixPath(spec.sectorMeta.gmChartLocalPath) : "";
        const effectiveGmChartPath =
          uploadedGmChartPath ||
          (gmLocalKey ? (fileHashes[gmLocalKey]?.foundryPath ?? "") : "") ||
          "";
        const preparedPages = j.pages.map((p) => {
          const hasJournalRef = extractRefs(p.content ?? "").some((r) => r.kind === "journal");
          if (hasJournalRef) forwardJournalPages.push({ journalKey: j.key, page: p });
          let src = p.src;
          if (src === "$primaryChart" && primaryChartPath) src = primaryChartPath;
          else if (src === "$gmChart" && effectiveGmChartPath) src = effectiveGmChartPath;
          return {
            name: p.name,
            type: p.type ?? "text",
            contentHtml: p.content ? renderHtmlWithRefs(p.content, resolved, allowForward) : "",
            ...(src ? { src } : {}),
            ...(p.caption ? { caption: p.caption } : {}),
            ...(p.sort !== undefined ? { sort: p.sort } : {}),
            ...(p.ownership !== undefined ? { ownership: p.ownership } : {}),
            ...(p.gmOnly !== undefined ? { gmOnly: p.gmOnly } : {})
          };
        });

        const existingJ = sync ? findExistingJournal(existingManifest, j) : null;
        if (existingJ?.id) {
          for (const p of preparedPages) {
            await client.request("journals.upsert_page", {
              journalId: existingJ.id,
              pageName: p.name,
              type: p.type,
              ...(p.type === "image" || p.type === "video" || p.type === "pdf"
                ? { src: p.src, ...(p.caption ? { caption: p.caption } : {}) }
                : { contentHtml: p.contentHtml }),
              ...(p.sort !== undefined ? { sort: p.sort } : {}),
              ...(p.ownership !== undefined ? { ownership: p.ownership } : {}),
              ...(p.gmOnly !== undefined ? { gmOnly: p.gmOnly } : {})
            });
          }
          const desiredOwnership = j.ownership ?? { default: j.gmOnly === false ? 2 : 0 };
          try {
            await client.request("journals.update", {
              journalId: existingJ.id,
              ownership: desiredOwnership
            });
          } catch (err) {
            const msg = String(err?.message ?? err);
            if (!/unknown method|unsupported|not implemented|no handler/i.test(msg)) {
              throw err;
            }
          }
          resolved.journal.set(j.key, { id: existingJ.id, name: j.name, uuid: `JournalEntry.${existingJ.id}` });
          upsertBuildStateEntry(
            buildState.journals,
            (ex) => (ex.key && ex.key === j.key) || ex.name?.toLowerCase() === j.name.toLowerCase(),
            {
              key: j.key,
              id: existingJ.id,
              name: j.name,
              role: j.role ?? "lore",
              folderPath: j.folderPath,
              gmOnly: j.gmOnly !== false
            }
          );
        } else {
          const ownership = j.ownership ?? (j.gmOnly === false ? { default: 2 } : undefined);
          const res = await client.request("journals.create", {
            name: j.name,
            folderPath: j.folderPath,
            pages: preparedPages,
            ...(ownership ? { ownership } : {}),
            batch: spec.batch,
            source: spec.source
          });
          const jid = res?.id ?? res?.journal?.id;
          if (!jid) throw new Error(`journals.create returned no id for "${j.name}".`);
          resolved.journal.set(j.key, { id: jid, name: j.name, uuid: `JournalEntry.${jid}` });
          createdIds.journals.push(jid);
          upsertBuildStateEntry(
            buildState.journals,
            (ex) => (ex.key && ex.key === j.key) || ex.name?.toLowerCase() === j.name.toLowerCase(),
            {
              key: j.key,
              id: jid,
              name: j.name,
              role: j.role ?? "lore",
              folderPath: j.folderPath,
              gmOnly: j.gmOnly !== false
            }
          );
        }
      }
      for (const item of forwardJournalPages) {
        const jEntry = resolved.journal.get(item.journalKey);
        if (!jEntry?.id) continue;
        await client.request("journals.upsert_page", {
          journalId: jEntry.id,
          pageName: item.page.name,
          contentHtml: renderHtmlWithRefs(item.page.content, resolved)
        });
      }
    }

    // 9. Per-scene geometry, lights, tokens, notes & sounds (bounded concurrency)
    if (shouldRunStage(onlyFilter, "scene-detail")) {
      currentStep = "scene-detail";
      const targetScenes = spec.scenes.filter((s) => shouldRunScene(onlyFilter, s.key) && sceneMetaByKey.has(s.key));
      await runWithConcurrency(targetScenes, concurrency, async (s) => {
        const meta = sceneMetaByKey.get(s.key);
        const sceneId = meta.id;
        const isExistingScene = Boolean(sync && findExistingScene(existingManifest, spec, s)?.id);
        const doWalls = shouldRunSceneDetailSubstep(onlyFilter, "walls");
        const doLights = shouldRunSceneDetailSubstep(onlyFilter, "lights");
        const doTokens = shouldRunSceneDetailSubstep(onlyFilter, "tokens");
        const doNotes = shouldRunSceneDetailSubstep(onlyFilter, "notes");
        const doSounds = shouldRunSceneDetailSubstep(onlyFilter, "sounds");
        const doRegions = shouldRunSceneDetailSubstep(onlyFilter, "regions");
        const doCues = shouldRunSceneDetailSubstep(onlyFilter, "cues");

        // In sync mode on an existing scene, do one shared walls_lights list lookup first
        const wl =
          isExistingScene && (doWalls || doLights)
            ? await client.request("scenes.walls_lights", { sceneId, operation: "list" })
            : null;

        const isImportedExisting = s.mode === "import" && isExistingScene;
        const runWalls = async () => {
          if (!doWalls) return;
          const hasWalls = s.polylines.length > 0 || s.walls.length > 0;
          if (isImportedExisting && !hasWalls) return;
          if (isExistingScene && Array.isArray(wl?.walls) && wl.walls.length > 0) {
            await client.request("scenes.walls_lights", {
              sceneId,
              operation: "deleteWalls",
              ids: wl.walls.map((w) => w.id)
            });
          }
          if (hasWalls) {
            const wallRes = await client.request("scenes.walls_lights", {
              sceneId,
              operation: "addWalls",
              coordMode: "normalized",
              ...(s.polylines.length > 0 ? { polylines: s.polylines } : {}),
              ...(s.walls.length > 0 ? { walls: s.walls } : {})
            });
            meta.walls = wallRes?.createdCount ?? wallRes?.count ?? s.polylines.length + s.walls.length;
          } else if (isExistingScene) {
            meta.walls = 0;
          }
        };

        const runLights = async () => {
          if (!doLights) return;
          if (isImportedExisting && s.lights.length === 0) return;
          if (isExistingScene && Array.isArray(wl?.lights) && wl.lights.length > 0) {
            await client.request("scenes.walls_lights", {
              sceneId,
              operation: "deleteLights",
              ids: wl.lights.map((l) => l.id)
            });
          }
          if (s.lights.length > 0) {
            const isOutdoorGlobal = s.globalLight === true;
            const expandedLights = s.lights.map((l) => {
              const base =
                (l.preset && LIGHT_PRESET_SPECS[l.preset]) ||
                { bright: 14, dim: 28, color: null, alpha: 0.16, attenuation: 0.65, luminosity: 0.35 };
              const bright =
                l.bright !== undefined
                  ? l.bright
                  : isOutdoorGlobal
                    ? Math.round(base.bright * 0.7)
                    : base.bright;
              const dim =
                l.dim !== undefined
                  ? l.dim
                  : isOutdoorGlobal
                    ? Math.round(base.dim * 0.75)
                    : base.dim;
              const alpha =
                l.alpha !== undefined
                  ? l.alpha
                  : isOutdoorGlobal
                    ? Math.min(0.12, +(base.alpha * 0.65).toFixed(2))
                    : base.alpha;
              return {
                ...l,
                bright,
                dim,
                color: l.color !== undefined ? l.color : base.color,
                alpha,
                attenuation: l.attenuation ?? base.attenuation ?? 0.65,
                luminosity: l.luminosity ?? base.luminosity ?? 0.35
              };
            });
            const lightRes = await client.request("scenes.walls_lights", {
              sceneId,
              operation: "addLights",
              coordMode: "normalized",
              lights: expandedLights
            });
            meta.lights = lightRes?.createdCount ?? lightRes?.count ?? s.lights.length;
          } else if (isExistingScene) {
            meta.lights = 0;
          }
        };

        const runTokens = async () => {
          if (!doTokens) return;
          if (isExistingScene) {
            const tl = await client.request("tokens.list", { sceneId });
            const existingToks = Array.isArray(tl) ? tl : (tl?.tokens ?? []);
            if (existingToks.length > 0) {
              await client.request("tokens.delete", {
                sceneId,
                tokenIds: existingToks.map((t) => t.id)
              });
            }
          }
          if (s.tokens.length > 0) {
            const preparedTokens = s.tokens.map((t) => {
              const resolvedActor = t.actorKey ? resolved.actor.get(t.actorKey) : null;
              return {
                ...(resolvedActor ? { actorId: resolvedActor.id } : {}),
                ...(!resolvedActor && t.actorId ? { actorId: t.actorId } : {}),
                ...(!resolvedActor && t.actorName ? { actorName: t.actorName } : {}),
                ...(t.name ? { name: t.name } : {}),
                x: t.x,
                y: t.y,
                coordMode: t.coordMode ?? "normalized",
                ...(t.hidden !== undefined ? { hidden: t.hidden } : {}),
                ...(t.disposition !== undefined ? { disposition: t.disposition } : {}),
                ...(t.elevation !== undefined ? { elevation: t.elevation } : {}),
                ...(t.rotation !== undefined ? { rotation: t.rotation } : {}),
                ...(t.cueTag ? { cueTag: t.cueTag } : {})
              };
            });
            const tokRes = await client.request("tokens.place", {
              sceneId,
              coordMode: "normalized",
              tokens: preparedTokens
            });
            const placedList = tokRes?.tokens ?? tokRes?.created ?? [];
            meta.tokens = placedList.length || preparedTokens.length;
            for (let i = 0; i < s.tokens.length; i++) {
              const u = s.tokens[i].updates;
              const tid = placedList[i]?.id;
              if (u && Object.keys(u).length > 0 && tid) {
                await client.request("tokens.update", { sceneId, tokenId: tid, updates: u });
              }
            }
          } else if (isExistingScene) {
            meta.tokens = 0;
          }
        };

        const runNotes = async () => {
          if (!doNotes) return;
          const hasSave = hasSaveBrief(s.save);
          if (isImportedExisting && s.notes.length === 0 && !hasSave) return;
          if (isExistingScene && !(isImportedExisting && s.notes.length === 0)) {
            const nl = await client.request("notes.list", { sceneId });
            const existingNotes = Array.isArray(nl) ? nl : (nl?.notes ?? []);
            if (existingNotes.length > 0) {
              await client.request("notes.delete", {
                sceneId,
                noteIds: existingNotes.map((n) => n.id)
              });
            }
          }
          let njId = null;
          let savePageId = null;
          if (s.notes.length > 0) {
            const preparedNotes = s.notes.map((n) => ({
              label: n.label,
              x: n.x,
              y: n.y,
              coordMode: n.coordMode ?? "normalized",
              ...(n.preset ? { preset: n.preset } : {}),
              ...(n.icon ? { icon: n.icon } : {}),
              ...(n.iconTint ? { iconTint: n.iconTint } : {}),
              ...(n.iconSize !== undefined ? { iconSize: n.iconSize } : {}),
              ...(n.fontSize !== undefined ? { fontSize: n.fontSize } : {}),
              ...(n.textColor ? { textColor: n.textColor } : {}),
              ...(n.global !== undefined ? { global: n.global } : {}),
              ...(n.description ? { contentHtml: renderHtmlWithRefs(n.description, resolved) } : {})
            }));
            const noteRes = await client.request("notes.place", {
              sceneId,
              journalName: s.notesJournalName,
              journalFolderPath: s.notesJournalFolderPath,
              coordMode: "normalized",
              defaultGlobal: Boolean(s.notesDefaultGlobal),
              ...(isExistingScene ? { replacePages: true } : {}),
              notes: preparedNotes,
              batch: spec.batch,
              source: spec.source
            });
            meta.notes = noteRes?.createdCount ?? noteRes?.notes?.length ?? preparedNotes.length;
            njId = noteRes?.journalId ?? noteRes?.journal?.id ?? null;
            if (njId) {
              upsertBuildStateEntry(
                buildState.journals,
                (ex) => ex.id === njId || ex.name === s.notesJournalName,
                {
                  id: njId,
                  name: s.notesJournalName,
                  role: "notes",
                  folderPath: s.notesJournalFolderPath,
                  gmOnly: true
                }
              );
            }
          } else if (isExistingScene && !isImportedExisting) {
            meta.notes = 0;
          }

          // Upsert top-sorted SAVE brief page AFTER notes.place (since replacePages: true wipes prior pages)
          if (hasSave) {
            const saveBriefHtml = renderHtmlWithRefs(renderSaveBriefMarkdown(s), resolved);
            if (njId) {
              const upRes = await client.request("journals.upsert_page", {
                journalId: njId,
                pageName: SAVE_BRIEF_PAGE_NAME,
                contentHtml: saveBriefHtml,
                sort: 0
              });
              savePageId = upRes?.pageId ?? null;
            } else {
              const existingNotesJ = sync
                ? findExistingJournal(existingManifest, { name: s.notesJournalName, role: "notes" })
                : null;
              if (existingNotesJ?.id) {
                const upRes = await client.request("journals.upsert_page", {
                  journalId: existingNotesJ.id,
                  pageName: SAVE_BRIEF_PAGE_NAME,
                  contentHtml: saveBriefHtml,
                  sort: 0
                });
                njId = existingNotesJ.id;
                savePageId = upRes?.pageId ?? null;
              } else {
                const jRes = await client.request("journals.create", {
                  name: s.notesJournalName,
                  folderPath: s.notesJournalFolderPath,
                  pages: [
                    {
                      name: SAVE_BRIEF_PAGE_NAME,
                      type: "text",
                      contentHtml: saveBriefHtml,
                      sort: 0
                    }
                  ],
                  batch: spec.batch,
                  source: spec.source
                });
                njId = jRes?.id ?? jRes?.journal?.id ?? null;
                savePageId = jRes?.pages?.[0]?.id ?? null;
                if (njId) createdIds.journals.push(njId);
              }
            }
            if (njId) {
              upsertBuildStateEntry(
                buildState.journals,
                (ex) => ex.id === njId || ex.name === s.notesJournalName,
                {
                  id: njId,
                  name: s.notesJournalName,
                  role: "notes",
                  folderPath: s.notesJournalFolderPath,
                  gmOnly: true
                }
              );
            }
          }

          if (njId && s.updates?.journal === undefined && s.updates?.journalId === undefined) {
            await client.request("scenes.update", {
              sceneId,
              updates: {
                journal: njId,
                journalEntryPage: savePageId ?? null
              }
            });
          }
        };

        const runSounds = async () => {
          if (!doSounds) return;
          if (isImportedExisting && s.sounds.length === 0) return;
          if (isExistingScene) {
            const sl = await client.request("scenes.sounds", { sceneId, operation: "list" });
            const existingSounds = Array.isArray(sl?.sounds) ? sl.sounds : [];
            if (existingSounds.length > 0) {
              await client.request("scenes.sounds", {
                sceneId,
                operation: "deleteSounds",
                ids: existingSounds.map((snd) => snd.id)
              });
            }
          }
          if (s.sounds.length > 0) {
            const sndRes = await client.request("scenes.sounds", {
              sceneId,
              operation: "addSounds",
              batch: spec.batch,
              source: spec.source,
              sounds: s.sounds.map((snd) => ({
                path: snd.path,
                x: snd.x,
                y: snd.y,
                coordMode: snd.coordMode ?? "normalized",
                ...(snd.radius !== undefined ? { radius: snd.radius } : {}),
                ...(snd.volume !== undefined ? { volume: snd.volume } : {}),
                ...(snd.walls !== undefined ? { walls: snd.walls } : {}),
                ...(snd.easing !== undefined ? { easing: snd.easing } : {}),
                ...(snd.repeat !== undefined ? { repeat: snd.repeat } : {}),
                ...(snd.hidden !== undefined ? { hidden: snd.hidden } : {}),
                ...(snd.darkness ? { darkness: snd.darkness } : {}),
                ...(snd.effects ? { effects: snd.effects } : {}),
                ...(snd.cueTag ? { cueTag: snd.cueTag } : {})
              }))
            });
            meta.sounds = sndRes?.createdCount ?? sndRes?.sounds?.length ?? s.sounds.length;
          } else if (isExistingScene) {
            meta.sounds = 0;
          }
        };

        const runRegions = async () => {
          if (!doRegions) return;
          const sceneRegions = Array.isArray(s.regions) ? s.regions : [];
          if (sceneRegions.length === 0 && !(meta.regions > 0) && !onlyFilter?.stages?.has("regions")) return;
          if (isImportedExisting && sceneRegions.length === 0) return;
          if (isExistingScene) {
            const rl = await client.request("regions.list", { sceneId });
            const staleIds = (rl?.regions ?? [])
              .filter((r) => Boolean(r.regionRole) && !r.transit)
              .map((r) => r.id);
            if (staleIds.length > 0) {
              await client.request("regions.delete", { sceneId, regionIds: staleIds });
            }
          }
          let createdRegions = 0;
          for (const reg of sceneRegions) {
            const preparedPreset = reg.preset
              ? {
                  ...reg.preset,
                  ...(reg.preset.gmWhisper ? { gmWhisper: renderHtmlWithRefs(reg.preset.gmWhisper, resolved) } : {}),
                  ...(reg.preset.playerText ? { playerText: renderHtmlWithRefs(reg.preset.playerText, resolved) } : {})
                }
              : undefined;
            await client.request("regions.create", {
              sceneId,
              name: reg.name,
              ...(reg.color ? { color: reg.color } : {}),
              visibility: reg.visibility ?? 0,
              shapes: reg.shapes,
              ...(preparedPreset ? { preset: preparedPreset } : {}),
              ...(reg.regionTag ? { regionTag: reg.regionTag } : {}),
              ...(reg.cueTag ? { cueTag: reg.cueTag } : {}),
              ...(Array.isArray(reg.behaviors) && reg.behaviors.length > 0 ? { behaviors: reg.behaviors } : {}),
              batch: spec.batch,
              source: spec.source
            });
            createdRegions += 1;
          }
          meta.regions = createdRegions;
        };

        const runCues = async () => {
          if (!doCues) return;
          const sceneCues = Array.isArray(s.cues) ? s.cues : [];
          if (sceneCues.length === 0) return;
          const preparedCues = sceneCues.map((c) => ({
            ...c,
            ...(c.gmWhisper ? { gmWhisper: renderHtmlWithRefs(c.gmWhisper, resolved) } : {}),
            ...(c.transmission
              ? {
                  transmission: {
                    ...c.transmission,
                    ...(c.transmission.body ? { bodyHtml: renderHtmlWithRefs(c.transmission.body, resolved) } : {})
                  }
                }
              : {})
          }));
          await client.request("cues.manage", {
            operation: "upsert",
            sceneId,
            replace: true,
            cues: preparedCues
          });
          meta.cues = preparedCues.length;
        };

        await Promise.all([runWalls(), runLights(), runTokens(), runNotes(), runSounds(), runRegions(), runCues()]);
      });
    }

    // 9b. Optional ship-interior deck archival to world.darkmatter-ship-interiors
    if (
      spec.kind === "ship-interior" &&
      spec.ship?.archiveDecks &&
      (spec.ship.archiveDecks === true || spec.ship.archiveDecks.enabled !== false) &&
      (shouldRunStage(onlyFilter, "scenes") || shouldRunStage(onlyFilter, "scene-detail"))
    ) {
      currentStep = "archive-decks";
      const archCfg = typeof spec.ship.archiveDecks === "object" ? spec.ship.archiveDecks : {};
      const archPack = archCfg.packId || "world.darkmatter-ship-interiors";
      const archFolder = archCfg.folderPath || `${spec.ship.manufacturer}/${spec.name}`;
      const stripTokens = archCfg.stripTokens !== false;
      const stripNotes = Boolean(archCfg.stripNotes);
      const stripRegions = Boolean(archCfg.stripRegions);

      for (const s of spec.scenes) {
        if (!shouldRunScene(onlyFilter, s.key) || !sceneMetaByKey.has(s.key)) continue;
        const meta = sceneMetaByKey.get(s.key);
        const archRes = await client.request("compendiums.upsert_scene", {
          packId: archPack,
          sceneId: meta.id,
          name: s.name,
          folderPath: archFolder,
          stripTokens,
          stripNotes,
          stripRegions,
          overwrite: true,
          batch: spec.batch,
          source: spec.source
        });
        if (archRes?.uuid) {
          meta.compendiumSceneUuid = archRes.uuid;
          compCacheUpdates.push({
            packId: archPack,
            id: archRes.id ?? archRes.uuid.split(".").pop(),
            uuid: archRes.uuid,
            name: s.name,
            type: "Scene",
            cr: null,
            folder: archFolder
          });
        }
      }
    }

    // Reconcile sceneMetaByKey back into buildState.scenes in spec order
    if (shouldRunStage(onlyFilter, "scenes") || shouldRunStage(onlyFilter, "scene-detail")) {
      for (const s of spec.scenes) {
        if (!sceneMetaByKey.has(s.key)) continue;
        const meta = sceneMetaByKey.get(s.key);
        upsertBuildStateEntry(
          buildState.scenes,
          (ex) => (ex.key && ex.key === s.key) || ex.id === meta.id || ex.name === s.name,
          meta
        );
      }
    }

    // 10. Playlist & scene music assignment
    if (shouldRunStage(onlyFilter, "playlist") && spec.playlist) {
      currentStep = "playlist";
      const existingPlId = sync ? (buildState.playlist?.id ?? existingPlaylistId) : null;
      const plRes = await client.request("playlists.manage", {
        operation: "createOrUpdate",
        ...(existingPlId ? { playlistId: existingPlId } : {}),
        name: spec.playlist.name,
        ...(spec.playlist.description ? { description: spec.playlist.description } : {}),
        folderPath: spec.playlist.folderPath,
        fade: spec.playlist.fade,
        sounds: spec.playlist.sounds,
        batch: spec.batch,
        source: spec.source
      });
      const playlistId = plRes?.playlist?.id ?? plRes?.id;
      buildState.playlist = { id: playlistId, name: spec.playlist.name };
      createdIds.playlistId = playlistId;

      for (const s of spec.scenes) {
        if (!s.musicTrack || !resolved.scene.has(s.key)) continue;
        await client.request("playlists.manage", {
          operation: "assignToScene",
          sceneId: resolved.scene.get(s.key).id,
          playlistId,
          soundName: s.musicTrack
        });
      }
    }

    // 11. Traversal Links (scoped to "internal" so --only links never deletes sector links)
    if (shouldRunStage(onlyFilter, "links")) {
      currentStep = "links";
      if (sync && Array.isArray(existingManifest?.links) && existingManifest.links.length > 0) {
        const internalOldLinks = existingManifest.links.filter(
          (l) => (l.scope ?? "internal") === "internal"
        );
        for (const oldLink of internalOldLinks) {
          if (oldLink.fromSceneId && oldLink.fromRegionId) {
            try {
              await client.request("regions.delete", {
                sceneId: oldLink.fromSceneId,
                regionIds: [oldLink.fromRegionId]
              });
            } catch {
              // ignore if already removed
            }
          }
          if (oldLink.toSceneId && oldLink.toRegionId) {
            try {
              await client.request("regions.delete", {
                sceneId: oldLink.toSceneId,
                regionIds: [oldLink.toRegionId]
              });
            } catch {
              // ignore if already removed
            }
          }
        }
        buildState.links = buildState.links.filter((l) => l.scope === "sector");
      }

      for (const l of spec.links) {
        const fromSceneId = l.fromSceneKey ? resolved.scene.get(l.fromSceneKey).id : l.fromSceneId;
        const toSceneId = l.toSceneKey ? resolved.scene.get(l.toSceneKey).id : l.toSceneId;
        const res = await client.request("regions.link_scenes", {
          fromSceneId,
          ...(l.fromName ? { fromName: l.fromName } : {}),
          fromZone: l.fromZone,
          toSceneId,
          ...(l.toName ? { toName: l.toName } : {}),
          toZone: l.toZone,
          transitMode: l.transitMode,
          bidirectional: l.bidirectional,
          choice: l.choice,
          color: l.color,
          visibility: l.visibility,
          batch: spec.batch,
          source: spec.source
        });
        buildState.links.push({
          scope: "internal",
          fromSceneId,
          toSceneId,
          fromName: l.fromName ?? "",
          toName: l.toName ?? "",
          fromRegionId: res?.fromRegion?.id ?? res?.from?.region?.id ?? res?.fromRegionId ?? "",
          toRegionId: res?.toRegion?.id ?? res?.to?.region?.id ?? res?.toRegionId ?? ""
        });
      }
    }

    // 12. Optional Sector Tie-In
    let sectorSync = null;
    if (shouldRunStage(onlyFilter, "sector") && spec.sector?.sectorSlug && !skipSector) {
      currentStep = "sector";
      const sectorDir = path.join(repoRoot, "campaign-notes", "sectors", spec.sector.sectorSlug);
      const sectorJsonPath = path.join(sectorDir, "sector.json");
      const sectorData = readJsonFile(sectorJsonPath);
      const targetKey = spec.sector.sectorLink?.toSceneKey ?? spec.scenes[0].key;
      const primarySceneId = resolved.scene.get(targetKey).id;

      let targetStar;
      if (spec.sector.newStar) {
        targetStar = {
          ...spec.sector.newStar,
          built: true,
          systemSceneId: primarySceneId,
          ...(spec.sector.starUpdate ?? {})
        };
        const existingIdx = (sectorData.stars ?? []).findIndex((st) => st.id === targetStar.id);
        if (existingIdx >= 0) sectorData.stars[existingIdx] = { ...sectorData.stars[existingIdx], ...targetStar };
        else sectorData.stars.push(targetStar);
      } else {
        targetStar = (sectorData.stars ?? []).find((st) => st.id === spec.sector.starId);
        if (targetStar) {
          Object.assign(targetStar, { built: true, systemSceneId: primarySceneId }, spec.sector.starUpdate ?? {});
        }
      }
      if (Array.isArray(spec.sector.newLanes) && spec.sector.newLanes.length > 0) {
        const laneList = [...(sectorData.lanes ?? [])];
        const laneKey = (l) => [String(l.from ?? ""), String(l.to ?? "")].sort().join("::");
        const seenLanes = new Set(laneList.map(laneKey));
        for (const nl of spec.sector.newLanes) {
          const k = laneKey(nl);
          if (!seenLanes.has(k)) {
            seenLanes.add(k);
            laneList.push(nl);
          }
        }
        sectorData.lanes = laneList;
      }
      const prevSectorContent = fs.existsSync(sectorJsonPath) ? fs.readFileSync(sectorJsonPath, "utf8") : null;
      writeJsonAtomic(sectorJsonPath, sectorData);

      // Validate sector.json via query-sector.mjs (restoring prior file on failure)
      const querySectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
      if (querySectorScript) {
        try {
          execFileSync(process.execPath, [querySectorScript, "--repo-root", repoRoot, "validate", spec.sector.sectorSlug], {
            stdio: "pipe"
          });
        } catch (err) {
          if (prevSectorContent !== null) {
            fs.writeFileSync(sectorJsonPath, prevSectorContent, "utf8");
          }
          throw err;
        }
      }

      // Re-render starmap chart if requested
      const renderScript = path.join(repoRoot, ".agents", "skills", "dnd-battle-maps", "scripts", "render-starmap.ps1");
      if (
        spec.sector.rerenderChart !== false &&
        fs.existsSync(renderScript) &&
        sectorData.backdropPath &&
        sectorData.chartPath
      ) {
        const backdropAbs = resolveLocal(sectorData.backdropPath, repoRoot);
        const chartAbs = resolveLocal(sectorData.chartPath, repoRoot);
        if (fs.existsSync(backdropAbs)) {
          execFileSync(
            "powershell",
            [
              "-ExecutionPolicy", "Bypass",
              "-File", renderScript,
              "-BackdropPath", backdropAbs,
              "-StarsJsonPath", sectorJsonPath,
              "-OutputPath", chartAbs,
              "-Tier", "SPACE-SECTOR"
            ],
            { stdio: "pipe" }
          );
          if (sectorData.gmChartPath) {
            execFileSync(
              "powershell",
              [
                "-ExecutionPolicy", "Bypass",
                "-File", renderScript,
                "-BackdropPath", backdropAbs,
                "-StarsJsonPath", sectorJsonPath,
                "-OutputPath", resolveLocal(sectorData.gmChartPath, repoRoot),
                "-Tier", "SPACE-SECTOR",
                "-IncludeHidden"
              ],
              { stdio: "pipe" }
            );
          }
        }
      }

      // Update Sector Scene background if configured
      if (
        spec.sector.updateSectorScene !== false &&
        sectorData.foundry?.sceneId &&
        sectorData.chartPath
      ) {
        const chartAbs = resolveLocal(sectorData.chartPath, repoRoot);
        if (fs.existsSync(chartAbs)) {
          const uploadedChart = await client.uploadFile(chartAbs, {
            targetDir: spec.sector.uploadDir || `assets/foundry-mayo-mcp/maps/sectors/${spec.sector.sectorSlug}`
          });
          await client.request("scenes.update", {
            sceneId: sectorData.foundry.sceneId,
            updates: { "background.src": uploadedChart.path }
          });
        }
      }

      // Clear prior sector-scoped regions before re-linking in sync mode
      const willWireSector =
        (spec.sector.sectorLink && sectorData.foundry?.sceneId && targetStar) ||
        (spec.sector.mawPortalLink && (spec.sector.mawPortalLink.toSceneId || sectorData.foundry?.sceneId) && targetStar);
      if (sync && willWireSector && Array.isArray(existingManifest?.links) && existingManifest.links.length > 0) {
        const sectorOldLinks = existingManifest.links.filter((l) => l.scope === "sector");
        for (const oldLink of sectorOldLinks) {
          if (oldLink.fromSceneId && oldLink.fromRegionId) {
            try {
              await client.request("regions.delete", {
                sceneId: oldLink.fromSceneId,
                regionIds: [oldLink.fromRegionId]
              });
            } catch {
              // ignore if already removed
            }
          }
          if (oldLink.toSceneId && oldLink.toRegionId) {
            try {
              await client.request("regions.delete", {
                sceneId: oldLink.toSceneId,
                regionIds: [oldLink.toRegionId]
              });
            } catch {
              // ignore if already removed
            }
          }
        }
        buildState.links = buildState.links.filter((l) => l.scope !== "sector");
      }

      // Wire Sector Chart <-> System teleport
      if (spec.sector.sectorLink && sectorData.foundry?.sceneId && targetStar) {
        const sl = spec.sector.sectorLink;
        const r = sl.fromRadius ?? 0.035;
        const linkRes = await client.request("regions.link_scenes", {
          fromSceneId: sectorData.foundry.sceneId,
          fromName: sl.fromName || `Jump to ${spec.name}`,
          fromZone: {
            type: "ellipse",
            coordMode: "normalized",
            x: targetStar.x,
            y: targetStar.y,
            radiusX: r,
            radiusY: r
          },
          toSceneId: primarySceneId,
          toName: sl.toName || `Return to ${sectorData.sectorName || spec.sector.sectorSlug} Star-Chart`,
          toZone: sl.toZone || {
            type: "rectangle",
            coordMode: "normalized",
            x: 0.1,
            y: 0.5,
            width: 0.1,
            height: 0.16
          },
          transitMode: "ship-to-ship",
          bidirectional: true,
          choice: true,
          color: sl.color || "#a855f7",
          visibility: 1,
          batch: spec.batch,
          source: spec.source
        });
        buildState.links.push({
          scope: "sector",
          fromSceneId: sectorData.foundry.sceneId,
          toSceneId: primarySceneId,
          fromName: sl.fromName || `Jump to ${spec.name}`,
          toName: sl.toName || `Return to ${sectorData.sectorName || spec.sector.sectorSlug} Star-Chart`,
          fromRegionId: linkRes?.fromRegion?.id ?? linkRes?.from?.region?.id ?? linkRes?.fromRegionId ?? "",
          toRegionId: linkRes?.toRegion?.id ?? linkRes?.to?.region?.id ?? linkRes?.toRegionId ?? ""
        });
      }

      // Wire Orbital Maw Portal Vortex -> Sector Star-Chart (inter-sector jump)
      if (
        spec.sector.mawPortalLink &&
        (spec.sector.mawPortalLink.toSceneId || sectorData.foundry?.sceneId) &&
        targetStar
      ) {
        const ml = spec.sector.mawPortalLink;
        const fromSceneId = resolved.scene.get(ml.fromSceneKey).id;
        const toSceneId = ml.toSceneId || sectorData.foundry.sceneId;
        const r = ml.toRadius ?? 0.038;
        const fromName =
          ml.fromName ||
          `Enter Maw Portal → ${sectorData.sectorName || spec.sector.sectorSlug} (Inter-Sector Transit)`;
        const toName = ml.toName || `Maw Arrival — ${spec.name}`;
        const mawLinkRes = await client.request("regions.link_scenes", {
          fromSceneId,
          fromName,
          fromZone: ml.fromZone,
          toSceneId,
          toName,
          toZone: ml.toZone || {
            type: "ellipse",
            coordMode: "normalized",
            x: targetStar.x,
            y: targetStar.y,
            radiusX: r,
            radiusY: r
          },
          transitMode: "ship-to-ship",
          bidirectional: Boolean(ml.bidirectional),
          choice: ml.choice !== false,
          color: ml.color || "#f59e0b",
          visibility: ml.visibility ?? 1,
          batch: spec.batch,
          source: spec.source
        });
        buildState.links.push({
          scope: "sector",
          fromSceneId,
          toSceneId,
          fromName,
          toName,
          fromRegionId: mawLinkRes?.fromRegion?.id ?? mawLinkRes?.from?.region?.id ?? mawLinkRes?.fromRegionId ?? "",
          toRegionId: mawLinkRes?.toRegion?.id ?? mawLinkRes?.to?.region?.id ?? mawLinkRes?.toRegionId ?? ""
        });
      }

      sectorSync = {
        sectorSlug: spec.sector.sectorSlug,
        starId: targetStar?.id ?? null,
        primarySceneId
      };
    }

    // 13. Write Manifest JSON
    currentStep = "manifest";
    const { manifestPath: writtenManifestPath, data: manifestData } = writeManifest(spec, buildState, repoRoot);

    // 13b. Keep local compendium-index.json fresh with newly upserted loot/archived actors/scenes
    let compendiumCacheSync = { updated: false, count: 0 };
    if (compCacheUpdates.length > 0) {
      compendiumCacheSync = upsertCompendiumCacheEntries(compCacheUpdates, repoRoot);
    }

    // 13c. Optional campaign-graph.json auto-sync (resolving $ref Foundry UUIDs)
    let graphSync = null;
    if (hasGraphPatch(spec.graph)) {
      currentStep = "graph-sync";
      const resolvedNodes = (spec.graph.nodes ?? []).map((n) => ({
        ...n,
        ...(n.foundryUuid ? { foundryUuid: resolveDollarRef(n.foundryUuid, resolved) } : {})
      }));
      graphSync = upsertCampaignGraph(repoRoot, {
        ...spec.graph,
        nodes: resolvedNodes
      });
    }

    // 14. Optional Sector kind: sync verse-atlas.json + neighbor sector.json files + validate
    const sectorAtlasPath = path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json");
    const sectorCodeForSync = manifestData?.sectorCode || spec.sectorMeta?.sectorCode;
    const atlasMissingSector = (() => {
      if (!sectorCodeForSync) return false;
      if (!fs.existsSync(sectorAtlasPath)) return true;
      try {
        const a = readJsonFile(sectorAtlasPath);
        return !a?.sectors?.[sectorCodeForSync];
      } catch {
        return true;
      }
    })();
    if (
      spec.kind === "sector" &&
      spec.sectorMeta?.syncVerseAtlas !== false &&
      (!sync || shouldRunStage(onlyFilter, "sector") || atlasMissingSector)
    ) {
      currentStep = "sector-sync";
      const secData = manifestData;
      const atlasPath = path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json");
      const atlas = fs.existsSync(atlasPath)
        ? readJsonFile(atlasPath)
        : { schemaVersion: 1, referenceScaleSectors: 24, claimedCanonStars: {}, sectors: {} };
      atlas.claimedCanonStars = atlas.claimedCanonStars ?? {};
      atlas.sectors = atlas.sectors ?? {};

      const code = secData.sectorCode || spec.sectorMeta?.sectorCode;
      if (code) {
        const canonStars = (secData.stars ?? [])
          .filter((st) => st.canon)
          .map((st) => String(st.name ?? "").replace(/\s+/g, " ").trim().toUpperCase());
        for (const cName of canonStars) {
          atlas.claimedCanonStars[cName] = { sectorCode: code, sectorSlug: secData.slug || spec.slug };
        }
        const mawStations = (secData.stars ?? [])
          .filter((st) => st.maw || st.tier === "maw")
          .map((st) => st.name);
        const neighborCodes = (secData.verseLocation?.neighborSectors ?? []).map((n) => n.code).filter(Boolean);
        atlas.sectors[code] = {
          sectorCode: code,
          sectorName: secData.sectorName || spec.name,
          slug: secData.slug || spec.slug,
          verseBox: secData.verseLocation?.verseBox ?? [],
          controlType: secData.verseLocation?.controlType ?? "galactic-frontier",
          controllingFactions: secData.verseLocation?.controllingFactions ?? [],
          canonStars,
          originalStarCount: (secData.stars ?? []).filter((st) => !st.canon).length,
          mawStations,
          neighborSectorCodes: neighborCodes,
          sectorJsonPath: `campaign-notes/sectors/${secData.slug || spec.slug}/sector.json`,
          foundrySceneId: secData.foundry?.sceneId ?? null,
          status: "built"
        };
        for (const nCode of neighborCodes) {
          const nEntry = atlas.sectors[nCode];
          if (nEntry) {
            nEntry.neighborSectorCodes = Array.isArray(nEntry.neighborSectorCodes) ? nEntry.neighborSectorCodes : [];
            if (!nEntry.neighborSectorCodes.includes(code)) nEntry.neighborSectorCodes.push(code);
          }
        }
        writeJsonAtomic(atlasPath, atlas);
      }

      for (const upd of spec.sectorMeta?.neighborUpdates ?? []) {
        if (!upd?.sectorSlug || !upd?.neighborEntry?.code) continue;
        const nJsonPath = path.join(repoRoot, "campaign-notes", "sectors", upd.sectorSlug, "sector.json");
        if (!fs.existsSync(nJsonPath)) continue;
        const nData = readJsonFile(nJsonPath);
        nData.verseLocation = nData.verseLocation ?? {};
        nData.verseLocation.neighborSectors = Array.isArray(nData.verseLocation.neighborSectors)
          ? nData.verseLocation.neighborSectors
          : [];
        if (!nData.verseLocation.neighborSectors.some((n) => n.code === upd.neighborEntry.code)) {
          nData.verseLocation.neighborSectors.push(upd.neighborEntry);
          writeJsonAtomic(nJsonPath, nData);
        }
      }

      const querySectorScript = resolveQueryScript("query-sector.mjs", repoRoot);
      if (querySectorScript) {
        execFileSync(process.execPath, [querySectorScript, "--repo-root", repoRoot, "validate", spec.sectorMeta.sectorSlug], { stdio: "pipe" });
      }
    }

    return {
      ok: true,
      dryRun: false,
      sync,
      ...(onlyFilter ? { only: [...onlyFilter.stages] } : {}),
      slug: spec.slug,
      kind: spec.kind,
      batch: spec.batch,
      manifestPath: toPosixPath(writtenManifestPath),
      counts: {
        folders: buildState.folders.length,
        scenes: buildState.scenes.length,
        loot: buildState.loot.length,
        actors: buildState.actors.length,
        rollTables: buildState.rollTables.length,
        journals: buildState.journals.length,
        links: buildState.links.length,
        playlist: buildState.playlist ? 1 : 0,
        skippedUploads: skippedUploads.length
      },
      compendiumCacheSync,
      graphSync,
      sectorSync,
      rollbackCommand: `foundry_cleanup_generated({ batch: "${spec.batch}", includeCompendiums: true, dryRun: true })`
    };
  } catch (err) {
    let checkpointManifestPath = null;
    const hasProgress =
      createdIds.folders.length > 0 ||
      createdIds.scenes.length > 0 ||
      createdIds.actors.length > 0 ||
      createdIds.loot.length > 0 ||
      createdIds.rollTables.length > 0 ||
      createdIds.journals.length > 0 ||
      Boolean(createdIds.playlistId) ||
      uploadedCount > 0 ||
      sceneMetaByKey.size > 0;
    if (hasProgress) {
      try {
        for (const s of spec.scenes) {
          if (!sceneMetaByKey.has(s.key)) continue;
          const meta = sceneMetaByKey.get(s.key);
          upsertBuildStateEntry(
            buildState.scenes,
            (ex) => (ex.key && ex.key === s.key) || ex.id === meta.id || ex.name === s.name,
            meta
          );
        }
        const saved = writeManifest(spec, buildState, repoRoot);
        checkpointManifestPath = toPosixPath(saved.manifestPath);
      } catch {
        // do not mask original compilation error
      }
    }
    err.factoryFailure = {
      ok: false,
      failedStep: currentStep,
      batch: spec.batch,
      error: err.message,
      createdSoFar: createdIds,
      ...(checkpointManifestPath
        ? {
            checkpointManifestPath,
            resumeHint: `node mcp-server/scripts/factory/apply-blueprint.mjs <specPath> --sync`
          }
        : {}),
      rollbackHint: `foundry_cleanup_generated({ batch: "${spec.batch}", includeCompendiums: true, dryRun: true })`
    };
    throw err;
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    specPath: null,
    dryRun: false,
    sync: false,
    only: null,
    concurrency: 3,
    skipFiles: false,
    allowCustomAudio: false,
    skipSector: false,
    summary: false,
    json: false,
    pretty: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--sync") opts.sync = true;
    else if (a === "--only") opts.only = args[++i];
    else if (a === "--concurrency") opts.concurrency = Number(args[++i]);
    else if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (a === "--skip-sector") opts.skipSector = true;
    else if (a === "--summary") opts.summary = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--pretty") opts.pretty = true;
    else if (!a.startsWith("-") && !opts.specPath) opts.specPath = a;
  }
  return opts;
}

function shouldAutoAssemble(absSpec, raw) {
  if (path.basename(absSpec).toLowerCase() === "root-spec.json") return true;
  if (raw && raw.fragments) return true;
  const partsDir = path.join(path.dirname(absSpec), "parts");
  if (fs.existsSync(partsDir) && (!Array.isArray(raw?.scenes) || raw.scenes.length === 0)) return true;
  return false;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.specPath) {
    console.error("Usage: node mcp-server/scripts/factory/apply-blueprint.mjs <specPath> [--dry-run] [--sync] [--only <targets>] [--concurrency <1..6>] [--skip-files] [--allow-custom-audio] [--skip-sector] [--summary] [--json]");
    process.exit(1);
  }
  const absSpec = path.resolve(opts.specPath);
  if (!fs.existsSync(absSpec)) {
    console.error(`Blueprint spec not found: "${absSpec}"`);
    process.exit(1);
  }
  const repoRoot = findRepoRoot(path.dirname(absSpec));
  let raw = readJsonFile(absSpec);
  if (shouldAutoAssemble(absSpec, raw)) {
    const freshAssembled = findAssembledSpecIfFresh(absSpec, raw);
    if (freshAssembled) {
      raw = readJsonFile(freshAssembled);
    } else {
      const assembled = assembleBlueprint(absSpec, { repoRoot, validate: false });
      raw = readJsonFile(assembled.outPath);
    }
  }

  try {
    const result = opts.dryRun
      ? await compileBlueprint(raw, null, { repoRoot, ...opts })
      : await withFoundryClient((client) => compileBlueprint(raw, client, { repoRoot, ...opts }));
    if (opts.summary) {
      const compact = {
        ok: result.ok ?? true,
        dryRun: result.dryRun,
        slug: result.slug,
        kind: result.kind,
        batch: result.batch,
        counts: result.counts ?? null,
        stepCount:
          result.operationCount ??
          (Array.isArray(result.operations) ? result.operations.length : undefined) ??
          (Array.isArray(result.steps) ? result.steps.length : undefined),
        manifestPath: result.manifestPath ?? null,
        sectorSync: result.sectorSync ?? null,
        graphSync: result.graphSync ?? null,
        rollbackCommand: result.rollbackCommand ?? null
      };
      console.log(JSON.stringify(compact));
    } else {
      console.log(JSON.stringify(result, null, opts.pretty ? 2 : 0));
    }
  } catch (err) {
    const payload = err.factoryFailure ?? { ok: false, error: err.message };
    console.error(JSON.stringify(payload));
    process.exit(1);
  }
}
