#!/usr/bin/env node
/**
 * Deterministic Foundry VTT Compiler (Phases 4–6) over the existing WS mcp-proxy bridge.
 *
 * Usage:
 *   node mcp-server/scripts/factory/apply-blueprint.mjs <specPath> [--dry-run] [--skip-files] [--allow-custom-audio] [--skip-sector] [--json]
 *
 * Dry-run mode emits the complete ordered execution plan with zero Foundry mutations.
 * Live mode executes: folders -> scenes -> loot -> actors (+ archive) -> RollTables -> journals
 * -> walls/lights/tokens/notes/sounds -> playlist (+ assignToScene) -> links -> optional sector tie-in -> manifest.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markdownToFoundryHtml } from "../../dist/markdown.js";
import { withFoundryClient } from "../foundry-client.mjs";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { getManifestPath, readJsonFile, toPosixPath, writeJsonAtomic, writeManifest } from "./lib/manifest.mjs";
import {
  createEmptyResolvedMap,
  extractRefs,
  resolveDollarRef,
  resolveRefsToUuid
} from "./lib/refs.mjs";
import { normalizeBlueprint, validateBlueprint } from "./lib/schema.mjs";

const FOLDER_TYPES_DEFAULT = ["Scene", "JournalEntry", "Actor"];

function resolveLocal(relPath, repoRoot) {
  return path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
}

/**
 * Collects unique world sidebar folder entries sorted shallowest-first.
 * Never includes "Playlist" (playlists.manage auto-creates Playlist folders).
 */
function collectFolders(spec) {
  const map = new Map(); // `${type}::${path}` -> { type, path, color }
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
    if (s.notes.length > 0) add(s.notesJournalFolderPath, "JournalEntry");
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

function buildDryRunPlan(spec, repoRoot) {
  const folders = collectFolders(spec);
  const ops = [];
  let n = 1;
  const push = (step, action, summary) => ops.push({ order: n++, step, action, summary });

  push("preflight", "world.status", "Verify Foundry GM connection & world metadata");
  if (spec.kind === "ship-interior" && spec.ship?.ensureCompendium !== false) {
    push("compendium", "compendiums.create_pack", "Ensure DarkMatter Ship Interiors Scene compendium exists");
  }
  for (const f of folders) {
    push("folders", "folders.create", `${f.type}: ${f.path}${f.color ? ` (${f.color})` : ""}`);
  }
  for (const s of spec.scenes) {
    push("scenes", "files.upload", `Upload ${toPosixPath(s.localMapPath)} -> ${s.uploadDir}`);
    push("scenes", "scenes.create", `Create "${s.name}" (${s.folderPath})`);
    if ((s.needsSceneSizeUpdate && s.sceneDims) || Object.keys(s.updates).length > 0) {
      push("scenes", "scenes.update", `Apply size/updates on "${s.name}"`);
    }
  }
  for (const item of spec.loot) {
    if (item.mode === "existing") {
      push("loot", "noop:existing", `Register existing UUID for ${item.key}: ${item.uuid}`);
    } else {
      push("loot", "compendiums.upsert_item", `Upsert "${item.name}" into ${item.packId} (${item.folderPath || "root"})`);
    }
  }
  if (spec.actors.length > 0) {
    push("actors", "actors.list", "Check existing world actors to avoid duplicates");
  }
  for (const a of spec.actors) {
    if (a.mode === "import") {
      push("actors", "compendiums.import", `Import "${a.name}" (${a.uuid}) -> ${a.folderPath}`);
    } else {
      if (a.portraitLocalPath) push("actors", "files.upload", `Upload portrait ${toPosixPath(a.portraitLocalPath)} -> ${a.uploadPortraitDir}`);
      if (a.tokenLocalPath) push("actors", "files.upload", `Upload token ${toPosixPath(a.tokenLocalPath)} -> ${a.uploadTokenDir}`);
      push("actors", "actors.create", `Create custom actor "${a.name}" -> ${a.folderPath} (batch: ${spec.batch})`);
      if (a.archive?.enabled) {
        push("actors", "compendiums.upsert_actor", `Archive "${a.archive.genericName || a.name}" -> ${a.archive.packId || "world.darkmatter-generated"}/${a.archive.folderPath || "Reusable Archetypes"}`);
      }
    }
  }
  for (const rt of spec.rollTables) {
    push("rollTables", "rolltables.manage", `createOrUpdate "${rt.name}" (${rt.results.length} entries)`);
  }
  for (const j of spec.journals) {
    push("journals", "journals.create", `Create "${j.name}" (${j.pages.length} pages, gmOnly: ${j.gmOnly})`);
  }
  for (const s of spec.scenes) {
    if (s.polylines.length > 0 || s.walls.length > 0) {
      push("scene-detail", "scenes.walls_lights", `addWalls on "${s.name}" (${s.polylines.length} polylines, ${s.walls.length} segments)`);
    }
    if (s.lights.length > 0) {
      push("scene-detail", "scenes.walls_lights", `addLights on "${s.name}" (${s.lights.length} lights)`);
    }
    if (s.tokens.length > 0) {
      push("scene-detail", "tokens.place", `Place ${s.tokens.length} token(s) on "${s.name}"`);
    }
    if (s.notes.length > 0) {
      push("scene-detail", "notes.place", `Place ${s.notes.length} GM map note(s) on "${s.name}"`);
    }
    if (s.sounds.length > 0) {
      push("scene-detail", "scenes.sounds", `addSounds on "${s.name}" (${s.sounds.length} loop(s))`);
    }
  }
  if (spec.playlist) {
    push("playlist", "playlists.manage", `createOrUpdate "${spec.playlist.name}" (${spec.playlist.sounds.length} track(s))`);
    for (const s of spec.scenes) {
      if (s.musicTrack) {
        push("playlist", "playlists.manage", `assignToScene "${s.name}" <- "${s.musicTrack}"`);
      }
    }
  }
  for (const l of spec.links) {
    push("links", "regions.link_scenes", `${l.fromSceneKey || l.fromSceneId} <-> ${l.toSceneKey || l.toSceneId} (${l.transitMode})`);
  }
  if (spec.sector?.sectorSlug) {
    push("sector", "local:sector.json", `Update star "${spec.sector.starId || spec.sector.newStar?.id}" in ${spec.sector.sectorSlug}/sector.json + validate`);
    if (spec.sector.rerenderChart !== false) push("sector", "ps1:render-starmap.ps1", `Re-render sector_chart.jpg for ${spec.sector.sectorSlug}`);
    if (spec.sector.updateSectorScene !== false) push("sector", "files.upload+scenes.update", `Update Sector Scene background image`);
    if (spec.sector.sectorLink) push("sector", "regions.link_scenes", `Wire Sector Chart <-> "${spec.sector.sectorLink.toSceneKey}" (ship-to-ship)`);
  }
  push("manifest", "local:manifest", `Write ${toPosixPath(path.relative(repoRoot, getManifestPath(spec, repoRoot)))}`);

  return {
    dryRun: true,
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

  const validation = validateBlueprint(rawSpec, { repoRoot, skipFiles, allowCustomAudio });
  if (!validation.ok) {
    const err = new Error(`Blueprint validation failed (${validation.errors.length} error(s)):\n- ${validation.errors.join("\n- ")}`);
    err.validation = validation;
    throw err;
  }
  const spec = validation.normalized;

  if (dryRun) {
    return buildDryRunPlan(spec, repoRoot);
  }

  const resolved = createEmptyResolvedMap();
  const buildState = {
    folders: [],
    scenes: [],
    journals: [],
    actors: [],
    loot: [],
    rollTables: [],
    links: [],
    playlist: null
  };
  const createdIds = {
    folders: [],
    scenes: [],
    actors: [],
    loot: [],
    rollTables: [],
    journals: [],
    playlistId: null
  };
  let currentStep = "preflight";

  try {
    // 1. Health check
    await client.request("world.status", { includeModules: false });

    // 2. Ensure ship-interiors compendium if standalone ship interior
    if (spec.kind === "ship-interior" && spec.ship?.ensureCompendium !== false) {
      currentStep = "compendium";
      await client.request("compendiums.create_pack", {
        label: "DarkMatter Ship Interiors",
        name: "darkmatter-ship-interiors",
        type: "Scene",
        folderName: "DarkMatter Generated",
        folderColor: "#1d4ed8"
      });
    }

    // 3. Create Option A folders shallowest-first
    currentStep = "folders";
    const foldersToCreate = collectFolders(spec);
    for (const f of foldersToCreate) {
      const res = await client.request("folders.create", {
        path: f.path,
        type: f.type,
        ...(f.color ? { color: f.color } : {})
      });
      const fid = res?.id ?? res?.folder?.id ?? "";
      buildState.folders.push({ id: fid, type: f.type, path: f.path });
      if (fid) createdIds.folders.push(fid);
    }

    // 4. Upload maps & create Scenes (+ immediate needsSceneSizeUpdate)
    currentStep = "scenes";
    const sceneMetaByKey = new Map();
    for (const s of spec.scenes) {
      const absMap = resolveLocal(s.localMapPath, repoRoot);
      const uploaded = await client.uploadFile(absMap, { targetDir: s.uploadDir });
      const created = await client.request("scenes.create", {
        name: s.name,
        background: uploaded.path,
        width: uploaded.dimensions?.width,
        height: uploaded.dimensions?.height,
        gridSize: s.gridSize,
        ...(s.gridType !== undefined ? { gridType: s.gridType } : {}),
        ...(s.gridDistance !== undefined ? { gridDistance: s.gridDistance } : {}),
        ...(s.gridUnits !== undefined ? { gridUnits: s.gridUnits } : {}),
        padding: s.padding,
        navigation: Boolean(s.navigation),
        ...(s.tokenVision !== undefined ? { tokenVision: s.tokenVision } : {}),
        ...(s.fogExploration !== undefined ? { fogExploration: s.fogExploration } : {}),
        ...(s.darkness !== undefined ? { darkness: s.darkness } : {}),
        ...(s.globalLight !== undefined ? { globalLight: s.globalLight } : {}),
        weather: s.weather ?? "",
        folderPath: s.folderPath,
        batch: spec.batch,
        source: spec.source
      });

      const sceneId = created?.id ?? created?.scene?.id;
      if (!sceneId) throw new Error(`scenes.create returned no id for "${s.name}".`);

      const sceneUpdates = { ...(s.updates ?? {}) };
      if (s.needsSceneSizeUpdate && s.sceneDims) {
        sceneUpdates.width = s.sceneDims.width;
        sceneUpdates.height = s.sceneDims.height;
      }
      if (Object.keys(sceneUpdates).length > 0) {
        await client.request("scenes.update", { sceneId, updates: sceneUpdates });
      }

      resolved.scene.set(s.key, { id: sceneId, name: s.name, uuid: `Scene.${sceneId}` });
      createdIds.scenes.push(sceneId);
      sceneMetaByKey.set(s.key, {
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

    // 5. Seed Loot Items (before actors so $loot.* resolves)
    currentStep = "loot";
    for (const item of spec.loot) {
      if (item.mode === "existing") {
        resolved.loot.set(item.key, { id: null, name: item.name, uuid: item.uuid });
        buildState.loot.push({ key: item.key, name: item.name, mode: "existing", uuid: item.uuid });
      } else {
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
        const res = await client.request("compendiums.upsert_item", {
          packId: item.packId,
          name: item.name,
          type: item.type || "loot",
          ...(item.img ? { img: item.img } : {}),
          ...(item.folderPath ? { folderPath: item.folderPath } : {}),
          ...(item.folderColor ? { folderColor: item.folderColor } : {}),
          descriptionHtml: descHtml,
          ...(item.quantity !== undefined ? { quantity: item.quantity } : {}),
          ...(item.weight !== null && item.weight !== undefined ? { weight: item.weight } : {}),
          ...(item.price !== null && item.price !== undefined ? { price: item.price } : {}),
          ...(item.rarity !== undefined ? { rarity: item.rarity } : {}),
          ...(item.subtype ? { subtype: item.subtype } : {}),
          ...(item.properties?.length ? { properties: item.properties } : {}),
          ...(item.uses ? { uses: item.uses } : {}),
          ...(preparedAction ? { action: preparedAction } : {}),
          ...(item.system ? { system: item.system } : {}),
          overwrite: item.overwrite,
          batch: spec.batch,
          source: spec.source
        });
        const uuid = res?.uuid ?? `Compendium.${item.packId}.Item.${res?.id}`;
        resolved.loot.set(item.key, { id: res?.id ?? null, name: item.name, uuid });
        createdIds.loot.push(uuid);
        buildState.loot.push({ key: item.key, id: res?.id ?? null, name: item.name, mode: "upsert", uuid, packId: item.packId });
      }
    }

    // 6. Seed Actors (import Category 1/4, create Category 2/3, archive Category 3)
    currentStep = "actors";
    let existingActors = [];
    if (spec.actors.some((a) => a.mode === "import" && a.reuseExistingInWorld)) {
      const listRes = await client.request("actors.list", { limit: 200 });
      existingActors = Array.isArray(listRes) ? listRes : (listRes?.actors ?? []);
    }

    for (const a of spec.actors) {
      if (a.mode === "import") {
        let match = a.reuseExistingInWorld
          ? existingActors.find((ex) => ex.name?.toLowerCase() === a.name.toLowerCase())
          : null;
        let actorId;
        if (match) {
          actorId = match.id;
        } else {
          const imported = await client.request("compendiums.import", {
            uuid: a.uuid,
            folderPath: a.folderPath
          });
          actorId = imported?.id;
          if (!actorId) throw new Error(`compendiums.import returned no id for "${a.name}".`);
          createdIds.actors.push(actorId);
          existingActors.push({ id: actorId, name: a.name });
        }
        resolved.actor.set(a.key, { id: actorId, name: a.name, uuid: `Actor.${actorId}` });
        buildState.actors.push({
          id: actorId,
          name: a.name,
          mode: "reused",
          folderPath: a.folderPath,
          compendiumUuid: a.uuid,
          localPortraitPath: "",
          localTokenPath: ""
        });
      } else {
        let portraitPath = a.img ?? undefined;
        let tokenPath;
        if (a.portraitLocalPath) {
          const up = await client.uploadFile(resolveLocal(a.portraitLocalPath, repoRoot), {
            targetDir: a.uploadPortraitDir
          });
          portraitPath = up.path;
        }
        if (a.tokenLocalPath) {
          const up = await client.uploadFile(resolveLocal(a.tokenLocalPath, repoRoot), {
            targetDir: a.uploadTokenDir
          });
          tokenPath = up.path;
        }

        const protoBase = a.prototypeToken ? { ...a.prototypeToken } : {};
        const protoToken = {
          ...protoBase,
          ...(a.disposition !== undefined ? { disposition: a.disposition } : {}),
          texture: {
            ...(protoBase.texture ?? {}),
            ...(tokenPath || portraitPath ? { src: tokenPath || portraitPath } : {})
          }
        };

        const normalizedShorthand = a.shorthand
          ? {
              ...a.shorthand,
              ...(a.shorthand.biography
                ? { biography: renderHtmlWithRefs(a.shorthand.biography, resolved) }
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

        const actorId = created?.id ?? created?.actor?.id;
        if (!actorId) throw new Error(`actors.create returned no id for "${a.name}".`);
        createdIds.actors.push(actorId);

        let archivedUuid = "";
        if (a.archive?.enabled) {
          const archRes = await client.request("compendiums.upsert_actor", {
            packId: a.archive.packId || "world.darkmatter-generated",
            name: a.archive.genericName || a.name,
            type: a.type || "npc",
            ...(portraitPath ? { img: portraitPath } : {}),
            folderPath: a.archive.folderPath || "Reusable Archetypes",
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
        }

        resolved.actor.set(a.key, { id: actorId, name: a.name, uuid: `Actor.${actorId}` });
        buildState.actors.push({
          id: actorId,
          name: a.name,
          mode: a.archive?.enabled ? "custom-archived" : "custom",
          folderPath: a.folderPath,
          compendiumUuid: archivedUuid,
          localPortraitPath: toPosixPath(a.portraitLocalPath ?? ""),
          localTokenPath: toPosixPath(a.tokenLocalPath ?? "")
        });
      }
    }

    // 7. Seed RollTables (scenes, actors, loot all resolved)
    currentStep = "rollTables";
    for (const rt of spec.rollTables) {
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
      buildState.rollTables.push({ id: tid, key: rt.key, name: rt.name, uuid: tuuid, folderPath: rt.folderPath });
    }

    // 8. Create Journals (2nd-pass upsert for any @REF[journal:...] forward refs)
    currentStep = "journals";
    const forwardJournalPages = [];
    for (const j of spec.journals) {
      const allowForward = new Set(["journal"]);
      const preparedPages = j.pages.map((p) => {
        const hasJournalRef = extractRefs(p.content ?? "").some((r) => r.kind === "journal");
        if (hasJournalRef) forwardJournalPages.push({ journalKey: j.key, page: p });
        return {
          name: p.name,
          type: p.type ?? "text",
          contentHtml: p.content ? renderHtmlWithRefs(p.content, resolved, allowForward) : "",
          ...(p.src ? { src: p.src } : {}),
          ...(p.caption ? { caption: p.caption } : {})
        };
      });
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
      buildState.journals.push({
        id: jid,
        name: j.name,
        role: j.role ?? "lore",
        folderPath: j.folderPath,
        gmOnly: j.gmOnly !== false
      });
    }
    for (const item of forwardJournalPages) {
      const jEntry = resolved.journal.get(item.journalKey);
      await client.request("journals.upsert_page", {
        journalId: jEntry.id,
        pageName: item.page.name,
        contentHtml: renderHtmlWithRefs(item.page.content, resolved)
      });
    }

    // 9. Per-scene geometry, lights, tokens, notes & sounds
    currentStep = "scene-detail";
    for (const s of spec.scenes) {
      const meta = sceneMetaByKey.get(s.key);
      const sceneId = meta.id;

      if (s.polylines.length > 0 || s.walls.length > 0) {
        const wallRes = await client.request("scenes.walls_lights", {
          sceneId,
          operation: "addWalls",
          coordMode: "normalized",
          ...(s.polylines.length > 0 ? { polylines: s.polylines } : {}),
          ...(s.walls.length > 0 ? { walls: s.walls } : {})
        });
        meta.walls = wallRes?.createdCount ?? wallRes?.count ?? s.polylines.length + s.walls.length;
      }

      if (s.lights.length > 0) {
        const lightRes = await client.request("scenes.walls_lights", {
          sceneId,
          operation: "addLights",
          coordMode: "normalized",
          lights: s.lights
        });
        meta.lights = lightRes?.createdCount ?? lightRes?.count ?? s.lights.length;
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
            ...(t.rotation !== undefined ? { rotation: t.rotation } : {})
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
      }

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
          notes: preparedNotes,
          batch: spec.batch,
          source: spec.source
        });
        meta.notes = noteRes?.createdCount ?? noteRes?.notes?.length ?? preparedNotes.length;
        const njId = noteRes?.journalId ?? noteRes?.journal?.id;
        if (njId) {
          buildState.journals.push({
            id: njId,
            name: s.notesJournalName,
            role: "notes",
            folderPath: s.notesJournalFolderPath,
            gmOnly: true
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
            ...(snd.effects ? { effects: snd.effects } : {})
          }))
        });
        meta.sounds = sndRes?.createdCount ?? sndRes?.sounds?.length ?? s.sounds.length;
      }

      buildState.scenes.push(meta);
    }

    // 10. Playlist & scene music assignment
    if (spec.playlist) {
      currentStep = "playlist";
      const plRes = await client.request("playlists.manage", {
        operation: "createOrUpdate",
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
        if (!s.musicTrack) continue;
        await client.request("playlists.manage", {
          operation: "assignToScene",
          sceneId: resolved.scene.get(s.key).id,
          playlistId,
          soundName: s.musicTrack
        });
      }
    }

    // 11. Traversal Links
    currentStep = "links";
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
        visibility: l.visibility
      });
      buildState.links.push({
        fromSceneId,
        toSceneId,
        fromName: l.fromName ?? "",
        toName: l.toName ?? "",
        fromRegionId: res?.fromRegion?.id ?? res?.fromRegionId ?? "",
        toRegionId: res?.toRegion?.id ?? res?.toRegionId ?? ""
      });
    }

    // 12. Optional Sector Tie-In
    let sectorSync = null;
    if (spec.sector?.sectorSlug && !skipSector) {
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
        sectorData.lanes = [...(sectorData.lanes ?? []), ...spec.sector.newLanes];
      }
      writeJsonAtomic(sectorJsonPath, sectorData);

      // Validate sector.json via query-sector.mjs
      const querySectorScript = path.join(repoRoot, "campaign-notes", "query-sector.mjs");
      if (fs.existsSync(querySectorScript)) {
        execFileSync(process.execPath, [querySectorScript, "validate", spec.sector.sectorSlug], {
          stdio: "pipe"
        });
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
          visibility: 1
        });
        buildState.links.push({
          fromSceneId: sectorData.foundry.sceneId,
          toSceneId: primarySceneId,
          fromName: sl.fromName || `Jump to ${spec.name}`,
          toName: sl.toName || `Return to ${sectorData.sectorName || spec.sector.sectorSlug} Star-Chart`,
          fromRegionId: linkRes?.fromRegion?.id ?? linkRes?.fromRegionId ?? "",
          toRegionId: linkRes?.toRegion?.id ?? linkRes?.toRegionId ?? ""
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
    const { manifestPath } = writeManifest(spec, buildState, repoRoot);

    return {
      ok: true,
      dryRun: false,
      slug: spec.slug,
      kind: spec.kind,
      batch: spec.batch,
      manifestPath: toPosixPath(manifestPath),
      counts: {
        folders: buildState.folders.length,
        scenes: buildState.scenes.length,
        loot: buildState.loot.length,
        actors: buildState.actors.length,
        rollTables: buildState.rollTables.length,
        journals: buildState.journals.length,
        links: buildState.links.length,
        playlist: buildState.playlist ? 1 : 0
      },
      sectorSync,
      rollbackCommand: `foundry_cleanup_generated({ batch: "${spec.batch}", includeCompendiums: true, dryRun: true })`
    };
  } catch (err) {
    err.factoryFailure = {
      ok: false,
      failedStep: currentStep,
      batch: spec.batch,
      error: err.message,
      createdSoFar: createdIds,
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
    skipFiles: false,
    allowCustomAudio: false,
    skipSector: false,
    json: false
  };
  for (const a of args) {
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (a === "--skip-sector") opts.skipSector = true;
    else if (a === "--json") opts.json = true;
    else if (!a.startsWith("-") && !opts.specPath) opts.specPath = a;
  }
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv);
  if (!opts.specPath) {
    console.error("Usage: node mcp-server/scripts/factory/apply-blueprint.mjs <specPath> [--dry-run] [--skip-files] [--allow-custom-audio] [--skip-sector] [--json]");
    process.exit(1);
  }
  const absSpec = path.resolve(opts.specPath);
  if (!fs.existsSync(absSpec)) {
    console.error(`Blueprint spec not found: "${absSpec}"`);
    process.exit(1);
  }
  const raw = readJsonFile(absSpec);
  const repoRoot = findRepoRoot(path.dirname(absSpec));

  try {
    const result = opts.dryRun
      ? await compileBlueprint(raw, null, { repoRoot, ...opts })
      : await withFoundryClient((client) => compileBlueprint(raw, client, { repoRoot, ...opts }));
    console.log(JSON.stringify(result, null, opts.json ? 0 : 2));
  } catch (err) {
    const payload = err.factoryFailure ?? { ok: false, error: err.message };
    console.error(JSON.stringify(payload, null, 2));
    process.exit(1);
  }
}
