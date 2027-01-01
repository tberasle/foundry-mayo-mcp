import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getImageDimensions } from "../dist/image-utils.js";
import { markdownToFoundryHtml } from "../dist/markdown.js";
import { validateBlueprint, validateFragment, normalizeBlueprint, fillDarkPockets, analyzePlayableFloorLighting, SAVE_BRIEF_PAGE_NAME } from "./factory/lib/schema.mjs";
import { snapWallsToInk } from "./factory/lib/snap-walls.mjs";
import { snapRegionsToBodies } from "./factory/lib/snap-regions.mjs";
import { assembleBlueprint } from "./factory/assemble-spec.mjs";
import { gatherContext, filterHandoffBriefForStar } from "./factory/gather-context.mjs";
import { auditWorld } from "./factory/audit-world.mjs";
import { auditSector, formatSectorAuditMarkdown, formatSectorAuditSummary, querySectorAudit } from "./factory/audit-sector.mjs";
import { applySectorPostProcess, linkFirstTextMatch, replaceTextInHtml, parsePagesFromMarkdown } from "./factory/apply-sector-postprocess.mjs";
import { upsertCompendiumCacheEntries, searchCompendiumEntries, batchSearchCompendium } from "./query-compendium.mjs";
import { upsertCampaignGraph } from "./factory/lib/graph.mjs";
import { applySessionUpdates } from "./factory/apply-session-updates.mjs";
import { pullSceneToFragment } from "./factory/pull-scene.mjs";
import {
  clearEnsuredDirsCache,
  ensureDirectory
} from "../../foundry-module/scripts/utils.mjs";
import { noteHandlers } from "../../foundry-module/scripts/handlers/notes.mjs";
import { compendiumHandlers } from "../../foundry-module/scripts/handlers/compendiums.mjs";
import { rolltableHandlers } from "../../foundry-module/scripts/handlers/rolltables.mjs";
import { actorHandlers } from "../../foundry-module/scripts/handlers/actors.mjs";
import { regionHandlers } from "../../foundry-module/scripts/handlers/regions.mjs";
import { worldHandlers } from "../../foundry-module/scripts/handlers/world.mjs";
import { sceneHandlers } from "../../foundry-module/scripts/handlers/scenes.mjs";
import { journalHandlers } from "../../foundry-module/scripts/handlers/journals.mjs";
import { tokenHandlers } from "../../foundry-module/scripts/handlers/tokens.mjs";
import { transitApi } from "../../foundry-module/scripts/transit-engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
import { FoundryProxyClient, isTransientBridgeError } from "./foundry-client.mjs";
import {
  collectSpecRefRegistry,
  extractDollarRef,
  extractRefs,
  renderRefsForMarkdown,
  resolveDollarRef,
  resolveRefsToUuid
} from "./factory/lib/refs.mjs";
import { buildReviewDocs } from "./factory/build-review.mjs";
import { compileBlueprint } from "./factory/apply-blueprint.mjs";
import { hashFileSha256, readExistingManifest, readJsonFile, writeManifest } from "./factory/lib/manifest.mjs";
import {
  collectSessionBundle,
  findLastProcessedMarker,
  formatTelemetryMarkdown
} from "./factory/collect-session.mjs";

// Minimal valid 1x1 PNG buffer so getImageDimensions() succeeds on real temp files
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

const tempRoots = [];
function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-factory-test-"));
  tempRoots.push(dir);
  fs.mkdirSync(path.join(dir, "mcp-server"), { recursive: true });
  fs.mkdirSync(path.join(dir, "campaign-notes", "maps", "systems", "test-sys"), { recursive: true });
  fs.mkdirSync(path.join(dir, "campaign-notes", "portraits"), { recursive: true });
  fs.mkdirSync(path.join(dir, "campaign-notes", "tokens"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".agents", "skills", "create-star-system", "references"), { recursive: true });

  fs.writeFileSync(path.join(dir, "campaign-notes", "maps", "systems", "test-sys", "sys.png"), TINY_PNG);
  fs.writeFileSync(path.join(dir, "campaign-notes", "maps", "systems", "test-sys", "deck.png"), TINY_PNG);
  fs.writeFileSync(path.join(dir, "campaign-notes", "portraits", "boss.png"), TINY_PNG);
  fs.writeFileSync(path.join(dir, "campaign-notes", "tokens", "boss_tok.png"), TINY_PNG);

  fs.writeFileSync(
    path.join(dir, ".agents", "skills", "create-star-system", "references", "spatial-audio-catalog.md"),
    "| Space | `modules/gAudioBundle-1/src/Ambiences%20Space/Space_01.ogg` |\n"
  );
  fs.writeFileSync(
    path.join(dir, ".agents", "skills", "create-star-system", "references", "music-playlist-catalog.md"),
    "| Star | `modules/tabletop-rpg-music/music/WanderingStars.mp3` | `AstralSea.mp3` |\n"
  );
  return dir;
}

function makeValidSystemSpec() {
  return {
    schemaVersion: 1,
    kind: "star-system",
    name: "Test Reach",
    slug: "test-reach",
    plotSpine: {
      summary: "Test premise featuring @REF[actor:boss] holding @REF[loot:core_key].",
      bullets: ["Check @REF[scene:deck] for the ambush."]
    },
    folders: [
      { path: "Generated Systems/Uncharted Frontier/Test Reach", types: ["Scene", "JournalEntry", "Actor"], color: "#2b5f8c" }
    ],
    loot: [
      {
        key: "core_key",
        name: "Core Keycard",
        mode: "upsert",
        type: "loot",
        folderPath: "Loot/Keys",
        description: "Opens the vault on @REF[scene:deck].",
        price: 100
      },
      {
        key: "med_kit",
        name: "Medkit",
        mode: "existing",
        uuid: "Compendium.dnd5e.items.Item.abc123"
      }
    ],
    actors: [
      {
        key: "grunt",
        name: "Generic Orc",
        category: 1,
        mode: "import",
        uuid: "Compendium.world.darkmatter-generated.Actor.orc1"
      },
      {
        key: "boss",
        name: "Captain Vex",
        category: 3,
        mode: "custom",
        portraitLocalPath: "campaign-notes/portraits/boss.png",
        tokenLocalPath: "campaign-notes/tokens/boss_tok.png",
        disposition: -1,
        compendiumItemUuids: ["$loot.core_key", "Compendium.dnd5e.items.Item.xyz"],
        shorthand: { cr: 3, hp: 50, ac: 15, biography: "Guards @REF[scene:deck]." },
        actions: [{ name: "Blaster", kind: "rwak", description: "Fires **plasma** bolt." }],
        archive: { enabled: true, genericName: "Pirate Captain" }
      }
    ],
    scenes: [
      {
        key: "system",
        name: "Test Reach (System)",
        role: "system",
        tier: "SPACE-SYSTEM",
        localMapPath: "campaign-notes/maps/systems/test-sys/sys.png",
        globalLight: true,
        darkness: 0,
        needsSceneSizeUpdate: true,
        sceneDims: { width: 12000, height: 12000 },
        tokens: [{ actorKey: "grunt", x: 0.3, y: 0.4, disposition: -1, hidden: false }],
        notes: [{ preset: "area", label: "Jump Buoy", x: 0.15, y: 0.5, description: "Arrival point. Roll @REF[table:rumors]." }],
        sounds: [{ path: "modules/gAudioBundle-1/src/Ambiences%20Space/Space_01.ogg", x: 0.5, y: 0.5, radius: 140, volume: 0.15, walls: false }],
        musicTrack: "System Theme"
      },
      {
        key: "deck",
        name: "Raider Deck",
        role: "interior",
        tier: "M",
        localMapPath: "campaign-notes/maps/systems/test-sys/deck.png",
        globalLight: false,
        darkness: 0.85,
        gridDistance: 5,
        gridSize: 100,
        sceneDims: { width: 2000, height: 2000 },
        polylines: [
          { type: "wall", closed: true, points: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]] },
          { type: "locked-door", points: [[0.45, 0.1], [0.55, 0.1]] }
        ],
        lights: [
          { preset: "beacon-cyan", x: 0.25, y: 0.5 },
          { preset: "ceiling", x: 0.65, y: 0.5 }
        ],
        tokens: [
          { actorKey: "boss", x: 0.65, y: 0.5, disposition: -1, hidden: true },
          { actorKey: "grunt", name: "Deck Guard", x: 0.25, y: 0.5, disposition: -1, hidden: false }
        ],
        notes: [
          { preset: "start", label: "Airlock Entry", x: 0.25, y: 0.5, description: "Entry from @REF[scene:system]." },
          { preset: "loot", label: "Captain Locker", x: 0.72, y: 0.45, dc: "DC 14", description: "Contains @REF[loot:core_key]{Vault Key} and @REF[loot:med_kit]." }
        ],
        musicTrack: "Combat Alt"
      }
    ],
    links: [
      {
        fromSceneKey: "system",
        toSceneKey: "deck",
        fromName: "Board Raider",
        toName: "Exit to System",
        fromZone: { type: "ellipse", x: 0.5, y: 0.5, radiusX: 0.05, radiusY: 0.05 },
        toZone: { type: "rectangle", x: 0.25, y: 0.5, width: 0.08, height: 0.08 },
        transitMode: "ship-to-crew"
      }
    ],
    journals: [
      {
        key: "dossier",
        name: "Test Reach — Dossier",
        role: "dossier",
        pages: [{ name: "Overview", content: "See @REF[journal:handout], @REF[actor:boss], and @REF[table:rumors]." }]
      },
      {
        key: "handout",
        name: "Test Reach — Sensor Scan",
        role: "handout",
        gmOnly: false,
        pages: [{ name: "Telemetry", content: "Scanning @REF[scene:system]." }]
      }
    ],
    rollTables: [
      {
        key: "rumors",
        name: "Test Reach — Rumors",
        description: "Rumors near @REF[scene:system].",
        results: [{ name: "Key Hint", text: "Find @REF[loot:core_key].", weight: 1, documentUuid: "$loot.core_key" }]
      }
    ],
    playlist: {
      name: "Test Reach — Soundtrack",
      sounds: [
        { name: "System Theme", path: "modules/tabletop-rpg-music/music/WanderingStars.mp3", volume: 0.14 },
        { name: "Combat Alt", path: "modules/tabletop-rpg-music/music/AstralSea.mp3", volume: 0.16 }
      ]
    }
  };
}

test.after(() => {
  for (const d of tempRoots) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on Windows
    }
  }
});

test("1. Schema normalization & valid star-system + ship-interior specs pass", () => {
  const repoRoot = makeTempRepo();
  const sysSpec = makeValidSystemSpec();
  const res = validateBlueprint(sysSpec, { repoRoot });
  assert.equal(res.ok, true, `Expected valid spec, got errors: ${res.errors.join("; ")}`);
  assert.equal(res.errors.length, 0);
  assert.equal(res.normalized.batch, "system-test-reach");
  assert.equal(res.normalized.rootFolder, "Generated Systems/Uncharted Frontier/Test Reach");
  assert.equal(res.stats.walls, 5); // 4 closed square + 1 locked door
  assert.equal(res.stats.lights, 2);

  // Ship interior spec
  const shipSpec = {
    schemaVersion: 1,
    kind: "ship-interior",
    name: "MV Test Runner",
    slug: "mv-test-runner",
    ship: {
      manufacturer: "Miscellaneous",
      shipClass: "mega-transport",
      state: "derelict"
    },
    scenes: [
      {
        key: "deck1",
        name: "Deck 1",
        role: "ship-deck",
        tier: "M",
        deckNumber: 1,
        localMapPath: "campaign-notes/maps/systems/test-sys/deck.png",
        globalLight: false,
        darkness: 0.9,
        sceneDims: { width: 2000, height: 2000 },
        lights: [{ preset: "beacon-amber", x: 0.5, y: 0.5 }],
        notes: [{ preset: "start", label: "Airlock", x: 0.5, y: 0.5, description: "Boarding point." }]
      }
    ]
  };
  const shipRes = validateBlueprint(shipSpec, { repoRoot });
  assert.equal(shipRes.ok, true, shipRes.errors.join("; "));
  assert.equal(shipRes.normalized.batch, "ship-mv-test-runner");
  assert.equal(shipRes.normalized.rootFolder, "Ship Interiors/Miscellaneous/MV Test Runner");
});

test("2. Linter catches folder depth, bad coords, stacked tokens, dark pockets, bad presets/audio, dangling refs, unreachable scenes, and missing files", () => {
  const repoRoot = makeTempRepo();
  const bad = makeValidSystemSpec();
  bad.scenes[0].folderPath = "L1/L2/L3/L4/L5";
  bad.scenes[0].tokens.push({ actorKey: "grunt", x: 0.31, y: 0.41 }); // dist ~0.014 < 0.03
  bad.scenes[0].tokens.push({ actorKey: "missing_actor", x: 1.5, y: -0.2 });
  bad.scenes[0].weather = "acidRain";
  bad.scenes[0].musicTrack = "Nonexistent Track";
  bad.scenes[0].sounds.push({ path: "modules/gAudioBundle-1/src/Fake.ogg", x: 0.5, y: 0.5 });
  bad.scenes[1].polylines.push({ type: "force-field", points: [[0.1, 0.1], [0.2, 0.2]] });
  bad.scenes[1].lights = []; // dark pocket violation
  bad.scenes[1].notes.push({ preset: "invalid_note", label: "Bad", x: 0.2, y: 0.2, description: "@REF[loot:nope]" });
  bad.scenes[1].notes.push({ preset: "area", label: "Also bad", x: 0.4, y: 0.4, description: "@REF[bogus:x]" });
  bad.actors[1].compendiumItemUuids.push("$loot.nope");
  bad.links = []; // deck becomes unreachable
  bad.scenes.push({
    key: "ghost",
    name: "Ghost Map",
    localMapPath: "campaign-notes/maps/systems/test-sys/does-not-exist.png",
    globalLight: true
  });

  const res = validateBlueprint(bad, { repoRoot });
  assert.equal(res.ok, false);
  const joined = res.errors.join("\n");
  assert.match(joined, /exceeding Foundry's max depth of 4/);
  assert.match(joined, /stacked tokens/);
  assert.match(joined, /unknown actorKey "missing_actor"/);
  assert.match(joined, /out of range \[0, 1\]/);
  assert.match(joined, /invalid weather "acidRain"/);
  assert.match(joined, /does not match any sound name/);
  assert.match(joined, /not found in spatial-audio-catalog\.md/);
  assert.match(joined, /invalid wall preset "force-field"/);
  assert.match(joined, /globalLight is false but scene has 0 lights/);
  assert.match(joined, /invalid note preset "invalid_note"/);
  assert.match(joined, /dangling reference "@REF\[loot:nope\]"/);
  assert.match(joined, /unknown @REF kind "bogus"/);
  assert.match(joined, /dangling \$ref "\$loot\.nope"/);
  assert.match(joined, /unreachable from entry scene/);
  assert.match(joined, /file not found.*does-not-exist\.png/);

  // Verify customPath: true + allowOverlap: true + standalone: true bypass cleanly
  const overrideSpec = makeValidSystemSpec();
  overrideSpec.scenes[0].sounds[0] = { path: "custom/my_loop.ogg", customPath: true, x: 0.5, y: 0.5 };
  overrideSpec.scenes[0].tokens.push({ actorKey: "grunt", x: 0.305, y: 0.4, allowOverlap: true });
  overrideSpec.links = [];
  overrideSpec.scenes[1].standalone = true;
  const ovRes = validateBlueprint(overrideSpec, { repoRoot });
  assert.equal(ovRes.ok, true, ovRes.errors.join("; "));
});

test("3. Symbolic @REF and $ref parsing, Markdown rendering, and @UUID resolution", () => {
  const spec = normalizeBlueprint(makeValidSystemSpec());
  const reg = collectSpecRefRegistry(spec);
  const sample = "Loot @REF[loot:core_key]{Master Key} and @REF[actor:boss] inside @REF[scene:deck].";
  const refs = extractRefs(sample);
  assert.equal(refs.length, 3);
  assert.deepEqual(extractDollarRef("$loot.core_key"), { kind: "loot", key: "core_key" });
  assert.equal(extractDollarRef("Compendium.dnd5e.items.Item.1"), null);

  const md = renderRefsForMarkdown(sample, reg);
  assert.equal(md, "Loot **Master Key** and **Captain Vex** *(Actor)* inside **Raider Deck** *(Scene)*.");
  assert.equal(md.includes("@REF["), false);

  const resolved = {
    loot: new Map([["core_key", { name: "Core Keycard", uuid: "Compendium.world.darkmatter-generated-loot.Item.L1" }]]),
    actor: new Map([["boss", { name: "Captain Vex", uuid: "Actor.A1" }]]),
    scene: new Map([["deck", { name: "Raider Deck", uuid: "Scene.S2" }]]),
    table: new Map(),
    journal: new Map()
  };
  const out = resolveRefsToUuid(sample, resolved);
  assert.equal(
    out,
    "Loot @UUID[Compendium.world.darkmatter-generated-loot.Item.L1]{Master Key} and @UUID[Actor.A1]{Captain Vex} inside @UUID[Scene.S2]{Raider Deck}."
  );
  assert.equal(resolveDollarRef("$loot.core_key", resolved), "Compendium.world.darkmatter-generated-loot.Item.L1");
  assert.throws(() => resolveRefsToUuid("Broken @REF[loot:missing]", resolved), /Unresolved symbolic @REF/);
});

test("4. buildReviewDocs generates README, per-map pages, and staged artifact with carousel", () => {
  const repoRoot = makeTempRepo();
  const artifactDir = path.join(repoRoot, "artifact");
  const spec = makeValidSystemSpec();

  const res = buildReviewDocs(spec, { repoRoot, artifactDir });
  assert.equal(res.perMapPages.length, 2);
  assert.ok(fs.existsSync(res.readmePath));
  assert.ok(fs.existsSync(res.artifactPath));
  assert.equal(res.stagedAssetsCount, 4); // 2 maps + 1 portrait + 1 token

  const readme = fs.readFileSync(res.readmePath, "utf8");
  assert.ok(readme.includes("Captain Vex"));
  assert.ok(readme.includes("Core Keycard"));
  assert.equal(readme.includes("@REF["), false);

  const deckMd = fs.readFileSync(res.perMapPages[1].path, "utf8");
  assert.ok(deckMd.includes("**Vault Key**"));
  assert.ok(deckMd.includes("locked-door: 1"));
  assert.equal(deckMd.includes("@REF["), false);

  const artifact = fs.readFileSync(res.artifactPath, "utf8");
  assert.ok(artifact.includes("````carousel"));
  assert.ok(artifact.includes("<!-- slide -->"));
  assert.ok(artifact.includes("Custom Actor Cast Preview"));
  assert.equal(artifact.includes("@REF["), false);
});

test("5. compileBlueprint dry-run plan, mock live execution order, @UUID wiring, manifest, and rollback error", async () => {
  const repoRoot = makeTempRepo();
  const spec = makeValidSystemSpec();

  // Dry run
  const dry = await compileBlueprint(spec, null, { repoRoot, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.operationCount > 15);
  assert.ok(dry.operations.some((o) => o.action === "compendiums.upsert_item"));
  assert.ok(dry.operations.some((o) => o.action === "regions.link_scenes"));

  // Mock client live run
  const calls = [];
  let seq = 1;
  const mockClient = {
    async uploadFile(localPath, opts) {
      calls.push({ action: "uploadFile", localPath: path.basename(localPath), targetDir: opts.targetDir });
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      calls.push({ action, params });
      const id = `ID${seq++}`;
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights": return { createdCount: params.polylines?.length ?? params.lights?.length ?? 0 };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds": return { createdCount: params.sounds.length };
        case "playlists.manage": return { playlist: { id } };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  };

  const live = await compileBlueprint(spec, mockClient, { repoRoot });
  assert.equal(live.ok, true);
  assert.ok(fs.existsSync(live.manifestPath));

  // Ensure folders.create never used type "Playlist"
  const folderCalls = calls.filter((c) => c.action === "folders.create");
  assert.ok(folderCalls.every((c) => c.params.type !== "Playlist"));

  // Ensure sceneDims are passed directly to scenes.create (no redundant scenes.update for needsSceneSizeUpdate)
  const sceneCreateCalls = calls.filter((c) => c.action === "scenes.create");
  assert.equal(sceneCreateCalls.length, 2);
  assert.equal(sceneCreateCalls[0].params.width, 12000);
  assert.equal(sceneCreateCalls[0].params.height, 12000);
  assert.equal(sceneCreateCalls[1].params.width, 2000);
  assert.equal(sceneCreateCalls[1].params.height, 2000);
  const sceneUpdates = calls.filter((c) => c.action === "scenes.update");
  assert.equal(
    sceneUpdates.filter((c) => c.params.updates?.width !== undefined || c.params.updates?.height !== undefined).length,
    0
  );
  assert.equal(sceneUpdates.length, 2);
  for (const su of sceneUpdates) {
    assert.match(String(su.params.updates.journal), /^NJ_/);
    assert.equal(su.params.updates.journalEntryPage, null);
  }

  // Ensure $loot.core_key resolved to real compendium UUID on custom actor
  const actorCreate = calls.find((c) => c.action === "actors.create");
  assert.ok(actorCreate.params.compendiumItemUuids[0].startsWith("Compendium.world.darkmatter-generated-loot.Item."));
  assert.equal(actorCreate.params.batch, "system-test-reach");

  // Ensure gmOnly: false sets ownership { default: 2 } while gmOnly: true omits ownership, and batch/source tags propagate
  const journalCalls = calls.filter((c) => c.action === "journals.create");
  assert.equal(journalCalls[0].params.ownership, undefined);
  assert.deepEqual(journalCalls[1].params.ownership, { default: 2 });
  assert.equal(journalCalls[0].params.batch, "system-test-reach");
  assert.equal(journalCalls[0].params.source, "create-star-system");

  // Ensure @REF[journal:handout] resolved in 2nd-pass journals.upsert_page
  const upsertPage = calls.find((c) => c.action === "journals.upsert_page");
  assert.ok(upsertPage);
  assert.match(upsertPage.params.contentHtml, /@UUID\[JournalEntry\.ID\d+\]\{Test Reach — Sensor Scan\}/);

  // Ensure notes.place received HTML with resolved @UUID and batch/source provenance
  const deckNotesCall = calls.filter((c) => c.action === "notes.place")[1];
  assert.match(deckNotesCall.params.notes[1].contentHtml, /@UUID\[Compendium\.world\.darkmatter-generated-loot\.Item\./);
  assert.equal(deckNotesCall.params.batch, "system-test-reach");
  assert.equal(deckNotesCall.params.source, "create-star-system");

  // Ensure failure produces clean rollback hint
  const failingClient = {
    uploadFile: mockClient.uploadFile,
    async request(action, params) {
      if (action === "actors.create") throw new Error("Simulated Foundry failure");
      return mockClient.request(action, params);
    }
  };
  await assert.rejects(
    () => compileBlueprint(spec, failingClient, { repoRoot }),
    (err) => {
      assert.equal(err.factoryFailure.failedStep, "actors");
      assert.match(err.factoryFailure.rollbackHint, /foundry_cleanup_generated\(\{ batch: "system-test-reach"/);
      assert.ok(err.factoryFailure.createdSoFar.scenes.length === 2);
      return true;
    }
  );
});

test("6. collect-session marker detection and telemetry Markdown formatting", () => {
  const entries = [
    { type: "session.marker", label: "Session 1 Processed", isoTime: "2026-12-01T00:00:00.000Z" },
    { type: "scene.activate", label: "Station Alpha", isoTime: "2026-12-08T01:00:00.000Z" },
    { type: "session.marker", label: "Session 2 Processed", isoTime: "2026-12-15T05:00:00.000Z" }
  ];
  const marker = findLastProcessedMarker(entries);
  assert.equal(marker.sessionNumber, 2);
  assert.equal(marker.label, "Session 2 Processed");

  const md = formatTelemetryMarkdown({
    session: 3,
    collectedAt: "2026-12-22T20:00:00.000Z",
    sinceIso: marker.isoTime,
    marker,
    world: { world: { title: "Test Campaign" }, activeScene: { name: "Station Alpha" }, foundryVersion: "14" },
    sessionLog: { events: [{ type: "transit" }], summary: { scenesVisited: ["Station Alpha"], transits: [{}], combats: [] } },
    changedDocs: { documents: [{ type: "JournalEntry", name: "Atlas", id: "J1", changedPages: [{ name: "Factions" }] }] },
    chat: [{ speaker: "Pilot" }],
    partyStates: [
      { id: "p1", name: "Scout", type: "character", hp: { value: 24, max: 30, temp: 2 }, currency: { cr: 450 }, statuses: ["inspired"] },
      { id: "s1", name: "Star Runner", type: "mage-hand-press-dark-matter.ship", hp: { value: 100, max: 100 }, currency: { cr: 0 }, ship: { sp: { value: 10, max: 12 }, slots: { value: 14, max: 18 } } }
    ],
    modifiedFiles: [{ path: "campaign-notes/SESSION2_SANDBOX.md", modifiedAt: "2026-12-20T00:00:00.000Z", bytes: 1234 }],
    graphSummary: "Campaign: Test Campaign (through Session 2)",
    sectorSummaries: { "frontier-sector": "{\"sectorCode\":\"S01\"}" }
  });

  assert.ok(md.includes("# Session 3 — Collected Foundry Telemetry"));
  assert.ok(md.includes("Scout"));
  assert.ok(md.includes("SP 10/12"));
  assert.ok(md.includes("pages: Factions"));
  assert.ok(md.includes("SESSION2_SANDBOX.md"));
});

test("7. collectSessionBundle filters PCs strictly and auto-selects player-owned ship", async () => {
  const repoRoot = makeTempRepo();
  const outDir = path.join(repoRoot, "session-out");
  const pcActors = [
    { id: "pc1", name: "Scout", type: "character", folder: "PCs" },
    { id: "npc1", name: "Quest Giver", type: "character", folder: "NPCs" },
    { id: "npc2", name: "Dock Guard", type: "npc", folder: "NPCs" }
  ];
  const allActors = [
    ...pcActors,
    { id: "ship1", name: "Star Runner", type: "mage-hand-press-dark-matter.ship", folder: "Ships", hasPlayerOwner: true },
    { id: "ship2", name: "Enemy Cruiser", type: "mage-hand-press-dark-matter.ship", folder: "NPCs/Fleet", hasPlayerOwner: false },
    { id: "ship3", name: "Root Hull", type: "mage-hand-press-dark-matter.ship", folder: null, hasPlayerOwner: false }
  ];

  const requestedActorIds = [];
  const makeMockClient = (actorsList) => ({
    async request(action, params) {
      switch (action) {
        case "world.session_log":
          return {
            events: [{ type: "session.marker", label: "Session 1 Processed", isoTime: "2026-12-10T00:00:00.000Z" }],
            summary: null
          };
        case "world.status":
          return { world: { title: "Test Campaign" }, activeScene: { name: "Station Alpha" }, foundryVersion: "14" };
        case "world.list_changed":
          return { count: 0, documents: [] };
        case "chat.list":
          return [];
        case "actors.list": {
          let list = actorsList;
          if (params?.type) list = list.filter((a) => a.type === params.type);
          if (params?.folderPath) {
            const q = params.folderPath.toLowerCase();
            list = list.filter((a) => String(a.folder ?? "").toLowerCase().includes(q));
          }
          return list;
        }
        case "actors.search": {
          const q = String(params?.query ?? "").toLowerCase();
          return actorsList.filter((a) => a.name.toLowerCase().includes(q));
        }
        case "actors.get": {
          requestedActorIds.push(params.actorId);
          const found = actorsList.find((a) => a.id === params.actorId || a.name === params.actorId);
          return { id: found.id, name: found.name, type: found.type, hp: { value: 10, max: 10 }, currency: { cr: 0 } };
        }
        default:
          throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  });

  // Case A: player-owned ship is preferred over enemy & unfoldered ships; NPCs excluded even if type === "character"
  const resA = await collectSessionBundle(makeMockClient(allActors), { repoRoot, outDir, pcFolder: "PCs" });
  assert.equal(resA.ok, true);
  assert.equal(resA.session, 2);
  assert.deepEqual(requestedActorIds.sort(), ["pc1", "ship1"]);

  // Case B: fallback to unfoldered root ship when no ship has player owner or PC folder
  requestedActorIds.length = 0;
  const fallbackActors = [
    { id: "pc1", name: "Scout", type: "character", folder: "PCs" },
    { id: "ship2", name: "Enemy Cruiser", type: "mage-hand-press-dark-matter.ship", folder: "NPCs/Fleet", hasPlayerOwner: false },
    { id: "ship3", name: "Root Hull", type: "mage-hand-press-dark-matter.ship", folder: null, hasPlayerOwner: false }
  ];
  const resB = await collectSessionBundle(makeMockClient(fallbackActors), { repoRoot, outDir, pcFolder: "PCs" });
  assert.equal(resB.ok, true);
  assert.deepEqual(requestedActorIds.sort(), ["pc1", "ship3"]);

  // Case C: nested pcFolder ("Campaign/PCs") matches leaf folder name "PCs" without matching "NPCs"
  requestedActorIds.length = 0;
  const nestedClient = {
    async request(action, params) {
      if (action === "actors.list" && params?.folderPath === "Campaign/PCs") {
        // Simulate Foundry leaf-only folder names returned by BaseSystemAdapter.summarizeActor
        return allActors.filter((a) => ["PCs", "NPCs"].includes(a.folder));
      }
      return makeMockClient(allActors).request(action, params);
    }
  };
  const resC = await collectSessionBundle(nestedClient, { repoRoot, outDir, pcFolder: "Campaign/PCs" });
  assert.equal(resC.ok, true);
  assert.deepEqual(requestedActorIds.sort(), ["pc1", "ship1"]);
});

test("8. readJsonFile and manifest helpers handle UTF-8 BOM JSON cleanly", () => {
  const repoRoot = makeTempRepo();
  const manifestPath = path.join(repoRoot, "campaign-notes", "systems", "test-bom.json");
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const originalCreatedAt = "2026-12-01T12:00:00Z";
  fs.writeFileSync(
    manifestPath,
    "\uFEFF" + JSON.stringify({ schemaVersion: 2, slug: "test-bom", createdAt: originalCreatedAt }, null, 2),
    "utf8"
  );

  const parsed = readJsonFile(manifestPath);
  assert.equal(parsed.slug, "test-bom");
  assert.equal(parsed.createdAt, originalCreatedAt);

  const existing = readExistingManifest(manifestPath);
  assert.equal(existing?.createdAt, originalCreatedAt);

  const { data } = writeManifest(
    { kind: "star-system", name: "Test BOM", slug: "test-bom", batch: "system-test-bom", rootFolder: "Generated Systems/Test BOM" },
    { folders: [], scenes: [], journals: [], actors: [], loot: [], rollTables: [], links: [], playlist: null },
    repoRoot
  );
  assert.equal(data.createdAt, originalCreatedAt);
  const writtenRaw = fs.readFileSync(manifestPath, "utf8");
  assert.equal(writtenRaw.startsWith("\uFEFF"), false);
});

test("9. Maw Station enforcement, review rendering, and Maw Portal regions.link_scenes wiring", async () => {
  const repoRoot = makeTempRepo();
  const sectorDir = path.join(repoRoot, "campaign-notes", "sectors", "test-sector");
  fs.mkdirSync(sectorDir, { recursive: true });
  fs.writeFileSync(
    path.join(sectorDir, "sector.json"),
    JSON.stringify(
      {
        sectorCode: "S99",
        sectorName: "Test Sector",
        slug: "test-sector",
        foundry: { sceneId: "SECTOR_SCENE_1" },
        stars: [
          {
            id: "test-maw",
            name: "TEST MAW",
            x: 0.4,
            y: 0.5,
            tier: "maw",
            maw: true
          }
        ],
        lanes: []
      },
      null,
      2
    ),
    "utf8"
  );

  // Missing sector.mawPortalLink MUST fail validation
  const missingMawSpec = makeValidSystemSpec();
  missingMawSpec.sector = {
    sectorSlug: "test-sector",
    sectorName: "Test Sector",
    starId: "test-maw",
    rerenderChart: false,
    updateSectorScene: false
  };
  const badRes = validateBlueprint(missingMawSpec, { repoRoot });
  assert.equal(badRes.ok, false);
  assert.match(badRes.errors.join("\n"), /requires sector\.mawPortalLink/);

  // Adding sector.mawPortalLink MUST pass validation, render in review MD, appear in dry-run, and wire link_scenes live
  const mawSpec = makeValidSystemSpec();
  mawSpec.scenes[0].notes.push({
    preset: "area",
    label: "Golden Maw Portal Vortex",
    x: 0.62,
    y: 0.5,
    description: "Fly straight into the fanged jaws for inter-sector Maw transit."
  });
  mawSpec.sector = {
    sectorSlug: "test-sector",
    sectorName: "Test Sector",
    starId: "test-maw",
    rerenderChart: false,
    updateSectorScene: false,
    mawPortalLink: {
      fromSceneKey: "system",
      fromName: "Enter Maw Portal → Test Sector",
      fromZone: { type: "ellipse", coordMode: "normalized", x: 0.62, y: 0.5, radiusX: 0.06, radiusY: 0.06 },
      color: "#f59e0b"
    }
  };

  mawSpec.scenes[1].autoFillLights = true;
  const goodRes = validateBlueprint(mawSpec, { repoRoot });
  assert.equal(goodRes.ok, true, goodRes.errors.join("; "));
  assert.equal(goodRes.warnings.length, 0, goodRes.warnings.join("; "));

  const review = buildReviewDocs(mawSpec, { repoRoot });
  const sysMd = fs.readFileSync(review.perMapPages[0].path, "utf8");
  assert.match(sysMd, /Maw Portal Vortex/);
  assert.match(sysMd, /Enter Maw Portal → Test Sector/);
  const readme = fs.readFileSync(review.readmePath, "utf8");
  assert.match(readme, /Maw Portal vortex on `system`/);

  const dry = await compileBlueprint(mawSpec, null, { repoRoot, dryRun: true });
  assert.ok(dry.operations.some((o) => o.summary.includes("Wire Maw Portal Vortex")));

  const linkCalls = [];
  let seq = 1;
  const mockClient = {
    async uploadFile(localPath, opts) {
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      const id = `M${seq++}`;
      if (action === "regions.link_scenes") {
        linkCalls.push(params);
        return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
      }
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights": return { createdCount: 1 };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds": return { createdCount: params.sounds.length };
        case "playlists.manage": return { playlist: { id } };
        default: throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  };

  const live = await compileBlueprint(mawSpec, mockClient, { repoRoot });
  assert.equal(live.ok, true);
  const mawCall = linkCalls.find((c) => c.toSceneId === "SECTOR_SCENE_1");
  assert.ok(mawCall, "Expected regions.link_scenes call targeting SECTOR_SCENE_1");
  assert.equal(mawCall.transitMode, "ship-to-ship");
  assert.equal(mawCall.bidirectional, false);
  assert.equal(mawCall.color, "#f59e0b");
  assert.equal(mawCall.choice, true);
});

test("10. Light washout linter warning & globalLight outdoor accent scaling in compileBlueprint", async () => {
  const repoRoot = makeTempRepo();
  const spec = makeValidSystemSpec();
  // Add an explicit high-alpha light on a globalLight: true scene -> warning expected
  spec.scenes[0].globalLight = true;
  spec.scenes[0].lights = [
    { preset: "beacon-amber", x: 0.3, y: 0.3 },
    { preset: "beacon-cyan", x: 0.7, y: 0.7, alpha: 0.45 }
  ];
  const valRes = validateBlueprint(spec, { repoRoot });
  assert.equal(valRes.ok, true);
  assert.ok(valRes.warnings.some((w) => w.includes("may wash out map artwork")));

  // Mock compileBlueprint and verify outdoor accent scaling vs indoor preset expansion
  const lightCalls = [];
  let seq = 1;
  const mockClient = {
    async uploadFile(localPath, opts) {
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      const id = `L${seq++}`;
      if (action === "scenes.walls_lights" && params.operation === "addLights") {
        lightCalls.push(params);
        return { createdCount: params.lights.length };
      }
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights": return { createdCount: 1 };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds": return { createdCount: params.sounds.length };
        case "playlists.manage": return { playlist: { id } };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  };

  await compileBlueprint(spec, mockClient, { repoRoot });
  assert.equal(lightCalls.length, 2);
  // Scene 0 (globalLight: true): beacon-amber scaled down; explicit alpha 0.45 preserved
  const outdoorAmber = lightCalls[0].lights[0];
  assert.equal(outdoorAmber.alpha, 0.1); // min(0.12, 0.16*0.65 = 0.104 -> 0.1)
  assert.equal(outdoorAmber.bright, 11); // Math.round(15*0.7)
  assert.equal(outdoorAmber.dim, 24); // Math.round(32*0.75)
  assert.equal(outdoorAmber.attenuation, 0.65);
  assert.equal(outdoorAmber.luminosity, 0.35);
  assert.equal(lightCalls[0].lights[1].alpha, 0.45);
  // Scene 1 (globalLight: false): explicit indoor preset values passed straight through
  const indoorCyan = lightCalls[1].lights[0];
  assert.equal(indoorCyan.alpha, 0.16);
  assert.equal(indoorCyan.bright, 15);
  assert.equal(indoorCyan.dim, 32);
});

test("11. Forward @REF[actor:...] resolves on 2nd pass via actors.update and re-archives", async () => {
  const repoRoot = makeTempRepo();
  const spec = makeValidSystemSpec();
  // Put custom actor "alpha" (archived) BEFORE custom actor "beta" and reference @REF[actor:beta]
  spec.actors = [
    {
      key: "alpha",
      name: "Inspector Alpha",
      mode: "custom",
      portraitLocalPath: "campaign-notes/portraits/boss.png",
      tokenLocalPath: "campaign-notes/tokens/boss_tok.png",
      shorthand: { cr: 2, biography: "Secretly bribed by @REF[actor:beta]." },
      archive: { enabled: true, genericName: "Corrupt Inspector" }
    },
    {
      key: "beta",
      name: "Fixer Beta",
      mode: "custom",
      portraitLocalPath: "campaign-notes/portraits/boss.png",
      tokenLocalPath: "campaign-notes/tokens/boss_tok.png",
      shorthand: { cr: 1, biography: "Works with @REF[actor:alpha]." },
      archive: { enabled: false }
    },
    {
      key: "grunt",
      name: "Generic Orc",
      category: 1,
      mode: "import",
      uuid: "Compendium.world.darkmatter-generated.Actor.orc1"
    }
  ];
  // Remap boss token in scene 1 to beta
  spec.scenes[1].tokens[0].actorKey = "beta";
  // Remap dossier journal actor ref to alpha
  spec.journals[0].pages[0].content = "See @REF[actor:alpha] and @REF[actor:beta].";
  spec.plotSpine.summary = "Features @REF[actor:alpha].";

  const valRes = validateBlueprint(spec, { repoRoot });
  assert.equal(valRes.ok, true, valRes.errors.join("; "));

  const actorUpdates = [];
  const archiveCalls = [];
  let seq = 1;
  const mockClient = {
    async uploadFile(localPath, opts) {
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      const id = `F${seq++}`;
      if (action === "actors.update") {
        actorUpdates.push(params);
        return { id: params.actorId };
      }
      if (action === "compendiums.upsert_actor") {
        archiveCalls.push(params);
        return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
      }
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights": return { createdCount: 1 };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds": return { createdCount: params.sounds.length };
        case "playlists.manage": return { playlist: { id } };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  };

  const live = await compileBlueprint(spec, mockClient, { repoRoot });
  assert.equal(live.ok, true);
  assert.equal(actorUpdates.length, 1);
  assert.match(actorUpdates[0].shorthand.biography, /@UUID\[Actor\.F\d+\]\{Fixer Beta\}/);
  // 1st archive call happened on pass 1; 2nd archive call updated the biography with resolved @UUID
  assert.equal(archiveCalls.length, 2);
  assert.match(archiveCalls[1].shorthand.biography, /@UUID\[Actor\.F\d+\]\{Fixer Beta\}/);
});

test("12. kind: 'sector' blueprint validates, builds review carousel, and syncs sector.json + verse-atlas.json", async () => {
  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "demo-sec");
  const nbrDir = path.join(repoRoot, "campaign-notes", "sectors", "old-nbr");
  fs.mkdirSync(secDir, { recursive: true });
  fs.mkdirSync(nbrDir, { recursive: true });
  fs.writeFileSync(path.join(secDir, "chart.png"), TINY_PNG);
  fs.writeFileSync(path.join(secDir, "chart_gm.png"), TINY_PNG);
  fs.writeFileSync(
    path.join(secDir, "sector.json"),
    JSON.stringify(
      {
        sectorCode: "S26",
        sectorName: "Demo Sector",
        slug: "demo-sec",
        verseLocation: {
          verseBox: [0.8, 0.7, 0.95, 0.8],
          controlType: "galactic-frontier",
          controllingFactions: ["Test Faction"],
          neighborSectors: [{ code: "S17", name: "Old Neighbor", direction: "W" }]
        },
        foundry: {},
        stars: [
          { id: "star-a", name: "STAR A", x: 0.5, y: 0.5, tier: "maw", maw: true, canon: true }
        ],
        borderGates: [
          { id: "gate-s17", name: "→ OLD (S17)", x: 0.08, y: 0.5, targetSectorCode: "S17", targetSceneId: null }
        ],
        lanes: []
      },
      null,
      2
    ),
    "utf8"
  );
  fs.writeFileSync(
    path.join(nbrDir, "sector.json"),
    JSON.stringify({ sectorCode: "S17", verseLocation: { neighborSectors: [] }, stars: [] }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        claimedCanonStars: {},
        sectors: { S17: { sectorCode: "S17", neighborSectorCodes: [] } }
      },
      null,
      2
    ),
    "utf8"
  );

  const sectorSpec = {
    schemaVersion: 1,
    kind: "sector",
    name: "Demo Sector",
    slug: "demo-sec",
    sectorMeta: {
      sectorSlug: "demo-sec",
      gmChartLocalPath: "campaign-notes/sectors/demo-sec/chart_gm.png",
      syncVerseAtlas: true,
      neighborUpdates: [
        { sectorSlug: "old-nbr", neighborEntry: { code: "S26", name: "Demo Sector", direction: "E" } }
      ]
    },
    folders: [{ path: "Generated Systems/Demo Sector", color: "#b45309", types: ["Scene", "JournalEntry", "RollTable"] }],
    scenes: [
      {
        key: "chart",
        name: "Demo Sector — Star Chart",
        role: "sector-chart",
        tier: "SPACE-SECTOR",
        localMapPath: "campaign-notes/sectors/demo-sec/chart.png",
        gridType: 0,
        gridDistance: 10,
        gridUnits: "LY",
        globalLight: true,
        darkness: 0.0,
        musicTrack: "Sector Theme",
        notes: [{ preset: "area", label: "STAR A", x: 0.5, y: 0.5, description: "Maw hub." }]
      }
    ],
    journals: [
      {
        key: "atlas",
        name: "Demo Sector — GM Sector Atlas",
        role: "atlas",
        gmOnly: true,
        pages: [{ name: "GM Overlay", type: "image", src: "$gmChart" }, { name: "Overview", content: "See @REF[scene:chart]." }]
      },
      {
        key: "handout",
        name: "Demo Sector — Astrogation Chart (Player Handout)",
        role: "handout",
        gmOnly: true,
        pages: [{ name: "Chart", type: "image", src: "$primaryChart" }, { name: "Brief", content: "Public chart." }]
      }
    ],
    rollTables: [
      { key: "enc", name: "Demo Sector — Encounters", formula: "1d2", results: [{ name: "A", range: [1, 1], description: "Test." }, { name: "B", range: [2, 2], description: "Test." }] }
    ],
    playlist: {
      name: "Demo Sector — Ambience",
      sounds: [{ name: "Sector Theme", path: "modules/tabletop-rpg-music/music/WanderingStars.mp3", volume: 0.14 }]
    },
    links: [
      {
        fromSceneKey: "chart",
        toSceneId: "NBR_SCENE_17",
        fromName: "Maw Jump → Old Neighbor (S17)",
        toName: "Maw Jump → Demo Sector (S26)",
        fromZone: { type: "ellipse", x: 0.08, y: 0.5, radiusX: 0.04, radiusY: 0.04 },
        toZone: { type: "ellipse", x: 0.6, y: 0.5, radiusX: 0.04, radiusY: 0.04 },
        transitMode: "ship-to-ship",
        color: "#a855f7"
      }
    ]
  };

  const valRes = validateBlueprint(sectorSpec, { repoRoot });
  assert.equal(valRes.ok, true, valRes.errors.join("; "));
  assert.equal(valRes.normalized.batch, "sector-demo-sec");
  assert.equal(valRes.normalized.rootFolder, "Generated Systems/Demo Sector");

  const artifactDir = path.join(repoRoot, "art-sec");
  const review = buildReviewDocs(sectorSpec, { repoRoot, artifactDir });
  assert.ok(review.artifactPath.endsWith("demo-sec_sector_review.md"));
  assert.equal(review.stagedAssetsCount, 2); // player + GM overlay

  const dry = await compileBlueprint(sectorSpec, null, { repoRoot, dryRun: true });
  assert.ok(dry.operations.some((o) => o.action === "local:verse-atlas.json"));

  const journalCalls = [];
  let seq = 1;
  const mockClient = {
    async uploadFile(localPath, opts) {
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      const id = `S${seq++}`;
      if (action === "journals.create") {
        journalCalls.push(params);
        return { id };
      }
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "playlists.manage": return { playlist: { id } };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  };

  const live = await compileBlueprint(sectorSpec, mockClient, { repoRoot });
  assert.equal(live.ok, true);
  assert.equal(journalCalls[0].pages[0].src, "assets/foundry-mayo-mcp/maps/sectors/demo-sec/chart_gm.png");
  assert.equal(journalCalls[1].pages[0].src, "assets/foundry-mayo-mcp/maps/sectors/demo-sec/chart.png");

  const updatedSec = readJsonFile(path.join(secDir, "sector.json"));
  assert.equal(updatedSec.foundry.sceneId, "S5");
  assert.equal(updatedSec.borderGates[0].targetSceneId, "NBR_SCENE_17");
  assert.equal(updatedSec.foundry.rollTableIds.length, 1);

  const updatedAtlas = readJsonFile(path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json"));
  assert.equal(updatedAtlas.sectors.S26.status, "built");
  assert.equal(updatedAtlas.claimedCanonStars["STAR A"].sectorCode, "S26");
  assert.ok(updatedAtlas.sectors.S17.neighborSectorCodes.includes("S26"));

  const updatedNbr = readJsonFile(path.join(nbrDir, "sector.json"));
  assert.equal(updatedNbr.verseLocation.neighborSectors[0].code, "S26");
});

test("13. validateFragment and assembleBlueprint merge parts/ + explicit fragments and reject duplicate keys", () => {
  const repoRoot = makeTempRepo();
  const sysDir = path.join(repoRoot, "campaign-notes", "systems", "frag-sys");
  const scenesDir = path.join(sysDir, "parts", "scenes");
  const actorsDir = path.join(sysDir, "parts", "actors");
  const extraDir = path.join(sysDir, "extra");
  fs.mkdirSync(scenesDir, { recursive: true });
  fs.mkdirSync(actorsDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });

  const scene0 = {
    key: "sys",
    name: "Frag System",
    role: "system",
    tier: "SPACE-SYSTEM",
    localMapPath: "campaign-notes/maps/systems/test-sys/sys.png",
    globalLight: true,
    darkness: 0,
    tokens: [{ actorKey: "boss", x: 0.4, y: 0.4 }],
    notes: [{ preset: "area", label: "Jump Buoy", x: 0.2, y: 0.5, description: "Entry @REF[table:rumors]." }]
  };
  const actorBoss = {
    key: "boss",
    name: "Frag Boss",
    mode: "custom",
    portraitLocalPath: "campaign-notes/portraits/boss.png",
    tokenLocalPath: "campaign-notes/tokens/boss_tok.png",
    shorthand: { cr: 2, hp: 30, ac: 14, biography: "Guards the buoy." },
    actions: [{ name: "Blaster", kind: "rwak", description: "Zap." }]
  };
  const rollTable = {
    key: "rumors",
    name: "Frag Rumors",
    results: [{ name: "Lead", text: "Check @REF[scene:sys].", weight: 1 }]
  };

  // Validate standalone scene fragment (ignores cross-fragment actorKey & @REF[table:rumors])
  const fragSceneRes = validateFragment(scene0, "scene", { repoRoot });
  assert.equal(fragSceneRes.ok, true, fragSceneRes.errors.join("; "));
  const fragActorRes = validateFragment(actorBoss, "actor", { repoRoot });
  assert.equal(fragActorRes.ok, true, fragActorRes.errors.join("; "));

  fs.writeFileSync(path.join(scenesDir, "00_sys.json"), JSON.stringify(scene0, null, 2));
  fs.writeFileSync(path.join(actorsDir, "boss.json"), JSON.stringify(actorBoss, null, 2));
  fs.writeFileSync(path.join(extraDir, "rumors.json"), JSON.stringify(rollTable, null, 2));

  const rootSpecPath = path.join(sysDir, "root-spec.json");
  fs.writeFileSync(
    rootSpecPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: "star-system",
        name: "Frag System",
        slug: "frag-sys",
        plotSpine: { summary: "Features @REF[actor:boss]." },
        fragments: { rollTables: ["extra/rumors.json"] }
      },
      null,
      2
    )
  );

  const assembled = assembleBlueprint(rootSpecPath, { repoRoot, validate: true });
  assert.equal(assembled.ok, true);
  assert.equal(assembled.counts.scenes, 1);
  assert.equal(assembled.counts.actors, 1);
  assert.equal(assembled.counts.rollTables, 1);
  const merged = readJsonFile(assembled.outPath);
  assert.equal(merged.fragments, undefined);

  // Duplicate key across root and parts must throw
  fs.writeFileSync(path.join(actorsDir, "boss_dup.json"), JSON.stringify({ ...actorBoss, name: "Dup Boss" }, null, 2));
  assert.throws(() => assembleBlueprint(rootSpecPath, { repoRoot }), /Duplicate actors key "boss"/);
});

test("14. Pre-flight linter catches offline compendium UUID typos, token-on-wall, lighting contradictions, and empty NPC bio/actions", () => {
  const repoRoot = makeTempRepo();
  // Seed offline compendium index
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-23T00:00:00Z",
      packs: {
        "world.darkmatter-generated": [
          { id: "orc1", uuid: "Compendium.world.darkmatter-generated.Actor.orc1", name: "Generic Orc", type: "npc" }
        ],
        "dnd5e.items": [
          { id: "abc123", uuid: "Compendium.dnd5e.items.Item.abc123", name: "Medkit", type: "consumable" },
          { id: "xyz", uuid: "Compendium.dnd5e.items.Item.xyz", name: "Blaster", type: "weapon" }
        ]
      }
    }),
    "utf8"
  );

  const spec = makeValidSystemSpec();
  // Valid UUIDs pass first
  const okRes = validateBlueprint(spec, { repoRoot });
  assert.equal(okRes.ok, true, okRes.errors.join("; "));

  // Typo UUID in cached pack fails
  spec.actors[0].uuid = "Compendium.world.darkmatter-generated.Actor.TYPO999";
  spec.loot[1].uuid = "Compendium.dnd5e.items.Item.BADITEM";
  // Token directly on wall polylines[0] y=0.1
  spec.scenes[1].tokens[1].x = 0.5;
  spec.scenes[1].tokens[1].y = 0.1;
  // Lighting contradiction on both scenes
  spec.scenes[0].globalLight = true;
  spec.scenes[0].darkness = 0.85;
  spec.scenes[1].globalLight = false;
  spec.scenes[1].darkness = 0;
  // Empty custom NPC biography & actions
  spec.actors[1].shorthand.biography = "";
  spec.actors[1].actions = [];

  const badRes = validateBlueprint(spec, { repoRoot });
  assert.equal(badRes.ok, false);
  const errs = badRes.errors.join("\n");
  const warns = badRes.warnings.join("\n");
  assert.match(errs, /TYPO999.*not found in cached pack "world\.darkmatter-generated"/);
  assert.match(errs, /BADITEM.*not found in cached pack "dnd5e\.items"/);
  assert.match(warns, /close to\/inside wall/);
  assert.match(warns, /globalLight is true while darkness is 0\.85/);
  assert.match(warns, /globalLight is false while darkness is 0/);
  assert.match(warns, /custom NPC is missing shorthand\.biography/);
  assert.match(warns, /custom NPC has 0 actions and 0 items/);
});

test("15. buildReviewDocs emits Visual QA overlay JPEGs without inflating stagedAssetsCount", (t) => {
  if (process.platform !== "win32") {
    t.skip("render-qa-overlay.ps1 requires Windows PowerShell System.Drawing");
    return;
  }
  const repoRoot = makeTempRepo();
  const artifactDir = path.join(repoRoot, "artifact-qa");
  const spec = makeValidSystemSpec();

  const res = buildReviewDocs(spec, { repoRoot, artifactDir, qaOverlays: true });
  assert.equal(res.stagedAssetsCount, 4); // unchanged
  assert.equal(res.qaOverlays.length, 2);
  for (const qa of res.qaOverlays) {
    assert.ok(fs.existsSync(qa.destAbs), `Expected QA overlay at ${qa.destAbs}`);
    assert.ok(fs.statSync(qa.destAbs).size > 0);
  }
  const artifact = fs.readFileSync(res.artifactPath, "utf8");
  assert.ok(artifact.includes("## Visual QA Overlays"));
  assert.ok(artifact.includes("_qa_deck.jpg"));
});

test("16. Incremental --sync / --only mode skips unchanged uploads, stamps batch on folders/regions, and updates compendium-index.json", async () => {
  const repoRoot = makeTempRepo();
  const indexPath = path.join(repoRoot, "campaign-notes", "compendium-index.json");
  fs.writeFileSync(
    indexPath,
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-23T00:00:00Z",
      packs: {
        "world.darkmatter-generated": [
          { id: "orc1", uuid: "Compendium.world.darkmatter-generated.Actor.orc1", name: "Generic Orc", type: "npc" }
        ],
        "dnd5e.items": [
          { id: "abc123", uuid: "Compendium.dnd5e.items.Item.abc123", name: "Medkit", type: "consumable" },
          { id: "xyz", uuid: "Compendium.dnd5e.items.Item.xyz", name: "Blaster", type: "weapon" }
        ]
      }
    }),
    "utf8"
  );

  const spec = makeValidSystemSpec();
  const calls = [];
  let seq = 1;
  const makeClient = () => ({
    async uploadFile(localPath, opts) {
      calls.push({ action: "uploadFile", localPath: path.basename(localPath), targetDir: opts.targetDir });
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      calls.push({ action, params });
      const id = `C${seq++}`;
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "actors.update": return { id: params.actorId };
        case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights":
          if (params.operation === "list") return { walls: [{ id: "OLD_W1" }], lights: [{ id: "OLD_L1" }] };
          if (params.operation === "deleteWalls" || params.operation === "deleteLights") return { deletedCount: params.ids.length };
          return { createdCount: params.polylines?.length ?? params.lights?.length ?? 0 };
        case "tokens.list": return { tokens: [{ id: "OLD_T1" }] };
        case "tokens.delete": return { deletedCount: params.tokenIds.length };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.list": return { notes: [{ id: "OLD_N1" }] };
        case "notes.delete": return { deletedCount: params.noteIds.length };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds":
          if (params.operation === "list") return { sounds: [] };
          return { createdCount: params.sounds?.length ?? 0 };
        case "playlists.manage": return { playlist: { id } };
        case "regions.delete": return { deletedCount: params.regionIds.length };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected mock action: ${action}`);
      }
    }
  });

  // Initial deploy
  const initial = await compileBlueprint(spec, makeClient(), { repoRoot });
  assert.equal(initial.ok, true);
  assert.equal(initial.compendiumCacheSync.updated, true);
  assert.ok(calls.filter((c) => c.action === "folders.create").every((c) => c.params.batch === "system-test-reach"));
  assert.ok(calls.filter((c) => c.action === "regions.link_scenes").every((c) => c.params.batch === "system-test-reach"));

  // Check compendium-index.json was automatically updated with upserted loot + archived actor
  const updatedCache = readJsonFile(indexPath);
  assert.ok(updatedCache.packs["world.darkmatter-generated-loot"]?.some((e) => e.name === "Core Keycard"));
  assert.ok(updatedCache.packs["world.darkmatter-generated"]?.some((e) => e.name === "Pirate Captain"));

  // Dry-run sync shows skipped uploads and update actions
  const drySync = await compileBlueprint(spec, null, { repoRoot, dryRun: true, sync: true });
  assert.equal(drySync.sync, true);
  assert.ok(drySync.operations.some((o) => o.action === "sync:skip-upload"));
  assert.ok(drySync.operations.some((o) => o.action === "scenes.update"));
  assert.ok(drySync.operations.some((o) => o.action === "actors.update"));
  assert.ok(drySync.operations.some((o) => o.action === "journals.upsert_page"));

  // Live --only walls sync clears old walls and never uploads or creates scenes
  calls.length = 0;
  const syncWalls = await compileBlueprint(spec, makeClient(), { repoRoot, sync: true, only: "walls" });
  assert.equal(syncWalls.ok, true);
  assert.equal(calls.filter((c) => c.action === "uploadFile").length, 0);
  assert.equal(calls.filter((c) => c.action === "scenes.create").length, 0);
  assert.ok(calls.some((c) => c.action === "scenes.walls_lights" && c.params.operation === "deleteWalls"));
  assert.ok(calls.some((c) => c.action === "scenes.walls_lights" && c.params.operation === "addWalls"));
  assert.equal(calls.filter((c) => c.action === "tokens.place").length, 0);

  // Full --sync skips all unchanged uploads and updates in place
  calls.length = 0;
  const fullSync = await compileBlueprint(spec, makeClient(), { repoRoot, sync: true });
  assert.equal(fullSync.ok, true);
  assert.equal(fullSync.counts.skippedUploads, 4); // 2 maps + portrait + token
  assert.equal(calls.filter((c) => c.action === "uploadFile").length, 0);
  assert.equal(calls.filter((c) => c.action === "scenes.create").length, 0);
  assert.equal(calls.filter((c) => c.action === "actors.create").length, 0);
  assert.ok(calls.some((c) => c.action === "regions.delete"));

  // Sanity check upsertCompendiumCacheEntries no-op when cache file missing
  const emptyRoot = makeTempRepo();
  assert.deepEqual(upsertCompendiumCacheEntries([{ packId: "p", uuid: "u", name: "n" }], emptyRoot), { updated: false, count: 0 });
});

test("17. auditWorld detects broken @UUID links, pinned nav scenes, empty folders, and stale verse-atlas scene IDs", async () => {
  const repoRoot = makeTempRepo();
  fs.mkdirSync(path.join(repoRoot, "campaign-notes", "sectors"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json"),
    JSON.stringify({
      schemaVersion: 1,
      sectors: {
        S01: { slug: "good-sec", foundrySceneId: "SC_OK" },
        S02: { slug: "stale-sec", foundrySceneId: "SC_GONE" }
      }
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      packs: {
        "world.darkmatter-generated": [{ id: "ok1", uuid: "Compendium.world.darkmatter-generated.Actor.ok1", name: "OK" }]
      }
    }),
    "utf8"
  );

  const mockClient = {
    async request(action, params) {
      switch (action) {
        case "scenes.list":
          return [
            { id: "SC_OK", name: "Main Chart", navigation: false, folder: "Generated Systems", folderId: "F_USED" },
            { id: "SC_NAV", name: "Old Map", navigation: true, folder: null, folderId: null }
          ];
        case "actors.list":
          return [{ id: "AC_OK", name: "Hero", folder: null, folderId: null }];
        case "journals.list":
          return [{ id: "J1", name: "Atlas", folder: "Generated Systems", folderId: "F_USED" }];
        case "journals.get":
          return {
            id: params.journalId,
            pages: [
              {
                name: "Overview",
                content:
                  "OK: @UUID[Scene.SC_OK] @UUID[Compendium.world.darkmatter-generated.Actor.ok1] " +
                  "BAD: @UUID[Actor.AC_DEAD] @UUID[Compendium.world.darkmatter-generated.Actor.MISSING]"
              }
            ]
          };
        case "folders.list":
          return [
            { id: "F_USED", type: "Scene", name: "Generated Systems", path: "Generated Systems", parentId: null },
            { id: "F_PARENT", type: "Actor", name: "Actors", path: "Actors", parentId: null },
            { id: "F_EMPTY", type: "Actor", name: "Leftover", path: "Actors/Leftover", parentId: "F_PARENT" }
          ];
        case "rolltables.manage":
          return { tables: [] };
        case "playlists.manage":
          return { playlists: [] };
        case "regions.list":
          return { regions: [] };
        default:
          throw new Error(`Unexpected action: ${action}`);
      }
    }
  };

  const report = await auditWorld(mockClient, { repoRoot });
  assert.equal(report.ok, false);
  assert.equal(report.brokenUuids.length, 2);
  assert.ok(report.brokenUuids.some((b) => b.uuid === "Actor.AC_DEAD"));
  assert.ok(report.brokenUuids.some((b) => b.uuid.endsWith(".MISSING")));
  assert.equal(report.pinnedNavScenes.length, 1);
  assert.equal(report.pinnedNavScenes[0].id, "SC_NAV");
  assert.equal(report.emptyFolders.length, 1);
  assert.equal(report.emptyFolders[0].id, "F_EMPTY");
  assert.equal(report.staleAtlasScenes.length, 1);
  assert.equal(report.staleAtlasScenes[0].sectorCode, "S02");
});

test("18. Foundry utils.ensureDirectory caches verified prefixes and notes.place batches JournalEntryPage creation", async () => {
  const savedFoundry = globalThis.foundry;
  const savedGame = globalThis.game;
  const savedCanvas = globalThis.canvas;
  try {
    // Test ensureDirectory cache
    clearEnsuredDirsCache();
    const fpCalls = [];
    globalThis.foundry = {
      applications: {
        apps: {
          FilePicker: {
            implementation: {
              async createDirectory(_src, dir) {
                fpCalls.push(dir);
              },
              async browse() {}
            }
          }
        }
      }
    };
    await ensureDirectory("assets/foundry-mayo-mcp/maps/sys-a");
    assert.deepEqual(fpCalls, [
      "assets",
      "assets/foundry-mayo-mcp",
      "assets/foundry-mayo-mcp/maps",
      "assets/foundry-mayo-mcp/maps/sys-a"
    ]);
    // Second call to same dir makes 0 HTTP calls
    await ensureDirectory("assets/foundry-mayo-mcp/maps/sys-a");
    assert.equal(fpCalls.length, 4);
    // Sibling subdir only creates the new leaf segment
    await ensureDirectory("assets/foundry-mayo-mcp/maps/sys-b");
    assert.deepEqual(fpCalls.slice(4), ["assets/foundry-mayo-mcp/maps/sys-b"]);

    // Test notes.place batches JournalEntryPage creation in a single call
    const pageBatches = [];
    const createdNoteDocs = [];
    const mockJournal = {
      id: "J_NOTES",
      name: "Test — Map Notes",
      async createEmbeddedDocuments(docType, docs) {
        assert.equal(docType, "JournalEntryPage");
        pageBatches.push(docs);
        return docs.map((d, i) => ({ id: `P${i + 1}`, name: d.name }));
      }
    };
    const mockScene = {
      id: "SC_1",
      name: "Test Scene",
      width: 2000,
      height: 2000,
      padding: 0,
      grid: { size: 100 },
      dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 2000, sceneHeight: 2000 },
      async createEmbeddedDocuments(docType, docs) {
        assert.equal(docType, "Note");
        createdNoteDocs.push(...docs);
        return docs.map((d, i) => ({ id: `N${i + 1}`, text: d.text, entryId: d.entryId, pageId: d.pageId, x: d.x, y: d.y }));
      }
    };
    globalThis.game = {
      scenes: { get: (id) => (id === "SC_1" ? mockScene : null), find: () => null },
      journal: { get: (id) => (id === "J_NOTES" ? mockJournal : null), find: () => null },
      folders: { find: () => null }
    };
    globalThis.canvas = { scene: mockScene };

    const res = await noteHandlers["notes.place"]({
      sceneId: "SC_1",
      journalId: "J_NOTES",
      notes: [
        { label: "Alpha", x: 0.2, y: 0.2, contentHtml: "<p>A</p>" },
        { label: "Beta", x: 0.5, y: 0.5, contentHtml: "<p>B</p>" },
        { label: "Gamma", x: 0.8, y: 0.8, contentHtml: "<p>C</p>" }
      ]
    });
    assert.equal(pageBatches.length, 1); // single batched call instead of 3 serial calls
    assert.equal(pageBatches[0].length, 3);
    assert.equal(res.createdPages.length, 3);
    assert.deepEqual(createdNoteDocs.map((n) => n.pageId), ["P1", "P2", "P3"]);
  } finally {
    globalThis.foundry = savedFoundry;
    globalThis.game = savedGame;
    globalThis.canvas = savedCanvas;
    clearEnsuredDirsCache();
  }
});

test("19. In-place UUID-preserving upserts for compendiums.upsert_actor, upsert_item, and rolltables.manage", async () => {
  const savedFoundry = globalThis.foundry;
  const savedGame = globalThis.game;
  const savedActor = globalThis.Actor;
  const savedItem = globalThis.Item;
  const savedRollTable = globalThis.RollTable;
  const savedCONST = globalThis.CONST;
  const savedCONFIG = globalThis.CONFIG;
  try {
    globalThis.foundry = {
      utils: {
        deepClone: (o) => JSON.parse(JSON.stringify(o)),
        mergeObject: (a, b) => ({ ...a, ...b }),
        randomID: () => "rand1234567890ab"
      }
    };
    globalThis.CONST = { TABLE_RESULT_TYPES: { TEXT: "text", DOCUMENT: "document" } };
    globalThis.CONFIG = { DND5E: { skills: {} } };

    // Actor in-place update vs type-change replace
    let actorDeleted = 0;
    let actorCreated = 0;
    const actorItemOps = [];
    const existingActorDoc = {
      id: "ACT_KEEP",
      uuid: "Compendium.world.test-actors.Actor.ACT_KEEP",
      name: "Captain Template",
      type: "npc",
      items: { contents: [{ id: "OLD_I1" }] },
      system: { details: { cr: 3 }, attributes: { hp: { max: 50 }, ac: { value: 15 } } },
      async update(payload) { this.lastUpdate = payload; },
      async deleteEmbeddedDocuments(t, ids) { actorItemOps.push({ op: "del", t, ids }); this.items.contents = []; },
      async createEmbeddedDocuments(t, docs) { actorItemOps.push({ op: "add", t, count: docs.length }); this.items.contents = docs; return docs; },
      async delete() { actorDeleted++; }
    };
    const actorPack = {
      collection: "world.test-actors",
      documentName: "Actor",
      locked: false,
      metadata: { label: "Test Actors" },
      folders: { find: () => null },
      async getIndex() {
        return { get: () => null, find: (fn) => [{ _id: "ACT_KEEP", name: "Captain Template" }].find(fn) };
      },
      async getDocument(id) { return id === "ACT_KEEP" ? existingActorDoc : null; }
    };

    // Item in-place update
    let itemDeleted = 0;
    let itemCreated = 0;
    const existingItemDoc = {
      id: "ITM_KEEP",
      uuid: "Compendium.world.test-items.Item.ITM_KEEP",
      name: "Keycard",
      type: "loot",
      img: "icons/old.webp",
      async update(payload) { this.lastUpdate = payload; },
      async delete() { itemDeleted++; }
    };
    const itemPack = {
      collection: "world.test-items",
      documentName: "Item",
      locked: false,
      metadata: { label: "Test Items" },
      folders: { find: () => null },
      async getIndex() {
        return { get: () => null, find: (fn) => [{ _id: "ITM_KEEP", name: "Keycard" }].find(fn) };
      },
      async getDocument(id) { return id === "ITM_KEEP" ? existingItemDoc : null; }
    };

    // RollTable in-place update
    let rtDeleted = 0;
    let rtCreated = 0;
    const existingRt = {
      id: "RT_KEEP",
      uuid: "RollTable.RT_KEEP",
      name: "Random Rumors",
      formula: "1d2",
      description: "",
      replacement: true,
      displayRoll: true,
      img: "icons/svg/d20-grey.svg",
      folder: null,
      results: { contents: [{ id: "R_OLD", type: "text", name: "Old", description: "Old", range: [1, 1], weight: 1 }] },
      flags: {},
      async update(payload) { Object.assign(this, payload); },
      async deleteEmbeddedDocuments(_t, ids) { this.deletedResultIds = ids; this.results.contents = []; },
      async createEmbeddedDocuments(_t, docs) { this.results.contents = docs.map((d, i) => ({ ...d, id: `R_NEW_${i}` })); return this.results.contents; },
      async delete() { rtDeleted++; }
    };

    globalThis.game = {
      version: "14.331",
      system: { id: "dnd5e" },
      packs: {
        get: (id) => (id === "world.test-actors" ? actorPack : id === "world.test-items" ? itemPack : null),
        find: () => null
      },
      tables: {
        get: (id) => (id === "RT_KEEP" ? existingRt : null),
        find: (fn) => [existingRt].find(fn),
        contents: [existingRt]
      },
      folders: { find: () => null }
    };
    globalThis.Actor = { async create() { actorCreated++; throw new Error("should not recreate same-type actor"); } };
    globalThis.Item = { async create() { itemCreated++; throw new Error("should not recreate same-type item"); } };
    globalThis.RollTable = { async create() { rtCreated++; throw new Error("should not recreate existing table"); } };

    const actRes = await compendiumHandlers["compendiums.upsert_actor"]({
      packId: "world.test-actors",
      name: "Captain Template",
      type: "npc",
      actions: [{ name: "Blaster", kind: "rwak" }]
    });
    assert.equal(actRes.action, "updated");
    assert.equal(actRes.id, "ACT_KEEP");
    assert.equal(actRes.uuid, "Compendium.world.test-actors.Actor.ACT_KEEP");
    assert.equal(actorDeleted, 0);
    assert.equal(actorCreated, 0);
    assert.deepEqual(actorItemOps, [
      { op: "del", t: "Item", ids: ["OLD_I1"] },
      { op: "add", t: "Item", count: 1 }
    ]);

    const itmRes = await compendiumHandlers["compendiums.upsert_item"]({
      packId: "world.test-items",
      name: "Keycard",
      type: "loot",
      descriptionHtml: "<p>Updated</p>"
    });
    assert.equal(itmRes.action, "updated");
    assert.equal(itmRes.id, "ITM_KEEP");
    assert.equal(itmRes.uuid, "Compendium.world.test-items.Item.ITM_KEEP");
    assert.equal(itemDeleted, 0);
    assert.equal(itemCreated, 0);

    const rtRes = await rolltableHandlers["rolltables.manage"]({
      operation: "createOrUpdate",
      name: "Random Rumors",
      formula: "1d2",
      results: [
        { name: "New 1", description: "Fresh", range: [1, 1] },
        { name: "New 2", description: "Fresh 2", range: [2, 2] }
      ]
    });
    assert.equal(rtRes.action, "updated");
    assert.equal(rtRes.id, "RT_KEEP");
    assert.equal(rtRes.uuid, "RollTable.RT_KEEP");
    assert.equal(rtDeleted, 0);
    assert.equal(rtCreated, 0);
    assert.deepEqual(existingRt.deletedResultIds, ["R_OLD"]);
    assert.equal(rtRes.results.length, 2);
  } finally {
    globalThis.foundry = savedFoundry;
    globalThis.game = savedGame;
    globalThis.Actor = savedActor;
    globalThis.Item = savedItem;
    globalThis.RollTable = savedRollTable;
    globalThis.CONST = savedCONST;
    globalThis.CONFIG = savedCONFIG;
  }
});

test("20. notes.place replacePages & upsert-by-name deduplication; actors.update replaceItems", async () => {
  const savedFoundry = globalThis.foundry;
  const savedGame = globalThis.game;
  const savedCanvas = globalThis.canvas;
  const savedCONFIG = globalThis.CONFIG;
  try {
    globalThis.foundry = {
      utils: {
        deepClone: (o) => JSON.parse(JSON.stringify(o)),
        mergeObject: (a, b) => ({ ...a, ...b }),
        randomID: () => "rand1234567890ab"
      }
    };
    globalThis.CONFIG = { DND5E: { skills: {} } };

    // A: notes.place upsert-by-name (replacePages: false) vs replacePages: true
    let journalPages = [
      { id: "P_A", name: "Alpha", text: { content: "<p>Old A</p>" } },
      { id: "P_OLD", name: "Obsolete", text: { content: "<p>Gone</p>" } }
    ];
    const journalOps = [];
    const mockJournal = {
      id: "J_DEDUPE",
      name: "Dedupe Notes",
      get pages() { return { contents: journalPages }; },
      async deleteEmbeddedDocuments(_t, ids) {
        journalOps.push({ op: "del", ids });
        journalPages = journalPages.filter((p) => !ids.includes(p.id));
      },
      async updateEmbeddedDocuments(_t, updates) {
        journalOps.push({ op: "upd", updates });
        for (const u of updates) {
          const hit = journalPages.find((p) => p.id === u._id);
          if (hit) hit.text.content = u["text.content"];
        }
      },
      async createEmbeddedDocuments(_t, docs) {
        journalOps.push({ op: "add", names: docs.map((d) => d.name) });
        const created = docs.map((d, i) => ({ id: `P_NEW_${i}`, name: d.name, text: d.text }));
        journalPages.push(...created);
        return created;
      }
    };
    const mockScene = {
      id: "SC_N",
      name: "Notes Scene",
      width: 1000,
      height: 1000,
      padding: 0,
      grid: { size: 100 },
      dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 1000, sceneHeight: 1000 },
      async createEmbeddedDocuments(_t, docs) {
        return docs.map((d, i) => ({ id: `N_${i}`, ...d }));
      }
    };
    globalThis.game = {
      scenes: { get: () => mockScene, find: () => null },
      journal: { get: () => mockJournal, find: () => null },
      folders: { find: () => null }
    };
    globalThis.canvas = { scene: mockScene };

    const upRes = await noteHandlers["notes.place"]({
      sceneId: "SC_N",
      journalId: "J_DEDUPE",
      replacePages: false,
      notes: [
        { label: "Alpha", x: 0.2, y: 0.2, contentHtml: "<p>New A</p>" },
        { label: "Beta", x: 0.5, y: 0.5, contentHtml: "<p>B</p>" }
      ]
    });
    assert.equal(upRes.notes[0].pageId, "P_A"); // reused existing page
    assert.equal(upRes.createdPages.length, 1); // only Beta created
    assert.equal(journalPages.find((p) => p.id === "P_A").text.content, "<p>New A</p>");

    journalOps.length = 0;
    await noteHandlers["notes.place"]({
      sceneId: "SC_N",
      journalId: "J_DEDUPE",
      replacePages: true,
      notes: [{ label: "Fresh", x: 0.4, y: 0.4, contentHtml: "<p>Clean</p>" }]
    });
    assert.equal(journalOps[0].op, "del");
    assert.equal(journalOps[0].ids.length, 3);
    assert.deepEqual(journalPages.map((p) => p.name), ["Fresh"]);

    // B: actors.update replaceItems: false leaves items untouched; replaceItems: true replaces them
    const actorItemOps = [];
    const mockActor = {
      id: "A_UPD",
      name: "Boss",
      type: "npc",
      items: { contents: [{ id: "OLD_WPN" }] },
      system: {},
      async update() {},
      async deleteEmbeddedDocuments(_t, ids) { actorItemOps.push({ op: "del", ids }); this.items.contents = []; },
      async createEmbeddedDocuments(_t, docs) { actorItemOps.push({ op: "add", count: docs.length }); this.items.contents = docs; return docs; }
    };
    globalThis.game.actors = { get: () => mockActor, find: () => null };
    globalThis.game.system = { id: "dnd5e" };

    await actorHandlers["actors.update"]({
      actorId: "A_UPD",
      shorthand: { biography: "<p>Bio pass</p>" },
      actions: [{ name: "Should Not Touch", kind: "mwak" }]
    });
    assert.equal(actorItemOps.length, 0);

    const repRes = await actorHandlers["actors.update"]({
      actorId: "A_UPD",
      replaceItems: true,
      actions: [{ name: "Plasma Carbine", kind: "rwak" }]
    });
    assert.equal(repRes.itemsReplaced, 1);
    assert.deepEqual(actorItemOps, [
      { op: "del", ids: ["OLD_WPN"] },
      { op: "add", count: 1 }
    ]);
  } finally {
    globalThis.foundry = savedFoundry;
    globalThis.game = savedGame;
    globalThis.canvas = savedCanvas;
    globalThis.CONFIG = savedCONFIG;
  }
});

test("21. FoundryProxyClient.uploadFile retries transient errors and fast-fails non-transient errors", async () => {
  const repoRoot = makeTempRepo();
  const imgPath = path.join(repoRoot, "campaign-notes", "portraits", "boss.png");

  assert.equal(isTransientBridgeError(new Error("Request timed out after 60000ms")), true);
  assert.equal(isTransientBridgeError(new Error("HTTP 502 Bad Gateway")), true);
  assert.equal(isTransientBridgeError(new Error("ECONNRESET")), true);
  assert.equal(isTransientBridgeError(new Error("Invalid API key")), false);

  const client = new FoundryProxyClient({ config: { host: "127.0.0.1", port: 31415, apiKey: "k" } });
  let attempts = 0;
  client.request = async () => {
    attempts++;
    if (attempts <= 2) throw new Error("503 Service Unavailable");
    return { path: "assets/portraits/boss.png" };
  };
  const okRes = await client.uploadFile(imgPath, { targetDir: "assets/portraits", maxRetries: 2, retryBaseDelayMs: 1 });
  assert.equal(attempts, 3);
  assert.equal(okRes.path, "assets/portraits/boss.png");

  // Non-transient error must not retry
  attempts = 0;
  client.request = async () => {
    attempts++;
    throw new Error("Unsafe upload path");
  };
  await assert.rejects(
    () => client.uploadFile(imgPath, { targetDir: "worlds/bad", maxRetries: 2, retryBaseDelayMs: 1 }),
    /Unsafe upload path/
  );
  assert.equal(attempts, 1);
});

test("22. compileBlueprint: --sync passes replacePages/replaceItems, scopes internal vs sector links, and writes failure checkpoint", async () => {
  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "scope-sec");
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(
    path.join(secDir, "sector.json"),
    JSON.stringify({
      sectorCode: "S77",
      sectorName: "Scope Sector",
      slug: "scope-sec",
      foundry: { sceneId: "SEC_CHART_77" },
      stars: [{ id: "maw-77", name: "MAW 77", x: 0.2, y: 0.5, tier: "maw", maw: true }, { id: "st-77", name: "TEST STAR", x: 0.5, y: 0.5, tier: "standard" }],
      lanes: []
    }),
    "utf8"
  );

  const spec = makeValidSystemSpec();
  spec.sector = {
    sectorSlug: "scope-sec",
    sectorName: "Scope Sector",
    starId: "st-77",
    rerenderChart: false,
    updateSectorScene: false,
    sectorLink: {
      toSceneKey: "system",
      fromName: "Jump In",
      toName: "Jump Out",
      toZone: { type: "rectangle", coordMode: "normalized", x: 0.12, y: 0.5, width: 0.1, height: 0.16 }
    }
  };

  const calls = [];
  let seq = 1;
  const makeMock = (failOn) => ({
    async uploadFile(localPath, opts) {
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      calls.push({ action, params });
      if (failOn && action === failOn) throw new Error(`Injected failure at ${failOn}`);
      const id = `K${seq++}`;
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "actors.update": return { id: params.actorId };
        case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights":
          if (params.operation === "list") return { walls: [], lights: [] };
          return { createdCount: params.polylines?.length ?? params.lights?.length ?? 0 };
        case "tokens.list": return { tokens: [] };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.list": return { notes: [] };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds":
          if (params.operation === "list") return { sounds: [] };
          return { createdCount: params.sounds?.length ?? 0 };
        case "playlists.manage": return { playlist: { id } };
        case "regions.delete": return { deletedCount: params.regionIds.length };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected action: ${action}`);
      }
    }
  });

  // A: Mid-run failure writes checkpoint manifest with resumeHint
  await assert.rejects(
    () => compileBlueprint(spec, makeMock("journals.create"), { repoRoot }),
    (err) => {
      assert.ok(err.factoryFailure.checkpointManifestPath);
      assert.ok(fs.existsSync(err.factoryFailure.checkpointManifestPath));
      assert.match(err.factoryFailure.resumeHint, /--sync/);
      return true;
    }
  );
  const ckpt = readJsonFile(path.join(repoRoot, "campaign-notes", "systems", "test-reach.json"));
  assert.equal(ckpt.scenes.length, 2);
  assert.ok(Object.keys(ckpt.fileHashes).length > 0);

  // B: Full resume via --sync completes cleanly and sets replaceItems + replacePages
  calls.length = 0;
  const resumed = await compileBlueprint(spec, makeMock(null), { repoRoot, sync: true });
  assert.equal(resumed.ok, true);
  assert.ok(calls.some((c) => c.action === "actors.update" && c.params.replaceItems === true));
  assert.ok(calls.some((c) => c.action === "notes.place" && c.params.replacePages === true));
  // 2nd-pass forward actor bio update must NOT set replaceItems
  const actorUpds = calls.filter((c) => c.action === "actors.update");
  assert.ok(actorUpds.length >= 1);

  const manifestAfter = readJsonFile(resumed.manifestPath);
  assert.ok(manifestAfter.links.some((l) => l.scope === "internal"));
  assert.ok(manifestAfter.links.some((l) => l.scope === "sector"));
  const sectorRegionIds = manifestAfter.links
    .filter((l) => l.scope === "sector")
    .flatMap((l) => [l.fromRegionId, l.toRegionId]);

  // C: --only links must NOT delete sector-scoped regions
  calls.length = 0;
  await compileBlueprint(spec, makeMock(null), { repoRoot, sync: true, only: "links" });
  const deletedInLinksOnly = calls
    .filter((c) => c.action === "regions.delete")
    .flatMap((c) => c.params.regionIds);
  for (const sid of sectorRegionIds) {
    assert.equal(deletedInLinksOnly.includes(sid), false, `Sector region ${sid} should not be deleted by --only links`);
  }
  const afterLinksOnly = readJsonFile(resumed.manifestPath);
  assert.ok(afterLinksOnly.links.some((l) => l.scope === "sector"));

  // D: --only sector clears only prior sector-scoped regions, leaving internal links intact
  const internalRegionIds = afterLinksOnly.links
    .filter((l) => l.scope === "internal")
    .flatMap((l) => [l.fromRegionId, l.toRegionId]);
  calls.length = 0;
  await compileBlueprint(spec, makeMock(null), { repoRoot, sync: true, only: "sector" });
  const deletedInSectorOnly = calls
    .filter((c) => c.action === "regions.delete")
    .flatMap((c) => c.params.regionIds);
  for (const iid of internalRegionIds) {
    assert.equal(deletedInSectorOnly.includes(iid), false, `Internal region ${iid} should not be deleted by --only sector`);
  }
  for (const sid of sectorRegionIds) {
    assert.equal(deletedInSectorOnly.includes(sid), true, `Old sector region ${sid} should be cleared by --only sector`);
  }
});

test("23. schema.mjs catches actor/rollTable UUID typos, wall-occluded dark pockets, rectangular lights, and overlapping teleport zones", () => {
  const repoRoot = makeTempRepo();
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      packs: {
        "world.darkmatter-generated": [{ id: "orc1", uuid: "Compendium.world.darkmatter-generated.Actor.orc1", name: "Orc" }],
        "dnd5e.items": [{ id: "abc123", uuid: "Compendium.dnd5e.items.Item.abc123", name: "Medkit" }]
      }
    }),
    "utf8"
  );

  const spec = makeValidSystemSpec();
  // Bad literal UUID on actor.compendiumItemUuids and rollTable.results[].documentUuid
  spec.actors[1].compendiumItemUuids.push("Compendium.dnd5e.items.Item.BAD_SPELL");
  spec.rollTables[0].results.push({ name: "Bad Loot", documentUuid: "Compendium.dnd5e.items.Item.BAD_RT" });

  // Opaque wall bisecting deck between light (0.25, 0.5) and start/loot notes
  spec.scenes[1].polylines.push({ type: "wall", points: [[0.5, 0.1], [0.5, 0.9]] });
  spec.scenes[1].lights = [{ preset: "beacon-cyan", x: 0.25, y: 0.5, dim: 200 }]; // huge dim radius, but wall blocks right side!
  spec.scenes[1].notes.push({ preset: "loot", label: "Dark Stash", x: 0.75, y: 0.5, description: "Hidden in dark behind wall." });

  // Overlapping teleport zone on system scene
  spec.links.push({
    fromSceneKey: "system",
    toSceneKey: "deck",
    fromZone: { type: "rectangle", x: 0.51, y: 0.5, width: 0.08, height: 0.08 },
    toZone: { type: "rectangle", x: 0.7, y: 0.7, width: 0.06, height: 0.06 },
    transitMode: "ship-to-crew"
  });

  const res = validateBlueprint(spec, { repoRoot });
  assert.equal(res.ok, false);
  const errs = res.errors.join("\n");
  const warns = res.warnings.join("\n");
  assert.match(errs, /BAD_SPELL/);
  assert.match(errs, /BAD_RT/);
  assert.match(warns, /Dark Stash.*unoccluded light/);
  assert.match(warns, /overlapping teleport zones/);
});

test("24. buildReviewDocs renders sector-specific README from sector.json instead of star-system template", () => {
  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "rich-sec");
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(path.join(secDir, "chart.png"), TINY_PNG);
  fs.writeFileSync(
    path.join(secDir, "sector.json"),
    JSON.stringify({
      sectorCode: "S30",
      sectorName: "Rich Sector",
      slug: "rich-sec",
      verseLocation: {
        verseBox: [1, 2, 3, 4],
        controlType: "contested-border",
        controllingFactions: ["Hegemony", "Warhorde"],
        neighborSectors: [{ code: "S17", name: "Frontier Sector", direction: "W" }]
      },
      stars: [
        { id: "maw1", name: "GATE ONE", x: 0.5, y: 0.5, tier: "maw", maw: true, built: true, brief: "Central Maw hub." }
      ],
      borderGates: [
        { id: "g-w", name: "West Gate", x: 0.08, y: 0.5, targetSectorCode: "S17", targetSector: "Frontier Sector", targetSceneId: "SC17" }
      ],
      lanes: [{ from: "maw1", to: "g-w", type: "maw" }],
      factions: [{ name: "Iron Pact", fleet: "Ships/Orcish", goal: "Seize gate", clock: "2/6" }]
    }),
    "utf8"
  );

  const sectorSpec = {
    schemaVersion: 1,
    kind: "sector",
    name: "Rich Sector",
    slug: "rich-sec",
    sectorMeta: { sectorSlug: "rich-sec", syncVerseAtlas: false },
    plotSpine: { summary: "Border powder keg." },
    scenes: [
      {
        key: "chart",
        name: "Rich Sector — Star Chart",
        role: "sector-chart",
        tier: "SPACE-SECTOR",
        localMapPath: "campaign-notes/sectors/rich-sec/chart.png",
        globalLight: true
      }
    ],
    journals: [],
    rollTables: [],
    links: []
  };

  const res = buildReviewDocs(sectorSpec, { repoRoot });
  const readme = fs.readFileSync(res.readmePath, "utf8");
  assert.ok(readme.includes("## 'Verse Position"));
  assert.ok(readme.includes("## Star Roster (1)"));
  assert.ok(readme.includes("GATE ONE"));
  assert.ok(readme.includes("## Jump-Lane Network (1)"));
  assert.ok(readme.includes("## Border Gates (1)"));
  assert.ok(readme.includes("## Faction Fronts & Clocks (1)"));
  assert.ok(readme.includes("Iron Pact"));
});

test("25. auditWorld detects brokenRegions, staleManifests, and duplicateJournalPages", async () => {
  const repoRoot = makeTempRepo();
  fs.mkdirSync(path.join(repoRoot, "campaign-notes", "systems"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "systems", "old-sys.json"),
    JSON.stringify({
      schemaVersion: 2,
      slug: "old-sys",
      scenes: [{ id: "SC_LIVE", name: "Live" }, { id: "SC_MISSING", name: "Deleted Scene" }],
      actors: [{ id: "AC_MISSING", name: "Deleted Boss" }],
      journals: [],
      rollTables: []
    }),
    "utf8"
  );

  const mockClient = {
    async request(action, params) {
      switch (action) {
        case "scenes.list":
          return [{ id: "SC_LIVE", name: "Live Scene", navigation: false, folder: null, folderId: null }];
        case "actors.list":
          return [];
        case "journals.list":
          return [{ id: "J1", name: "Map Notes", folder: null, folderId: null }];
        case "journals.get":
          return {
            id: params.journalId,
            pages: [
              { name: "Airlock", content: "" },
              { name: "airlock", content: "" }
            ]
          };
        case "regions.list":
          return {
            regions: [
              {
                id: "R1",
                name: "Dead Smart Exit",
                transit: { toSceneId: "SC_GONE", toRegionId: "R_GONE" },
                behaviors: []
              },
              {
                id: "R2",
                name: "Dead Teleport",
                behaviors: [{ type: "teleportToken", system: { destinations: ["Scene.SC_LIVE.Region.R_MISSING"] } }]
              }
            ]
          };
        case "folders.list":
          return [];
        case "rolltables.manage":
          return { tables: [] };
        case "playlists.manage":
          return { playlists: [] };
        default:
          throw new Error(`Unexpected action: ${action}`);
      }
    }
  };

  const report = await auditWorld(mockClient, { repoRoot });
  assert.equal(report.ok, false);
  assert.equal(report.brokenRegions.length, 2);
  assert.ok(report.brokenRegions.some((r) => r.regionId === "R1" && r.reason === "missing transit target Scene"));
  assert.ok(report.brokenRegions.some((r) => r.regionId === "R2" && r.reason === "missing teleport target Region"));
  assert.equal(report.staleManifests.length, 2);
  assert.ok(report.staleManifests.some((s) => s.docId === "SC_MISSING"));
  assert.ok(report.staleManifests.some((s) => s.docId === "AC_MISSING"));
  assert.equal(report.duplicateJournalPages.length, 1);
  assert.equal(report.duplicateJournalPages[0].count, 2);
});

test("26. render-qa-overlay.ps1 -GridOnly and prepare-map.ps1 -GridOutputPath emit valid ruler grids non-destructively", (t) => {
  if (process.platform !== "win32") {
    t.skip("System.Drawing ruler grid test requires Windows PowerShell");
    return;
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-grid-test-"));
  tempRoots.push(workDir);

  const srcPng = path.join(workDir, "src.png");
  fs.writeFileSync(srcPng, TINY_PNG);
  const srcHashBefore = hashFileSha256(srcPng);

  const qaScript = path.join(repoRoot, "mcp-server", "scripts", "factory", "render-qa-overlay.ps1");
  const gridOnlyOut = path.join(workDir, "grid_only.jpg");
  const qaRaw = execFileSync(
    "powershell",
    ["-ExecutionPolicy", "Bypass", "-File", qaScript, "-ImagePath", srcPng, "-OutputPath", gridOnlyOut, "-GridOnly", "-MaxEdge", "256"],
    { encoding: "utf8" }
  );
  const qaJson = JSON.parse(qaRaw);
  assert.equal(qaJson.status, "ok");
  assert.equal(qaJson.gridOnly, true);
  assert.ok(fs.existsSync(gridOnlyOut));
  assert.ok(getImageDimensions(fs.readFileSync(gridOnlyOut)));
  assert.equal(hashFileSha256(srcPng), srcHashBefore);

  const prepScript = path.join(repoRoot, ".agents", "skills", "dnd-battle-maps", "scripts", "prepare-map.ps1");
  const cleanOut = path.join(workDir, "clean.jpg");
  const prepGridOut = path.join(workDir, "prep_grid.jpg");
  const prepRaw = execFileSync(
    "powershell",
    [
      "-ExecutionPolicy", "Bypass",
      "-File", prepScript,
      "-InputPath", srcPng,
      "-OutputPath", cleanOut,
      "-Tier", "M",
      "-TargetWidth", "256",
      "-TargetHeight", "256",
      "-GridOutputPath", prepGridOut,
      "-GridMaxEdge", "256"
    ],
    { encoding: "utf8" }
  );
  const prepJson = JSON.parse(prepRaw);
  assert.ok(prepJson.gridOverlay?.path);
  assert.ok(fs.existsSync(cleanOut));
  assert.ok(fs.existsSync(prepGridOut));
  assert.deepEqual(getImageDimensions(fs.readFileSync(cleanOut)), { width: 256, height: 256, format: "jpeg" });
  assert.deepEqual(getImageDimensions(fs.readFileSync(prepGridOut)), { width: 256, height: 256, format: "jpeg" });
  assert.equal(hashFileSha256(srcPng), srcHashBefore);
});

test("27. generate-batch.ps1 -SkipExisting handles map+grid and actor jobs and stitches a contact sheet", (t) => {
  if (process.platform !== "win32") {
    t.skip("generate-batch.ps1 contact-sheet test requires Windows PowerShell");
    return;
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-batch-test-"));
  tempRoots.push(workDir);

  const mapRaw = path.join(workDir, "map_raw.png");
  const actorRaw = path.join(workDir, "actor_raw.png");
  fs.writeFileSync(mapRaw, TINY_PNG);
  fs.writeFileSync(actorRaw, TINY_PNG);

  const mapOut = path.join(workDir, "map_final.jpg");
  const mapGrid = path.join(workDir, "map_grid.jpg");
  const portraitOut = path.join(workDir, "actor_portrait.jpg");
  const tokenOut = path.join(workDir, "actor_token.png");
  const sheetOut = path.join(workDir, "contact_sheet.jpg");
  const manifestPath = path.join(workDir, "jobs.json");

  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      [
        {
          id: "deck1",
          kind: "map",
          outputPath: mapRaw,
          prepareTier: "S",
          prepareOutputPath: mapOut,
          prepareTargetWidth: 256,
          prepareTargetHeight: 256,
          gridOutputPath: mapGrid
        },
        {
          id: "captain",
          kind: "actor",
          outputPath: actorRaw,
          portraitOutputPath: portraitOut,
          tokenOutputPath: tokenOut,
          centerX: 0.5,
          centerY: 0.5,
          cropSize: 0.8
        }
      ],
      null,
      2
    ),
    "utf8"
  );

  const batchScript = path.join(repoRoot, ".agents", "skills", "dnd-battle-maps", "scripts", "generate-batch.ps1");
  const rawOut = execFileSync(
    "powershell",
    [
      "-ExecutionPolicy", "Bypass",
      "-File", batchScript,
      "-ManifestPath", manifestPath,
      "-MaxConcurrency", "2",
      "-SkipExisting",
      "-ContactSheetPath", sheetOut,
      "-ContactSheetCellSize", "200"
    ],
    { encoding: "utf8" }
  );
  const results = JSON.parse(rawOut);
  assert.equal(results.length, 2);
  for (const r of results) {
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.skippedGeneration, true);
  }
  assert.ok(fs.existsSync(mapOut));
  assert.ok(fs.existsSync(mapGrid));
  assert.deepEqual(getImageDimensions(fs.readFileSync(portraitOut)), { width: 512, height: 512, format: "jpeg" });
  assert.deepEqual(getImageDimensions(fs.readFileSync(tokenOut)), { width: 400, height: 400, format: "png" });
  assert.ok(fs.existsSync(sheetOut));
  const sheetDims = getImageDimensions(fs.readFileSync(sheetOut));
  // 3 tiles wide (map + actor portrait + actor token) * 200px + 4 * 8px padding = 632px
  assert.equal(sheetDims.width, 632);
  // 1 row * (200px + 28px header) + 2 * 8px padding = 244px
  assert.equal(sheetDims.height, 244);
});

test("28. compendiums.upsert_scene preserves UUID with keepId and compileBlueprint supports archiveDecks & scene.mode: import", async () => {
  const savedFoundry = globalThis.foundry;
  const savedGame = globalThis.game;
  const savedScene = globalThis.Scene;
  const savedCanvas = globalThis.canvas;
  try {
    globalThis.foundry = {
      utils: {
        deepClone: (o) => JSON.parse(JSON.stringify(o)),
        mergeObject: (a, b) => ({ ...a, ...b })
      }
    };

    const createCalls = [];
    let existingEntry = null;
    let deletedCount = 0;
    const mockPack = {
      collection: "world.darkmatter-ship-interiors",
      documentName: "Scene",
      locked: false,
      metadata: { label: "DarkMatter Ship Interiors" },
      folders: { find: () => null },
      async getIndex() {
        return {
          get: (id) => (existingEntry && existingEntry._id === id ? existingEntry : null),
          find: (fn) => (existingEntry ? [existingEntry].find(fn) : undefined)
        };
      },
      async getDocument(id) {
        if (existingEntry && existingEntry._id === id) {
          return { async delete() { deletedCount++; } };
        }
        return null;
      }
    };
    const srcScene = {
      id: "SC_SRC",
      name: "Corvette Deck 1",
      toObject: () => ({
        _id: "SC_SRC",
        name: "Corvette Deck 1",
        active: true,
        navigation: true,
        tokens: [{ _id: "T1" }],
        notes: [{ _id: "N1" }],
        regions: [{ _id: "R1" }],
        walls: [{ _id: "W1" }],
        lights: [{ _id: "L1" }],
        sounds: []
      })
    };
    globalThis.game = {
      scenes: { get: (id) => (id === "SC_SRC" ? srcScene : null), find: () => null },
      packs: { get: (id) => (id === mockPack.collection ? mockPack : null), find: () => null },
      folders: { find: () => null }
    };
    globalThis.canvas = { scene: srcScene };
    globalThis.Scene = {
      async create(data, opts) {
        createCalls.push({ data, opts });
        const id = opts?.keepId && data._id ? data._id : "DECK_UUID_1";
        existingEntry = { _id: id, name: data.name, uuid: `Compendium.${mockPack.collection}.Scene.${id}` };
        return {
          id,
          uuid: existingEntry.uuid,
          name: data.name,
          walls: { size: data.walls.length },
          lights: { size: data.lights.length },
          sounds: { size: data.sounds.length }
        };
      }
    };

    const created = await compendiumHandlers["compendiums.upsert_scene"]({
      packId: "world.darkmatter-ship-interiors",
      sceneId: "SC_SRC",
      stripTokens: true,
      stripNotes: false
    });
    assert.equal(created.action, "created");
    assert.equal(created.id, "DECK_UUID_1");
    assert.equal(createCalls[0].data.tokens.length, 0);
    assert.equal(createCalls[0].data.notes.length, 1);

    const skipped = await compendiumHandlers["compendiums.upsert_scene"]({
      packId: "world.darkmatter-ship-interiors",
      sceneId: "SC_SRC",
      overwrite: false
    });
    assert.equal(skipped.action, "skipped");
    assert.equal(skipped.id, "DECK_UUID_1");

    const updated = await compendiumHandlers["compendiums.upsert_scene"]({
      packId: "world.darkmatter-ship-interiors",
      sceneId: "SC_SRC",
      overwrite: true
    });
    assert.equal(updated.action, "updated");
    assert.equal(updated.id, "DECK_UUID_1");
    assert.equal(deletedCount, 1);
    assert.equal(createCalls[1].opts.keepId, true);
    assert.equal(createCalls[1].data._id, "DECK_UUID_1");
  } finally {
    globalThis.foundry = savedFoundry;
    globalThis.game = savedGame;
    globalThis.Scene = savedScene;
    globalThis.canvas = savedCanvas;
  }

  // Test compileBlueprint with ship.archiveDecks: true and scene.mode: "import"
  const repoRoot = makeTempRepo();
  const indexPath = path.join(repoRoot, "campaign-notes", "compendium-index.json");
  fs.writeFileSync(
    indexPath,
    JSON.stringify({
      schemaVersion: 1,
      packs: {
        "world.darkmatter-ship-interiors": [
          { id: "IMP1", uuid: "Compendium.world.darkmatter-ship-interiors.Scene.IMP1", name: "Base Hull", type: "Scene" }
        ]
      }
    }),
    "utf8"
  );

  const shipSpec = {
    schemaVersion: 1,
    kind: "ship-interior",
    name: "Reusable Corvette",
    slug: "reusable-corvette",
    ship: { manufacturer: "Hegemony", shipClass: "corvette", state: "active", archiveDecks: true },
    scenes: [
      {
        key: "deck1",
        name: "Deck 1 — Command",
        role: "ship-deck",
        tier: "M",
        deckNumber: 1,
        mode: "import",
        compendiumUuid: "Compendium.world.darkmatter-ship-interiors.Scene.IMP1",
        globalLight: false,
        darkness: 0.8
      }
    ],
    actors: [],
    loot: [],
    journals: [],
    rollTables: [],
    links: []
  };

  assert.equal(validateBlueprint(shipSpec, { repoRoot }).ok, true);
  const review = buildReviewDocs(shipSpec, { repoRoot, artifactDir: path.join(repoRoot, "art-ship") });
  assert.ok(fs.readFileSync(review.readmePath, "utf8").includes("Compendium Template"));

  const calls = [];
  const mockClient = {
    async uploadFile() { throw new Error("should not upload for mode: import scene"); },
    async request(action, params) {
      calls.push({ action, params });
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "compendiums.create_pack": return { collection: "world.darkmatter-ship-interiors" };
        case "folders.create": return { id: "F1" };
        case "compendiums.import": return { id: "SC_IMP_1" };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_scene":
          return {
            action: "created",
            id: "ARCH_DECK_1",
            uuid: "Compendium.world.darkmatter-ship-interiors.Scene.ARCH_DECK_1"
          };
        default: throw new Error(`Unexpected action: ${action}`);
      }
    }
  };

  const deployed = await compileBlueprint(shipSpec, mockClient, { repoRoot });
  assert.equal(deployed.ok, true);
  assert.ok(calls.some((c) => c.action === "compendiums.import" && c.params.uuid.endsWith(".IMP1")));
  assert.ok(calls.some((c) => c.action === "compendiums.upsert_scene" && c.params.stripTokens === true));
  const manifest = readJsonFile(deployed.manifestPath);
  assert.equal(manifest.decks[0].compendiumSceneUuid, "Compendium.world.darkmatter-ship-interiors.Scene.ARCH_DECK_1");
});

test("29. upsertCampaignGraph and compileBlueprint resolve $ref UUIDs into campaign-graph.json", async () => {
  const repoRoot = makeTempRepo();
  const graphPath = path.join(repoRoot, "campaign-notes", "campaign-graph.json");
  fs.writeFileSync(
    graphPath,
    JSON.stringify({
      schemaVersion: 1,
      campaign: "Test Campaign",
      lastUpdatedSession: 1,
      nodes: [{ id: "hub", type: "location", name: "Hub", status: "active", tags: ["old"], summary: "Old summary." }],
      edges: []
    }),
    "utf8"
  );

  const direct = upsertCampaignGraph(
    repoRoot,
    {
      lastUpdatedSession: 2,
      nodes: [{ id: "hub", addTags: ["new", "old"], summary: "Updated summary." }],
      edges: []
    },
    { validate: false }
  );
  assert.equal(direct.updated, true);
  assert.equal(direct.lastUpdatedSession, 2);
  const afterDirect = readJsonFile(graphPath);
  assert.deepEqual(afterDirect.nodes[0].tags, ["old", "new"]);

  const spec = makeValidSystemSpec();
  spec.graph = {
    nodes: [
      { id: "test-reach", type: "location", name: "Test Reach", status: "built", foundryUuid: "$scene.system", summary: "Built." },
      { id: "boss-node", type: "npc", name: "Captain Vex", status: "active", foundryUuid: "$actor.boss", summary: "Boss." }
    ],
    edges: [{ from: "boss-node", to: "test-reach", rel: "commands", secret: false, session: 2, note: "Commands." }]
  };

  let seq = 1;
  const mockClient = {
    async uploadFile(localPath, opts) {
      return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
    },
    async request(action, params) {
      const id = `G${seq++}`;
      switch (action) {
        case "world.status": return { foundryVersion: "14" };
        case "folders.create": return { id };
        case "scenes.create": return { id };
        case "scenes.update": return { id: params.sceneId };
        case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
        case "actors.list": return [];
        case "compendiums.import": return { id };
        case "actors.create": return { id };
        case "actors.update": return { id: params.actorId };
        case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
        case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
        case "journals.create": return { id };
        case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
        case "scenes.walls_lights": return { createdCount: 1 };
        case "tokens.place": return { tokens: params.tokens.map((_, i) => ({ id: `${id}_t${i}` })) };
        case "notes.place": return { createdCount: params.notes.length, journalId: `NJ_${id}` };
        case "scenes.sounds": return { createdCount: params.sounds.length };
        case "playlists.manage": return { playlist: { id } };
        case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
        default: throw new Error(`Unexpected action: ${action}`);
      }
    }
  };

  const res = await compileBlueprint(spec, mockClient, { repoRoot });
  assert.equal(res.graphSync.updated, true);
  assert.equal(res.graphSync.nodesUpserted, 2);
  const finalGraph = readJsonFile(graphPath);
  const reachNode = finalGraph.nodes.find((n) => n.id === "test-reach");
  assert.match(reachNode.foundryUuid, /^Scene\.G\d+$/);
  const bossNode = finalGraph.nodes.find((n) => n.id === "boss-node");
  assert.match(bossNode.foundryUuid, /^Actor\.G\d+$/);
});

test("30. applySessionUpdates dry-run & live apply journals, tokens, actors, sectorReveals, graph, and marker", async () => {
  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "rev-sec");
  fs.mkdirSync(secDir, { recursive: true });
  const chartPath = path.join(secDir, "sector_chart.jpg");
  fs.writeFileSync(chartPath, TINY_PNG);
  fs.writeFileSync(
    path.join(secDir, "sector.json"),
    JSON.stringify({
      sectorCode: "S40",
      sectorName: "Reveal Sector",
      slug: "rev-sec",
      chartPath: "campaign-notes/sectors/rev-sec/sector_chart.jpg",
      foundry: { sceneId: "SC_SEC_40" },
      stars: [{ id: "st-hidden", name: "Secret Star", x: 0.3, y: 0.3, hidden: true }, { id: "a", name: "Maw Anchor", x: 0.5, y: 0.5, tier: "maw", maw: true }],
      lanes: [{ from: "a", to: "st-hidden", type: "secret" }]
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "campaign-graph.json"),
    JSON.stringify({ schemaVersion: 1, campaign: "Test", lastUpdatedSession: 4, nodes: [], edges: [] }),
    "utf8"
  );

  const plan = {
    session: 5,
    journalPages: [{ journalId: "J1", pageName: "Session 5 Recap", content: "**Summary** line" }],
    tokenRemovals: [{ sceneId: "SC1", tokenIds: ["T_DEAD"] }],
    tokenMoves: [{ sceneId: "SC1", tokenId: "T_SHIP", x: 0.4, y: 0.6 }],
    tokenUpdates: [{ sceneId: "SC1", tokenId: "T_BOSS", updates: { hidden: false } }],
    actorUpdates: [{ actorId: "A1", shorthand: { biography: "Updated *bio*" } }],
    sceneUpdates: [{ sceneId: "SC1", updates: { weather: "fog" } }],
    sectorReveals: [
      {
        sectorSlug: "rev-sec",
        revealStarIds: ["st-hidden"],
        revealLanes: [{ from: "a", to: "st-hidden", newType: "frontier" }],
        rerenderChart: false,
        updateSectorScene: true
      }
    ],
    graph: { nodes: [{ id: "lead5", type: "location", name: "Lead 5", status: "active", summary: "New lead." }], edges: [] }
  };

  const dry = await applySessionUpdates(plan, null, { repoRoot, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.operationCount, 9);

  const calls = [];
  const mockClient = {
    async uploadFile(localPath, opts) {
      calls.push({ action: "uploadFile", localPath: path.basename(localPath), targetDir: opts.targetDir });
      return { path: `${opts.targetDir}/${path.basename(localPath)}` };
    },
    async request(action, params) {
      calls.push({ action, params });
      return { ok: true };
    }
  };

  const live = await applySessionUpdates(plan, mockClient, { repoRoot, dryRun: false });
  assert.equal(live.ok, true);
  assert.equal(live.summary.journalPages, 1);
  assert.equal(live.summary.tokenRemovals, 1);
  assert.equal(live.summary.tokenMoves, 1);
  assert.equal(live.summary.tokenUpdates, 1);
  assert.equal(live.summary.actorUpdates, 1);
  assert.equal(live.summary.sceneUpdates, 1);
  assert.equal(live.summary.sectorReveals[0].starsRevealed, 1);
  assert.equal(live.summary.sectorReveals[0].lanesRevealed, 1);
  assert.equal(live.summary.sectorReveals[0].sceneUpdated, true);
  assert.equal(live.summary.graphSync.lastUpdatedSession, 5);
  assert.ok(calls.some((c) => c.action === "world.session_log" && c.params.label === "Session 5 Processed"));

  const updatedSec = readJsonFile(path.join(secDir, "sector.json"));
  assert.equal(updatedSec.stars[0].hidden, false);
  assert.equal(updatedSec.lanes[0].type, "frontier");
});

test("31. pullSceneToFragment normalizes coords with padding offset and merges existing fragment metadata", async () => {
  const repoRoot = makeTempRepo();
  const fragPath = path.join(repoRoot, "01_deck.json");
  fs.writeFileSync(
    fragPath,
    JSON.stringify({
      key: "deck1",
      name: "Old Name",
      role: "interior",
      tier: "M",
      localMapPath: "campaign-notes/maps/deck1.jpg",
      tokens: [{ actorKey: "boss", name: "Captain Vex", x: 0.1, y: 0.1 }],
      notes: [{ preset: "loot", label: "Safe", x: 0.2, y: 0.2, description: "Holds loot." }]
    }),
    "utf8"
  );

  const mockClient = {
    async request(action) {
      switch (action) {
        case "scenes.get":
          return {
            id: "SC_PULL",
            name: "Live Deck",
            folder: "Ship Interiors/Test",
            grid: { size: 100 },
            padding: 0.25,
            imageRect: { sceneX: 500, sceneY: 500, sceneWidth: 2000, sceneHeight: 1000, gridSize: 100 },
            environment: { darknessLevel: 0.85, globalLight: { enabled: false } },
            weather: "fog"
          };
        case "scenes.walls_lights":
          return {
            walls: [
              { id: "w1", c: [700, 600, 1500, 600], door: 0, ds: 0, sight: 20, light: 20, move: 20 },
              { id: "w2", c: [1500, 600, 1500, 1000], door: 1, ds: 2, sight: 20, light: 20, move: 20 }
            ],
            lights: [{ id: "l1", x: 1500, y: 1000, bright: 15, dim: 30, color: "#38bdf8" }]
          };
        case "tokens.list":
          return { tokens: [{ id: "t1", name: "Captain Vex", actorId: "A_BOSS", x: 1000, y: 750, disposition: -1, hidden: true }] };
        case "notes.list":
          return { notes: [{ id: "n1", text: "Safe", x: 2000, y: 1250, global: false }] };
        case "scenes.sounds":
          return { sounds: [{ id: "s1", path: "modules/gAudio/hum.ogg", x: 1500, y: 1000, radius: 30, volume: 0.15, walls: true }] };
        case "actors.list":
          return [{ id: "A_BOSS", name: "Captain Vex" }];
        default:
          throw new Error(`Unexpected action: ${action}`);
      }
    }
  };

  const pulled = await pullSceneToFragment(mockClient, "SC_PULL", { outPath: fragPath });
  assert.equal(pulled.ok, true);
  assert.equal(pulled.fragment.key, "deck1");
  assert.equal(pulled.fragment.localMapPath, "campaign-notes/maps/deck1.jpg");
  assert.deepEqual(pulled.fragment.polylines, []);
  assert.equal(pulled.fragment.walls[0].type, "wall");
  assert.equal(pulled.fragment.walls[0].x1, 0.1);
  assert.equal(pulled.fragment.walls[0].y1, 0.1);
  assert.equal(pulled.fragment.walls[1].type, "locked-door");
  assert.equal(pulled.fragment.lights[0].x, 0.5);
  assert.equal(pulled.fragment.lights[0].y, 0.5);
  assert.equal(pulled.fragment.tokens[0].actorKey, "boss");
  assert.equal(pulled.fragment.tokens[0].x, 0.275);
  assert.equal(pulled.fragment.tokens[0].y, 0.3);
  assert.equal(pulled.fragment.notes[0].preset, "loot");
  assert.equal(pulled.fragment.notes[0].description, "Holds loot.");
  assert.equal(pulled.fragment.notes[0].x, 0.75);
  assert.equal(pulled.fragment.notes[0].y, 0.75);
});

test("32. searchCompendiumEntries filters by level, school, rarity, and creature-type", () => {
  const cache = {
    packs: {
      "mage-hand-press-dark-matter.spells": [
        { uuid: "sp1", name: "Ion Bolt", type: "spell", level: 2, school: "evo" },
        { uuid: "sp2", name: "Null Ward", type: "spell", level: 3, school: "abj" }
      ],
      "world.darkmatter-generated-loot": [
        { uuid: "it1", name: "Plasma Blade", type: "weapon", rarity: "rare", price: 1200 },
        { uuid: "it2", name: "Medkit", type: "consumable", rarity: "common", price: 50 }
      ],
      "mage-hand-press-dark-matter.monsters": [
        { uuid: "m1", name: "Void Stalker", type: "npc", cr: 4, creatureType: "aberration" },
        { uuid: "m2", name: "Dock Guard", type: "npc", cr: 1, creatureType: "humanoid" }
      ]
    }
  };

  assert.deepEqual(searchCompendiumEntries(cache, { level: 2, school: "evo" }).map((r) => r.uuid), ["sp1"]);
  assert.deepEqual(searchCompendiumEntries(cache, { rarity: "rare" }).map((r) => r.uuid), ["it1"]);
  assert.deepEqual(searchCompendiumEntries(cache, { "creature-type": "aberr" }).map((r) => r.uuid), ["m1"]);
});

test("33. Concise blueprint shorthands: existingLoot, importActors, relative folder, tier defaults, audio/music presets, auto playlist & folders, lights[].points, polylines[].openings, default toZone", () => {
  const repoRoot = makeTempRepo();
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-23T00:00:00Z",
      packs: {
        "world.darkmatter-generated": [
          { id: "v1", uuid: "Compendium.world.darkmatter-generated.Actor.v1", name: "Vect Juggernaut", type: "npc", cr: 3, folder: "Missing NPCs" },
          { id: "d1", uuid: "Compendium.world.darkmatter-generated.Actor.d1", name: "Dual Name", type: "npc", cr: 1, folder: "A" }
        ],
        "mage-hand-press-dark-matter.monsters": [
          { id: "d2", uuid: "Compendium.mage-hand-press-dark-matter.monsters.Actor.d2", name: "Dual Name", type: "npc", cr: 1, folder: "B" }
        ],
        "world.darkmatter-generated-loot": [
          { id: "se1", uuid: "Compendium.world.darkmatter-generated-loot.Item.se1", name: "Shield Emitter", type: "equipment", folder: "Loot" }
        ]
      }
    }),
    "utf8"
  );

  // Add catalog entries matching real presets used below
  fs.writeFileSync(
    path.join(repoRoot, ".agents", "skills", "create-star-system", "references", "spatial-audio-catalog.md"),
    "| Cantina | `modules/gAudioBundle-1/src/Ambiences%20Restaurant/Catering_Walla_Int_Exhibition_20_30_People_Bulgaria_Zoom_H6.ogg` |\n| Space | `modules/gAudioBundle-1/src/Ambiences%20Space%20Drones%20and%20Atmospheres/Space_Ambiences_03.ogg` |\n"
  );
  fs.writeFileSync(
    path.join(repoRoot, ".agents", "skills", "create-star-system", "references", "music-playlist-catalog.md"),
    "| Dock | `modules/tabletop-rpg-music/music/Dockside.mp3` |\n| Star | `modules/tabletop-rpg-music/music/WanderingStars.mp3` |\n"
  );

  const raw = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Short Reach",
    slug: "short-reach",
    plotSpine: { summary: "Uses @REF[loot:shield-emitter] and @REF[actor:vect-juggernaut]." },
    folderColors: { "Planet Alpha": "#0284c7" },
    existingLoot: ["Shield Emitter"],
    importActors: [
      { name: "Vect Juggernaut", folder: "Planet Alpha" },
      { name: "Dual Name", folder: "Planet Alpha" }
    ],
    scenes: [
      {
        key: "sys",
        name: "Short Reach — System",
        role: "system",
        tier: "SPACE-SYSTEM",
        localMapPath: "campaign-notes/maps/systems/test-sys/sys.png",
        music: "wandering-stars",
        sounds: [{ preset: "space-system", x: 0.5, y: 0.5 }]
      },
      {
        key: "deck",
        name: "Outpost Deck",
        planet: "Planet Alpha",
        role: "interior",
        tier: "S",
        localMapPath: "campaign-notes/maps/systems/test-sys/deck.png",
        music: "dockside",
        startArea: { label: "Airlock", x: 0.2, y: 0.5 },
        polylines: [
          {
            points: [[0.1, 0.2], [0.9, 0.2]],
            openings: [
              { type: "door", from: [0.3, 0.2], to: [0.4, 0.2] },
              { type: "window", from: [0.6, 0.2], to: [0.75, 0.2] }
            ]
          }
        ],
        lights: [{ preset: "ceiling", points: [[0.2, 0.5], [0.8, 0.5]] }],
        tokens: [{ actorKey: "vect-juggernaut", x: 0.5, y: 0.5 }],
        notes: [{ preset: "start", label: "Airlock", x: 0.2, y: 0.5 }],
        sounds: [{ preset: "cantina-murmur", x: 0.5, y: 0.5 }]
      }
    ],
    links: [
      {
        fromSceneKey: "sys",
        toSceneKey: "deck",
        fromZone: { type: "ellipse", x: 0.6, y: 0.5, radiusX: 0.05, radiusY: 0.05 },
        transitMode: "ship-to-crew"
      }
    ]
  };

  const res = validateBlueprint(raw, { repoRoot });
  assert.equal(res.ok, true, `Expected valid, got errors: ${res.errors.join("; ")}`);

  const n = res.normalized;
  assert.equal(n.loot[0].uuid, "Compendium.world.darkmatter-generated-loot.Item.se1");
  assert.equal(n.actors[0].uuid, "Compendium.world.darkmatter-generated.Actor.v1");
  assert.equal(n.actors[0].folderPath, "Generated Systems/Uncharted Frontier/Short Reach/Planet Alpha");
  // world.darkmatter-generated preferred over official pack
  assert.equal(n.actors[1].uuid, "Compendium.world.darkmatter-generated.Actor.d1");
  // Tier defaults
  assert.equal(n.scenes[0].gridUnits, "AU");
  assert.equal(n.scenes[0].globalLight, false);
  assert.equal(n.scenes[0].tokenVision, true);
  assert.equal(n.scenes[0].fogExploration, true);
  assert.equal(n.scenes[1].globalLight, false);
  assert.equal(n.scenes[1].darkness, 0.45);
  assert.equal(n.scenes[1].folderPath, "Generated Systems/Uncharted Frontier/Short Reach/Planet Alpha");
  // Auto playlist & auto folders
  assert.equal(n.playlist.sounds.length, 2);
  assert.ok(n.folders.length >= 2);
  assert.ok(n.folders.every((f) => !f.types.includes("Playlist")));
  assert.equal(n.folders.find((f) => f.path.endsWith("Planet Alpha")).color, "#0284c7");
  // Batched lights
  assert.equal(n.scenes[1].lights.length, 2);
  assert.equal(n.scenes[1].lights[1].x, 0.8);
  // Watertight polyline splitting: wall -> door -> wall -> window -> wall
  assert.deepEqual(
    n.scenes[1].polylines.map((p) => p.type),
    ["wall", "door", "wall", "window", "wall"]
  );
  // Default link toZone from dest.startArea
  assert.equal(n.links[0].toZone.x, 0.2);
  assert.equal(n.links[0].toZone.y, 0.5);

  // Unknown preset & unknown opening error reporting
  const bad = structuredClone(raw);
  bad.existingLoot = ["Nonexistent Item"];
  bad.scenes[0].music = "no-such-track";
  bad.scenes[0].sounds = [{ preset: "no-such-audio", x: 0.5, y: 0.5 }];
  bad.scenes[1].polylines[0].openings.push({ type: "door", from: [0.5, 0.9], to: [0.6, 0.9] });
  const badRes = validateBlueprint(bad, { repoRoot });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.includes("Nonexistent Item")));
  assert.ok(badRes.errors.some((e) => e.includes("no-such-track")));
  assert.ok(badRes.errors.some((e) => e.includes("no-such-audio")));
  assert.ok(badRes.errors.some((e) => e.includes("do not lie on any segment")));
});

test("34. fillDarkPockets resolves wall-occluded dark pockets and validator emits Suggested coordinates", () => {
  const repoRoot = makeTempRepo();
  const spec = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Light Test",
    slug: "light-test",
    plotSpine: { summary: "Testing auto-fill lights." },
    scenes: [
      {
        key: "vault",
        name: "Vault",
        role: "interior",
        tier: "L",
        localMapPath: "campaign-notes/maps/systems/test-sys/deck.png",
        globalLight: false,
        darkness: 0.7,
        autoFillLights: true,
        sceneDims: { width: 4000, height: 4000 },
        polylines: [{ points: [[0.5, 0.05], [0.5, 0.95]] }],
        lights: [{ preset: "ceiling", x: 0.2, y: 0.5 }],
        notes: [
          { preset: "start", label: "Entry", x: 0.2, y: 0.5 },
          { preset: "loot", label: "Hidden Vault", x: 0.8, y: 0.5 }
        ],
        tokens: [
          { actorId: "A1", name: "Guard A", x: 0.8, y: 0.5 },
          { actorId: "A2", name: "Guard B", x: 0.81, y: 0.5 },
          { actorId: "A3", name: "Wall Hugger", x: 0.503, y: 0.3 }
        ]
      }
    ],
    links: []
  };

  const res = validateBlueprint(spec, { repoRoot });
  // autoFillLights should have added a ceiling light on the east side of the wall
  assert.ok(res.normalized.scenes[0].lights.length >= 2);
  assert.ok(res.normalized.scenes[0].lights.some((l) => l.x > 0.5 && l.preset === "ceiling"));
  // Stacked token error includes Suggested coordinates
  const stackedErr = res.errors.find((e) => e.includes("stacked tokens"));
  assert.ok(stackedErr && /Suggested: \(\d+\.\d+, \d+\.\d+\)/.test(stackedErr), `Got: ${stackedErr}`);
  // Token-on-wall warning includes Suggested coordinates
  const wallWarn = res.warnings.find((w) => w.includes("very close to/inside wall"));
  assert.ok(wallWarn && /Suggested: \(\d+\.\d+, \d+\.\d+\)/.test(wallWarn), `Got: ${wallWarn}`);

  // Also test fillDarkPockets directly with forceAll
  const filled = fillDarkPockets(
    { scenes: [{ key: "s", globalLight: false, autoFillLights: false, lights: [], notes: [{ preset: "start", x: 0.5, y: 0.5 }] }] },
    { forceAll: true }
  );
  assert.equal(filled.addedCount, 1);
});

test("35. buildReviewDocs caches QA overlays by SHA-256 and assemble-spec runs --fill-dark-pockets --review --summary", () => {
  const repoRoot = makeTempRepo();
  const sysDir = path.join(repoRoot, "campaign-notes", "systems", "cache-sys");
  const scenesDir = path.join(sysDir, "parts", "scenes");
  fs.mkdirSync(scenesDir, { recursive: true });
  const artifactDir = path.join(repoRoot, "artifacts");

  fs.writeFileSync(
    path.join(sysDir, "root-spec.json"),
    JSON.stringify({
      schemaVersion: 1,
      kind: "star-system",
      name: "Cache Sys",
      slug: "cache-sys",
      plotSpine: { summary: "Cache test." },
      links: []
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(scenesDir, "00_room.json"),
    JSON.stringify({
      key: "room",
      name: "Room",
      role: "interior",
      tier: "S",
      localMapPath: "campaign-notes/maps/systems/test-sys/deck.png",
      globalLight: false,
      darkness: 0.6,
      lights: [],
      notes: [{ preset: "start", label: "Entry", x: 0.5, y: 0.5 }]
    }),
    "utf8"
  );

  const assembleScript = path.join(REPO_ROOT, "mcp-server/scripts/factory/assemble-spec.mjs");
  const run1 = JSON.parse(
    execFileSync(
      process.execPath,
      [assembleScript, path.join(sysDir, "root-spec.json"), "--validate", "--fill-dark-pockets", "--review", "--artifact-dir", artifactDir, "--summary"],
      { encoding: "utf8" }
    )
  );
  assert.equal(run1.ok, true);
  assert.equal(run1.autoFilledLights.addedCount, 1);
  assert.equal(run1.review.qaOverlaysCount, process.platform === "win32" ? 1 : 0);
  assert.equal(run1.review.qaCachedCount, 0);

  const run2 = JSON.parse(
    execFileSync(
      process.execPath,
      [assembleScript, path.join(sysDir, "root-spec.json"), "--validate", "--fill-dark-pockets", "--review", "--artifact-dir", artifactDir, "--summary"],
      { encoding: "utf8" }
    )
  );
  assert.equal(run2.ok, true);
  if (process.platform === "win32") {
    assert.equal(run2.review.qaOverlaysCount, 1);
    assert.equal(run2.review.qaCachedCount, 1);
  }
});

test("36. batchSearchCompendium deduplicates across queries and gatherContext merges sector + graph + compendium summary", () => {
  const cache = {
    packs: {
      "world.darkmatter-generated": [
        { uuid: "A1", name: "Aegis Marine", type: "npc", cr: 1, folder: "Troops" },
        { uuid: "A2", name: "Defense Drone", type: "npc", cr: 0.125, folder: "Drones" },
        { uuid: "A3", name: "Marine Drone", type: "npc", cr: 0.5, folder: "Drones" }
      ]
    }
  };
  const hits = batchSearchCompendium(cache, "marine,drone", { "limit-per-query": 10 });
  assert.deepEqual(hits.map((h) => h.uuid), ["A1", "A3", "A2"]);

  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "test-sec");
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(
    path.join(secDir, "sector.json"),
    JSON.stringify({
      sectorCode: "S99",
      sectorName: "Test Sec",
      slug: "test-sec",
      stars: [{ id: "alpha", name: "Alpha Star", tier: "maw", x: 0.5, y: 0.5 }],
      borderGates: [],
      lanes: [],
      factions: []
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "campaign-graph.json"),
    JSON.stringify({
      schemaVersion: 1,
      campaign: "T",
      nodes: [
        { id: "alpha", type: "location", name: "Alpha Star", status: "active", summary: "Hub" },
        { id: "beta", type: "faction", name: "Beta Guild", status: "active", summary: "Guild" }
      ],
      edges: [{ from: "alpha", to: "beta", rel: "hosts", note: "HQ" }]
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({ schemaVersion: 1, updatedAt: "2026-12-23T00:00:00Z", packs: cache.packs }),
    "utf8"
  );

  const ctx = gatherContext({ repoRoot, sectorSlug: "test-sec", starQuery: "alpha", includeCompendiumSummary: true });
  assert.equal(ctx.sector.sectorCode, "S99");
  assert.equal(ctx.sector.star.id, "alpha");
  assert.equal(ctx.graph.found, true);
  assert.equal(ctx.graph.nodes.length, 2);
  assert.equal(ctx.compendiumSummary.totalEntries, 3);
});

test("37. generate-batch.ps1 assembles map/actor presets (incl. mawStation & species crops), stitches grid contact sheet, and emits -SummaryOnly", () => {
  if (process.platform !== "win32") return;
  const repoRoot = makeTempRepo();
  const rawMap = path.join(repoRoot, "raw_maw.png");
  const rawActor = path.join(repoRoot, "raw_wrothian.png");
  const prepMap = path.join(repoRoot, "prep_maw.jpg");
  const gridMap = path.join(repoRoot, "grid_maw.jpg");
  const portrait = path.join(repoRoot, "wrothian.jpg");
  const token = path.join(repoRoot, "wrothian_tok.png");
  const sheet = path.join(repoRoot, "contact.jpg");
  const gridSheet = path.join(repoRoot, "grid_contact.jpg");
  fs.writeFileSync(rawMap, TINY_PNG);
  fs.writeFileSync(rawActor, TINY_PNG);

  const manifest = path.join(repoRoot, "jobs.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify([
      {
        id: "maw-orbit",
        tier: "SPACE-PLANET",
        prepareTier: "SPACE-PLANET",
        mawStation: true,
        layout: "Maw station facing southeast near a cratered iron moonlet.",
        outputPath: rawMap,
        prepareOutputPath: prepMap,
        gridOutputPath: gridMap
      },
      {
        id: "krell",
        kind: "actor",
        species: "wrothian",
        subject: "Krell, scarred mercenary captain with plasma rifle.",
        outputPath: rawActor,
        portraitOutputPath: portrait,
        tokenOutputPath: token
      }
    ]),
    "utf8"
  );

  const batchScript = path.join(REPO_ROOT, ".agents/skills/dnd-battle-maps/scripts/generate-batch.ps1");
  const fullOut = JSON.parse(
    execFileSync(
      "powershell",
      ["-ExecutionPolicy", "Bypass", "-File", batchScript, "-ManifestPath", manifest, "-SkipExisting", "-ContactSheetPath", sheet, "-GridContactSheetPath", gridSheet],
      { encoding: "utf8" }
    )
  );
  const mawJob = fullOut.find((j) => j.id === "maw-orbit");
  const actorJob = fullOut.find((j) => j.id === "krell");
  assert.equal(mawJob.ok, true);
  assert.equal(mawJob.model, "pro");
  assert.equal(mawJob.promptSource, "preset");
  assert.match(mawJob.assembledPrompt, /Maw Station reference image/i);
  assert.ok(mawJob.referenceImages.some((r) => r.includes("maw-station-ref.jpg")));
  assert.equal(actorJob.ok, true);
  assert.equal(actorJob.promptSource, "preset");
  assert.match(actorJob.assembledPrompt, /bone-white wide swept horned skull-crest/i);
  assert.ok(fs.existsSync(sheet));
  assert.ok(fs.existsSync(gridSheet));

  const sumOut = JSON.parse(
    execFileSync(
      "powershell",
      ["-ExecutionPolicy", "Bypass", "-File", batchScript, "-ManifestPath", manifest, "-SkipExisting", "-ContactSheetPath", sheet, "-GridContactSheetPath", gridSheet, "-SummaryOnly"],
      { encoding: "utf8" }
    )
  );
  assert.equal(sumOut.ok, true);
  assert.equal(sumOut.total, 2);
  assert.equal(sumOut.succeeded, 2);
  assert.ok(sumOut.gridContactSheet.endsWith("grid_contact.jpg"));
});

test("38. snapWallsToInk locks offset walls onto dark-ink centerlines, welds corners, re-projects openings, and skips terrain", () => {
  const repoRoot = makeTempRepo();
  const mapPath = path.join(repoRoot, "campaign-notes", "maps", "ink_room.jpg");
  fs.mkdirSync(path.dirname(mapPath), { recursive: true });

  // Generate an 800x600 tan JPEG with a crisp dark-ink rectangle at x:[0.2..0.8], y:[0.2..0.8] and a doorway gap at x=0.2, y:[0.45..0.55]
  const ps = `
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap(800, 600, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::FromArgb(235, 215, 185))
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(20, 20, 22), 6)
    $g.DrawRectangle($pen, 160, 120, 480, 360)
    $gapBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(235, 215, 185))
    $g.FillRectangle($gapBrush, 152, 270, 16, 60)
    $bmp.Save('${mapPath.replace(/\\/g, "\\\\")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $gapBrush.Dispose(); $pen.Dispose(); $g.Dispose(); $bmp.Dispose()
  `;
  execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });

  const spec = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Snap Test",
    slug: "snap-test",
    plotSpine: { summary: "Ink snap test." },
    scenes: [
      {
        key: "room",
        name: "Ink Room",
        role: "interior",
        tier: "M",
        localMapPath: "campaign-notes/maps/ink_room.jpg",
        globalLight: true,
        standalone: true,
        tokens: [
          { actorKey: "guard", name: "Guard", x: 0.5, y: 0.784, disposition: 0 }
        ],
        polylines: [
          // Intentionally offset +0.008 off the ink lines with an open 0.005 corner gap
          {
            points: [[0.208, 0.208], [0.808, 0.208], [0.808, 0.808], [0.208, 0.808], [0.208, 0.213]],
            openings: [{ type: "door", from: [0.208, 0.45], to: [0.208, 0.55] }]
          },
          // Terrain polyline must remain untouched
          {
            type: "terrain-canopy",
            points: [[0.08, 0.1], [0.14, 0.12]]
          }
        ]
      }
    ],
    actors: [{ key: "guard", name: "Guard", mode: "import", uuid: "Compendium.world.darkmatter-generated.Actor.g1" }],
    loot: [],
    journals: [],
    rollTables: [],
    links: []
  };

  const out = snapWallsToInk(spec, { repoRoot });
  const room = out.spec.scenes[0];
  const wallPts = room.polylines[0].points;
  const door = room.polylines[0].openings[0];
  const canopy = room.polylines[1].points;

  assert.ok(out.snappedSegments >= 3, `Expected >=3 snapped segments, got ${out.snappedSegments}`);
  assert.ok(Math.abs(wallPts[0][0] - 0.2) <= 0.003, `Top-left x expected ~0.2, got ${wallPts[0][0]}`);
  assert.ok(Math.abs(wallPts[0][1] - 0.2) <= 0.003, `Top-left y expected ~0.2, got ${wallPts[0][1]}`);
  assert.ok(Math.abs(wallPts[1][0] - 0.8) <= 0.003, `Top-right x expected ~0.8, got ${wallPts[1][0]}`);
  assert.ok(Math.abs(wallPts[2][1] - 0.8) <= 0.003, `Bottom-right y expected ~0.8, got ${wallPts[2][1]}`);
  // Corner welded watertight
  assert.deepEqual(wallPts[0], wallPts[4], "Open 0.005 corner gap should weld watertight");
  // Inline door re-projected onto snapped left wall
  assert.ok(Math.abs(door.from[0] - wallPts[0][0]) <= 0.001, `Door from.x (${door.from[0]}) should lie on wall x (${wallPts[0][0]})`);
  assert.ok(Math.abs(door.to[0] - wallPts[0][0]) <= 0.001, `Door to.x (${door.to[0]}) should lie on wall x (${wallPts[0][0]})`);
  // Terrain untouched
  assert.deepEqual(canopy, [[0.08, 0.1], [0.14, 0.12]]);

  const val = validateBlueprint(out.spec, { repoRoot });
  assert.equal(val.ok, true, `Snapped blueprint should validate cleanly: ${val.errors.join("; ")}`);
});

test("39. Aspect-preserving sceneDims keeps exact map aspect ratio on non-square images", () => {
  const repoRoot = makeTempRepo();
  const mapPath = path.join(repoRoot, "campaign-notes", "maps", "wide_2560x1429.jpg");
  if (process.platform !== "win32") return;
  const ps = `
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap(2560, 1429, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::FromArgb(40, 40, 40))
    $bmp.Save('${mapPath.replace(/\\/g, "\\\\")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $g.Dispose(); $bmp.Dispose()
  `;
  execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });

  const norm = normalizeBlueprint(
    {
      schemaVersion: 1,
      kind: "star-system",
      name: "Aspect Test",
      slug: "aspect-test",
      scenes: [
        {
          key: "wide",
          name: "Wide Surface",
          role: "surface",
          tier: "L",
          localMapPath: "campaign-notes/maps/wide_2560x1429.jpg",
          globalLight: true
        }
      ]
    },
    { repoRoot }
  );
  assert.deepEqual(norm.scenes[0].sceneDims, { width: 6000, height: 3349 });
});

test("40. Upgraded snapWallsToInk snaps 0.020 offset walls on 16:9 image and preserves pre-snap T-junctions", () => {
  if (process.platform !== "win32") return;
  const repoRoot = makeTempRepo();
  const mapPath = path.join(repoRoot, "campaign-notes", "maps", "wide_tjunc.jpg");

  // 1280x720 (16:9) tan map with a dark-ink outer rectangle x:[0.2..0.8], y:[0.2..0.8]
  // and a vertical interior divider at x=0.50, y:[0.2..0.8].
  const ps = `
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap(1280, 720, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::FromArgb(232, 212, 184))
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(18, 18, 22), 7)
    $g.DrawRectangle($pen, 256, 144, 768, 432)
    $g.DrawLine($pen, 640, 144, 640, 576)
    $bmp.Save('${mapPath.replace(/\\/g, "\\\\")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $pen.Dispose(); $g.Dispose(); $bmp.Dispose()
  `;
  execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });

  const spec = {
    schemaVersion: 1,
    kind: "star-system",
    name: "T-Junction Test",
    slug: "tjunc-test",
    plotSpine: { summary: "Non-square snap + T-junction test." },
    scenes: [
      {
        key: "hall",
        name: "Wide Hall",
        role: "interior",
        tier: "L",
        localMapPath: "campaign-notes/maps/wide_tjunc.jpg",
        globalLight: true,
        standalone: true,
        polylines: [
          // Host box offset by +0.020 on every edge (beyond old 0.012 limit)
          {
            closed: true,
            points: [[0.22, 0.22], [0.82, 0.22], [0.82, 0.82], [0.22, 0.82]]
          },
          // Interior divider T-junctioned to the offset host top & bottom walls
          {
            points: [[0.52, 0.22], [0.52, 0.82]]
          }
        ]
      }
    ],
    actors: [],
    loot: [],
    journals: [],
    rollTables: [],
    links: []
  };

  const out = snapWallsToInk(spec, { repoRoot });
  const box = out.spec.scenes[0].polylines[0].points;
  const div = out.spec.scenes[0].polylines[1].points;

  assert.ok(out.snappedSegments >= 4, `Expected >=4 snapped segments, got ${out.snappedSegments}`);
  assert.ok(Math.abs(box[0][0] - 0.2) <= 0.004, `Box left x expected ~0.2, got ${box[0][0]}`);
  assert.ok(Math.abs(box[0][1] - 0.2) <= 0.004, `Box top y expected ~0.2, got ${box[0][1]}`);
  assert.ok(Math.abs(box[1][0] - 0.8) <= 0.004, `Box right x expected ~0.8, got ${box[1][0]}`);
  assert.ok(Math.abs(box[2][1] - 0.8) <= 0.004, `Box bottom y expected ~0.8, got ${box[2][1]}`);
  assert.ok(Math.abs(div[0][0] - 0.5) <= 0.004, `Divider x expected ~0.5, got ${div[0][0]}`);
  // Pre-snap T-junctions must remain watertight on the snapped top/bottom host walls
  assert.ok(Math.abs(div[0][1] - box[0][1]) <= 0.001, `Top T-junction drifted: div=${div[0][1]} vs host=${box[0][1]}`);
  assert.ok(Math.abs(div[1][1] - box[2][1]) <= 0.001, `Bottom T-junction drifted: div=${div[1][1]} vs host=${box[2][1]}`);
});

test("41. snapRegionsToBodies snaps offset planet ellipse, ignores bezel frame, leaves rects untouched, and nudges matching GM note", () => {
  if (process.platform !== "win32") return;
  const repoRoot = makeTempRepo();
  const mapPath = path.join(repoRoot, "campaign-notes", "maps", "orbit_bezel.jpg");

  // 640x640 dark space image with a thick metallic viewport bezel frame touching all 4 borders
  // and a bright planet centered at (0.72, 0.50) with radius 0.18 (diameter ~230px).
  const ps = `
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap(640, 640, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::FromArgb(10, 14, 28))
    $framePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(150, 165, 185), 28)
    $g.DrawRectangle($framePen, 0, 0, 640, 640)
    $planetBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(228, 156, 78))
    $g.FillEllipse($planetBrush, 346, 205, 230, 230)
    $bmp.Save('${mapPath.replace(/\\/g, "\\\\")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $planetBrush.Dispose(); $framePen.Dispose(); $g.Dispose(); $bmp.Dispose()
  `;
  execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });

  const spec = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Region Snap Test",
    slug: "region-snap-test",
    plotSpine: { summary: "Space region snap test." },
    scenes: [
      {
        key: "orbit",
        name: "Test — Orbit",
        role: "orbit",
        tier: "SPACE-PLANET",
        localMapPath: "campaign-notes/maps/orbit_bezel.jpg",
        notes: [
          { preset: "area", label: "Planet Landing Zone", x: 0.60, y: 0.50 },
          { preset: "start", label: "West Approach", x: 0.12, y: 0.50 }
        ]
      },
      {
        key: "surface",
        name: "Test — Surface",
        role: "surface",
        tier: "M",
        localMapPath: "campaign-notes/maps/orbit_bezel.jpg"
      }
    ],
    links: [
      {
        fromSceneKey: "orbit",
        toSceneKey: "surface",
        fromZone: { type: "ellipse", x: 0.60, y: 0.50, radiusX: 0.14, radiusY: 0.14 },
        toZone: { type: "rectangle", x: 0.12, y: 0.50, width: 0.1, height: 0.16 },
        transitMode: "ship-to-crew"
      },
      {
        fromSceneKey: "orbit",
        toSceneKey: "surface",
        fromZone: { type: "rectangle", x: 0.12, y: 0.50, width: 0.12, height: 0.18 },
        toZone: { type: "rectangle", x: 0.12, y: 0.50, width: 0.1, height: 0.16 },
        transitMode: "ship-to-ship"
      }
    ]
  };

  const out = snapRegionsToBodies(spec, { repoRoot });
  const snappedZone = out.spec.links[0].fromZone;
  const untouchedRect = out.spec.links[1].fromZone;
  const planetNote = out.spec.scenes[0].notes[0];
  const approachNote = out.spec.scenes[0].notes[1];

  assert.equal(out.snappedRegions, 1, `Expected 1 snapped region, got ${out.snappedRegions}`);
  assert.ok(Math.abs(snappedZone.x - 0.72) <= 0.02, `Expected x ~0.72, got ${snappedZone.x}`);
  assert.ok(Math.abs(snappedZone.y - 0.50) <= 0.02, `Expected y ~0.50, got ${snappedZone.y}`);
  assert.ok(Math.abs(snappedZone.radiusX - 0.18) <= 0.025, `Expected radiusX ~0.18, got ${snappedZone.radiusX}`);
  assert.ok(Math.abs(snappedZone.radiusY - 0.18) <= 0.025, `Expected radiusY ~0.18, got ${snappedZone.radiusY}`);
  // Rectangle untouched
  assert.deepEqual(untouchedRect, { type: "rectangle", x: 0.12, y: 0.50, width: 0.12, height: 0.18 });
  // Co-located GM note nudged with planet; distant note untouched
  assert.equal(out.nudgedNotes, 1);
  assert.ok(Math.abs(planetNote.x - 0.72) <= 0.02, `Expected planetNote.x ~0.72, got ${planetNote.x}`);
  assert.deepEqual({ x: approachNote.x, y: approachNote.y }, { x: 0.12, y: 0.50 });
});

test("42. snapRegionsToBodies refuses to hijack a small planet onto a giant bright star nebula", () => {
  if (process.platform !== "win32") return;
  const repoRoot = makeTempRepo();
  const mapPath = path.join(repoRoot, "campaign-notes", "maps", "sys_star_planet.jpg");

  // 640x640 dark space image with a giant glowing star nebula (diameter ~380px, areaFrac > 0.27)
  // overlapping a small nearby planet at (0.19, 0.67) with radius 0.07.
  const ps = `
    Add-Type -AssemblyName System.Drawing
    $bmp = New-Object System.Drawing.Bitmap(640, 640, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.Clear([System.Drawing.Color]::FromArgb(8, 12, 24))
    $starBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 165, 65))
    $g.FillEllipse($starBrush, 60, 120, 380, 380)
    $planetBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(210, 90, 50))
    $g.FillEllipse($planetBrush, 78, 384, 90, 90)
    $bmp.Save('${mapPath.replace(/\\/g, "\\\\")}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
    $planetBrush.Dispose(); $starBrush.Dispose(); $g.Dispose(); $bmp.Dispose()
  `;
  execFileSync("powershell", ["-NoProfile", "-Command", ps], { stdio: "ignore" });

  const spec = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Star Guard Test",
    slug: "star-guard-test",
    plotSpine: { summary: "Guard against giant star nebula hijack." },
    scenes: [
      {
        key: "sys",
        name: "Test — System",
        role: "system",
        tier: "SPACE-SYSTEM",
        localMapPath: "campaign-notes/maps/sys_star_planet.jpg",
        notes: [{ preset: "area", label: "Pyre-like World", x: 0.19, y: 0.67 }]
      },
      {
        key: "orbit",
        name: "Test — Orbit",
        role: "orbit",
        tier: "SPACE-PLANET",
        localMapPath: "campaign-notes/maps/sys_star_planet.jpg"
      }
    ],
    links: [
      {
        fromSceneKey: "sys",
        toSceneKey: "orbit",
        fromZone: { type: "ellipse", x: 0.19, y: 0.67, radiusX: 0.07, radiusY: 0.07 },
        toZone: { type: "rectangle", x: 0.12, y: 0.5, width: 0.1, height: 0.16 },
        transitMode: "ship-to-ship"
      }
    ]
  };

  const out = snapRegionsToBodies(spec, { repoRoot });
  const zone = out.spec.links[0].fromZone;
  assert.equal(out.snappedRegions, 0, `Small planet must not hijack onto giant star nebula (got ${JSON.stringify(zone)})`);
  assert.deepEqual(zone, { type: "ellipse", x: 0.19, y: 0.67, radiusX: 0.07, radiusY: 0.07 });
});

test("43. Playable-floor dark-pocket analysis excludes exterior void, honors solid pillars & tier scaling, and warns in validator", () => {
  const repoRoot = makeTempRepo();
  // Enclosed room [0.2..0.8, 0.2..0.8] with:
  //   - exterior airlock door along x=0.2 (should NOT leak outside into exterior void!)
  //   - solid pillar [0.46..0.54, 0.46..0.54]
  //   - secret-door side vault [0.7..0.8, 0.2..0.45]
  //   - lights only in top-left and bottom-right corners, leaving open floor corridor dark
  const baseScene = {
    key: "hull",
    name: "Sealed Hull",
    role: "interior",
    tier: "M",
    localMapPath: "campaign-notes/maps/systems/test-sys/deck.png",
    globalLight: false,
    darkness: 0.85,
    sceneDims: { width: 3200, height: 3200 },
    polylines: [
      {
        closed: true,
        points: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]],
        openings: [{ type: "door", from: [0.2, 0.45], to: [0.2, 0.55] }]
      },
      {
        closed: true,
        type: "wall",
        points: [[0.46, 0.46], [0.54, 0.46], [0.54, 0.54], [0.46, 0.54]]
      },
      {
        points: [[0.7, 0.2], [0.7, 0.45], [0.8, 0.45]],
        openings: [{ type: "secret-door", from: [0.7, 0.3], to: [0.7, 0.38] }]
      }
    ],
    lights: [
      { preset: "console-cyan", x: 0.25, y: 0.25, dim: 10 },
      { preset: "console-cyan", x: 0.75, y: 0.75, dim: 10 }
    ],
    notes: [
      { preset: "start", label: "Airlock", x: 0.25, y: 0.25 }
    ],
    tokens: [
      { actorId: "A1", name: "Crew", x: 0.75, y: 0.75, hidden: false }
    ]
  };

  const before = analyzePlayableFloorLighting(baseScene);
  assert.ok(before.unlitPct >= 5, `Expected dark floor pockets before fill, got ${before.unlitPct}%`);
  assert.ok(
    before.playableCells.every((c) => c.x >= 0.2 && c.x <= 0.8 && c.y >= 0.2 && c.y <= 0.8),
    "Exterior void outside sealed hull must be excluded from playableCells"
  );

  // Validator emits playable-floor dark-pocket warning even though start & token are individually lit
  const warnSpec = {
    schemaVersion: 1,
    kind: "star-system",
    name: "Floor Warn Test",
    slug: "floor-warn-test",
    plotSpine: { summary: "Floor warning test." },
    scenes: [baseScene],
    links: []
  };
  const valRes = validateBlueprint(warnSpec, { repoRoot });
  assert.ok(
    valRes.warnings.some((w) => w.includes("of playable floor") && w.includes("dark pockets")),
    `Expected playable-floor dark-pocket warning, got: ${JSON.stringify(valRes.warnings)}`
  );

  // fillDarkPockets adds lights strictly inside hull & outside solid pillar, achieving 0 unlit cells
  const filled = fillDarkPockets({ scenes: [baseScene] }, { forceAll: true, repoRoot });
  assert.ok(filled.addedCount >= 1);
  const filledScene = filled.spec.scenes[0];
  const addedLights = filledScene.lights.slice(baseScene.lights.length);
  for (const l of addedLights) {
    assert.ok(
      l.x >= 0.2 && l.x <= 0.8 && l.y >= 0.2 && l.y <= 0.8,
      `Fill light (${l.x}, ${l.y}) leaked outside sealed hull`
    );
    const inPillar = l.x >= 0.46 && l.x <= 0.54 && l.y >= 0.46 && l.y <= 0.54;
    assert.equal(inPillar, false, `Fill light (${l.x}, ${l.y}) landed inside solid pillar`);
  }
  const after = analyzePlayableFloorLighting(filledScene);
  assert.equal(after.unlitCells.length, 0, `Expected 0 unlit cells after fill, got ${after.unlitCells.length}`);

  // Raw tier: "L" scene without explicit sceneDims scales dims using TIER_SCENE_DEFAULTS (2560 * 2.34375 = 6000)
  const rawLarge = {
    key: "large",
    role: "interior",
    tier: "L",
    globalLight: false,
    lights: [{ preset: "ceiling", x: 0.5, y: 0.5 }],
    notes: [{ preset: "start", x: 0.5, y: 0.5 }]
  };
  const largeAnalysis = analyzePlayableFloorLighting(rawLarge);
  assert.equal(largeAnalysis.sceneW, 6000);
  assert.equal(largeAnalysis.sceneH, 6000);
});

test("44. transitApi suppresses arrival popups across ship-to-ship, ship-to-crew, crew-to-ship, deduplicates concurrent entries, and allows cancel re-entry", async () => {
  const saved = {
    game: globalThis.game,
    ui: globalThis.ui,
    CONFIG: globalThis.CONFIG,
    foundry: globalThis.foundry,
    Dialog: globalThis.Dialog
  };

  let promptCount = 0;
  let promptResult = true;
  let onPromptOpen = null;
  let nextTokenSeq = 1;
  const selfUser = { id: "gm1", isGM: true, isSelf: true, character: null };
  const settingsStore = new Map([
    ["partyShipActorId", "shipActor"],
    ["partyShipSceneId", "partyShipScene"],
    ["partyActorFolder", "PCs"],
    ["partyShipState", {}]
  ]);

  const shipActor = {
    id: "shipActor",
    name: "Party Ship",
    type: "mage-hand-press-dark-matter.ship",
    hasPlayerOwner: true,
    prototypeToken: { width: 1, height: 1 },
    async getTokenDocument(overrides) {
      const data = { actorId: this.id, name: this.name, ...overrides };
      return { toObject: () => data };
    }
  };

  const pcActors = ["pc1", "pc2", "pc3", "pc4"].map((id) => ({
    id,
    name: id.toUpperCase(),
    type: "character",
    hasPlayerOwner: true,
    folder: { name: "PCs", folder: null },
    async getTokenDocument(overrides) {
      const data = { actorId: this.id, name: this.name, width: 1, height: 1, ...overrides };
      return { toObject: () => data };
    }
  }));

  const makeScene = (id, name, regionId, transitCfg) => {
    const tokensArr = [];
    const region = {
      id: regionId,
      name: `Region ${regionId}`,
      shapes: [{ type: "rectangle", x: 500, y: 500, width: 200, height: 200 }],
      flags: { "foundry-mayo-mcp": { transit: transitCfg } }
    };
    const scene = {
      id,
      name,
      width: 2000,
      height: 2000,
      grid: { size: 100 },
      levels: new Map(),
      initialLevel: null,
      tokens: {
        get: (tid) => tokensArr.find((t) => t.id === tid),
        find: (fn) => tokensArr.find(fn),
        filter: (fn) => tokensArr.filter(fn)
      },
      regions: new Map([[regionId, region]]),
      async activate() {},
      async createEmbeddedDocuments(type, docs) {
        if (type !== "Token") return [];
        const created = [];
        for (const d of docs) {
          const tok = {
            id: `tok_${nextTokenSeq++}`,
            ...d,
            actor: d.actorId === shipActor.id ? shipActor : pcActors.find((a) => a.id === d.actorId),
            async update(upd) {
              Object.assign(this, upd);
              await transitApi.handleRegionEnter({
                scene,
                region,
                event: { user: selfUser, data: { token: this } }
              });
            }
          };
          tokensArr.push(tok);
          created.push(tok);
          // Simulate Foundry firing tokenEnter immediately when spawning inside destination region
          await transitApi.handleRegionEnter({
            scene,
            region,
            event: { user: selfUser, data: { token: tok } }
          });
        }
        return created;
      },
      async deleteEmbeddedDocuments(type, ids) {
        if (type !== "Token") return [];
        for (const tid of ids) {
          const idx = tokensArr.findIndex((t) => t.id === tid);
          if (idx >= 0) tokensArr.splice(idx, 1);
        }
        return ids;
      }
    };
    region.parent = scene;
    return { scene, region, tokensArr };
  };

  const sys = makeScene("sys", "System", "regSys", { mode: "ship-to-ship", toSceneId: "orbit", toRegionId: "regOrbit", choice: true });
  const orbit = makeScene("orbit", "Orbit", "regOrbit", { mode: "ship-to-crew", toSceneId: "planet", toRegionId: "regPlanet", choice: true });
  const planet = makeScene("planet", "Planet", "regPlanet", { mode: "crew-to-ship", toSceneId: "orbit", toRegionId: "regOrbit", choice: true });
  const scenesMap = new Map([
    ["sys", sys.scene],
    ["orbit", orbit.scene],
    ["planet", planet.scene]
  ]);
  scenesMap.find = (fn) => [...scenesMap.values()].find(fn);

  const actorsList = [shipActor, ...pcActors];
  globalThis.CONFIG = { Token: { documentClass: { schema: { fields: {} } } } };
  globalThis.foundry = {
    utils: { deepClone: (v) => structuredClone(v) },
    applications: {
      api: {
        DialogV2: {
          confirm: async () => {
            promptCount++;
            if (onPromptOpen) {
              const fn = onPromptOpen;
              onPromptOpen = null;
              await fn();
            }
            return promptResult;
          }
        }
      }
    }
  };
  globalThis.ui = { notifications: { info: () => {}, warn: () => {}, error: () => {} } };
  globalThis.game = {
    user: selfUser,
    users: { contents: [selfUser], activeGM: selfUser },
    settings: {
      get: (_mod, key) => settingsStore.get(key),
      set: async (_mod, key, val) => settingsStore.set(key, val)
    },
    actors: {
      contents: actorsList,
      get: (id) => actorsList.find((a) => a.id === id),
      find: (fn) => actorsList.find(fn)
    },
    scenes: scenesMap,
    socket: { emit: () => {} }
  };

  try {
    // 1. ship-to-ship arrival -> 0 popups
    transitApi._resetStateForTests();
    promptCount = 0;
    await transitApi.executeTransitAsGM({
      transitMode: "ship-to-ship",
      fromSceneId: "sys",
      toSceneId: "orbit",
      toRegionId: "regOrbit"
    });
    assert.equal(promptCount, 0, "ship-to-ship arrival must not open a confirmation dialog");

    // 2. ship-to-crew arrival spawns 4 PCs inside destination region -> 0 popups
    transitApi._resetStateForTests();
    promptCount = 0;
    await transitApi.executeTransitAsGM({
      transitMode: "ship-to-crew",
      fromSceneId: "orbit",
      toSceneId: "planet",
      toRegionId: "regPlanet"
    });
    assert.equal(planet.tokensArr.length, 4);
    assert.equal(promptCount, 0, "ship-to-crew arrival spawning 4 PCs must open 0 dialogs");

    // 3. crew-to-ship arrival -> 0 popups
    transitApi._resetStateForTests();
    promptCount = 0;
    await transitApi.executeTransitAsGM({
      transitMode: "crew-to-ship",
      fromSceneId: "planet",
      toSceneId: "orbit",
      toRegionId: "regOrbit"
    });
    assert.equal(promptCount, 0, "crew-to-ship arrival must open 0 dialogs");

    // 4. After arrival settle window clears, re-entering destination region opens 1 popup
    transitApi._resetStateForTests();
    promptCount = 0;
    promptResult = false;
    await transitApi.handleRegionEnter({
      scene: orbit.scene,
      region: orbit.region,
      event: { user: selfUser, data: { token: orbit.tokensArr[0] } }
    });
    assert.equal(promptCount, 1, "Re-entering after settle must open 1 dialog");

    // 5. Canceling ("Stay Here") leaves no blocking cooldown so immediate re-entry opens another dialog
    await transitApi.handleRegionEnter({
      scene: orbit.scene,
      region: orbit.region,
      event: { user: selfUser, data: { token: orbit.tokensArr[0] } }
    });
    assert.equal(promptCount, 2, "Canceling must not block immediate re-entry");

    // 6. Simultaneous entry of 4 PCs into a crew-to-ship region -> ONLY 1 popup (not 4)
    transitApi._resetStateForTests();
    promptCount = 0;
    promptResult = false;
    const groupToks = pcActors.map((a, i) => ({ id: `grp_${i}`, actorId: a.id, actor: a }));
    let resolveGate;
    const gate = new Promise((res) => { resolveGate = res; });
    const origConfirm = globalThis.foundry.applications.api.DialogV2.confirm;
    globalThis.foundry.applications.api.DialogV2.confirm = async () => {
      promptCount++;
      await gate;
      return false;
    };
    const entries = groupToks.map((t) =>
      transitApi.handleRegionEnter({
        scene: planet.scene,
        region: planet.region,
        event: { user: selfUser, data: { token: t } }
      })
    );
    await new Promise((res) => setTimeout(res, 10));
    resolveGate();
    await Promise.all(entries);
    globalThis.foundry.applications.api.DialogV2.confirm = origConfirm;
    assert.equal(promptCount, 1, `Simultaneous 4-PC entry must open only 1 dialog, got ${promptCount}`);
  } finally {
    transitApi._resetStateForTests();
    globalThis.game = saved.game;
    globalThis.ui = saved.ui;
    globalThis.CONFIG = saved.CONFIG;
    globalThis.foundry = saved.foundry;
    globalThis.Dialog = saved.Dialog;
  }
});

test("45. regions.link_scenes creates smart-transit behaviors listening on tokenMoveIn", async () => {
  const savedGame = globalThis.game;
  const savedConfig = globalThis.CONFIG;
  const makeMockScene = (id, name) => {
    const regions = [];
    return {
      id,
      name,
      width: 2000,
      height: 2000,
      padding: 0,
      dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 2000, sceneHeight: 2000 },
      grid: { size: 100 },
      levels: new Map(),
      regions,
      async createEmbeddedDocuments(type, docs) {
        if (type !== "Region") return [];
        const created = docs.map((d, idx) => {
          const r = {
            id: `${id}_r${regions.length + idx}`,
            uuid: `Scene.${id}.Region.${id}_r${regions.length + idx}`,
            ...d,
            behaviors: { contents: [...(d.behaviors ?? [])] },
            async update(upd) {
              for (const [k, v] of Object.entries(upd)) {
                if (k.startsWith("flags.")) {
                  const parts = k.split(".");
                  let cur = this;
                  for (let i = 0; i < parts.length - 1; i++) {
                    cur[parts[i]] = cur[parts[i]] ?? {};
                    cur = cur[parts[i]];
                  }
                  cur[parts[parts.length - 1]] = v;
                }
              }
            },
            async createEmbeddedDocuments(bType, bDocs) {
              if (bType !== "RegionBehavior") return [];
              this.behaviors.contents.push(...bDocs);
              return bDocs;
            }
          };
          regions.push(r);
          return r;
        });
        return created;
      }
    };
  };

  const sOrbit = makeMockScene("sOrbit", "Test Orbit");
  const sPlanet = makeMockScene("sPlanet", "Test Planet");
  const sSys = makeMockScene("sSys", "Test System");
  const allScenes = [sOrbit, sPlanet, sSys];

  globalThis.CONFIG = {};
  globalThis.game = {
    scenes: {
      contents: allScenes,
      get: (id) => allScenes.find((s) => s.id === id),
      find: (fn) => allScenes.find(fn)
    }
  };

  try {
    const res1 = await regionHandlers["regions.link_scenes"]({
      fromSceneId: "sOrbit",
      fromZone: { type: "ellipse", x: 0.5, y: 0.5, radiusX: 0.05, radiusY: 0.05 },
      toSceneId: "sPlanet",
      toZone: { type: "rectangle", x: 0.2, y: 0.5, width: 0.1, height: 0.1 },
      transitMode: "ship-to-crew",
      bidirectional: true,
      choice: true
    });
    assert.deepEqual(res1.from.region.behaviors[0].system.events, ["tokenMoveIn"]);
    assert.deepEqual(res1.to.region.behaviors[0].system.events, ["tokenMoveIn"]);

    const res2 = await regionHandlers["regions.link_scenes"]({
      fromSceneId: "sSys",
      fromZone: { type: "ellipse", x: 0.6, y: 0.4, radiusX: 0.05, radiusY: 0.05 },
      toSceneId: "sOrbit",
      toZone: { type: "rectangle", x: 0.1, y: 0.5, width: 0.1, height: 0.16 },
      transitMode: "ship-to-ship",
      bidirectional: true,
      choice: true
    });
    assert.deepEqual(res2.from.region.behaviors[0].system.events, ["tokenMoveIn"]);
    assert.deepEqual(res2.to.region.behaviors[0].system.events, ["tokenMoveIn"]);
  } finally {
    globalThis.game = savedGame;
    globalThis.CONFIG = savedConfig;
  }
});

test("46. Regression: findLastProcessedMarker handles live {ts, iso} markers and buildReviewDocs keeps repoRoot when skipValidate=true", () => {
  const epoch = Date.parse("2026-12-20T10:00:00.000Z");
  const marker = findLastProcessedMarker([
    { type: "session.marker", label: "Session 7 Processed", ts: epoch, iso: "2026-12-20T10:00:00.000Z" }
  ]);
  assert.ok(marker);
  assert.equal(marker.sessionNumber, 7);
  assert.equal(marker.isoTime, "2026-12-20T10:00:00.000Z");

  // Also handles numeric-only ts without throwing RangeError
  const numOnly = findLastProcessedMarker([
    { type: "session.marker", label: "Session 8 Processed", ts: epoch + 60000 }
  ]);
  assert.ok(numOnly);
  assert.equal(numOnly.sessionNumber, 8);

  const repoRoot = makeTempRepo();
  const mapDir = path.join(repoRoot, "campaign-notes", "maps", "systems", "rev-root");
  fs.mkdirSync(mapDir, { recursive: true });
  fs.writeFileSync(path.join(mapDir, "s1.png"), TINY_PNG);
  fs.mkdirSync(path.join(repoRoot, "campaign-notes"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      packs: {
        "mage-hand-press-dark-matter.monsters": [
          { id: "IMP1", uuid: "Compendium.mage-hand-press-dark-matter.monsters.Actor.IMP1", name: "Void Guard", type: "npc", cr: 1 }
        ]
      }
    }),
    "utf8"
  );
  const spec = makeValidSystemSpec();
  spec.slug = "rev-root";
  spec.scenes[0].tier = "L";
  spec.scenes[0].localMapPath = "campaign-notes/maps/systems/rev-root/s1.png";
  spec.importActors = ["Void Guard"];
  const rev = buildReviewDocs(spec, { repoRoot, skipValidate: true, qaOverlays: false });
  const readme = fs.readFileSync(rev.readmePath, "utf8");
  assert.match(readme, /Void Guard/);
  assert.match(readme, /12000×12000/);
});

test("47. Regression: compileBlueprint --sync preserves ship decks[], imported scene geometry, and sector foundry.* IDs", async () => {
  // 47a. Ship interior --sync --only actors preserves decks[]
  const shipRepo = makeTempRepo();
  const makeLocalShipSpec = () => ({
    schemaVersion: 1,
    kind: "ship-interior",
    name: "Test Frigate",
    slug: "test-frigate",
    ship: { manufacturer: "Aegis", shipClass: "Frigate", ensureCompendium: true },
    folders: [{ path: "Jump Encounters/Shared & Boarding/Aegis/Test Frigate", types: ["Scene", "JournalEntry", "Actor"] }],
    actors: [{ key: "capt", name: "Capt", mode: "custom", type: "npc", shorthand: { biography: "Bio" }, actions: [{ name: "Zap", kind: "rwak" }] }],
    scenes: [
      {
        key: "deck1",
        name: "Deck 1",
        role: "ship-deck",
        deckNumber: 1,
        tier: "M",
        localMapPath: "campaign-notes/maps/systems/test-sys/deck.png"
      }
    ],
    links: []
  });
  const shipSpec = makeLocalShipSpec();
  let seq = 1;
  const mkMock = () => {
    const calls = [];
    return {
      calls,
      async uploadFile(localPath, opts) {
        return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 100, height: 100 } };
      },
      async request(action, params) {
        calls.push({ action, params });
        const id = `ID${seq++}`;
        switch (action) {
          case "world.status": return { foundryVersion: "14" };
          case "compendiums.create_pack": return { collection: "world.darkmatter-ship-interiors" };
          case "folders.create": return { id };
          case "scenes.create": return { id };
          case "scenes.update": return { id: params.sceneId };
          case "compendiums.import": return { id };
          case "actors.list": return [];
          case "actors.create": return { id };
          case "actors.update": return { id: params.actorId };
          case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
          case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
          case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
          case "journals.create": return { id };
          case "journals.upsert_page": return { id: params.journalId };
        case "journals.update": return { id: params.journalId, ownership: params.ownership };
          case "scenes.walls_lights": return { createdCount: 1, walls: [], lights: [] };
          case "tokens.list": return [];
          case "tokens.place": return { tokens: (params.tokens ?? []).map((_, i) => ({ id: `T${i}` })) };
          case "notes.list": return [];
          case "notes.place": return { createdCount: 1, journalId: `NJ${seq++}` };
          case "scenes.sounds": return { sounds: [], createdCount: 0 };
          case "playlists.manage": return { playlist: { id: "PL1" } };
          case "regions.link_scenes": return { fromRegion: { id: `RF${seq}` }, toRegion: { id: `RT${seq}` } };
          default: return { ok: true };
        }
      }
    };
  };

  const shipClient1 = mkMock();
  const shipDeploy = await compileBlueprint(shipSpec, shipClient1, { repoRoot: shipRepo });
  const shipBefore = readJsonFile(shipDeploy.manifestPath);
  assert.ok(shipBefore.decks.length >= 1);

  const shipClient2 = mkMock();
  await compileBlueprint(shipSpec, shipClient2, { repoRoot: shipRepo, sync: true, only: "actors" });
  const shipAfter = readJsonFile(shipDeploy.manifestPath);
  assert.equal(shipAfter.decks.length, shipBefore.decks.length);
  assert.equal(shipAfter.decks[0].sceneId, shipBefore.decks[0].sceneId);

  // 47b. Imported scene --sync does NOT wipe baked walls/lights/notes/sounds when spec omits them
  const impRepo = makeTempRepo();
  const impSpec = makeLocalShipSpec();
  impSpec.scenes = [
    {
      key: "deck1",
      name: "Imported Deck",
      role: "ship-deck",
      deckNumber: 1,
      mode: "import",
      compendiumUuid: "Compendium.world.darkmatter-ship-interiors.Scene.IMP1"
    }
  ];
  impSpec.links = [];
  const impClient1 = mkMock();
  await compileBlueprint(impSpec, impClient1, { repoRoot: impRepo });
  const impClient2 = mkMock();
  await compileBlueprint(impSpec, impClient2, { repoRoot: impRepo, sync: true });
  assert.ok(!impClient2.calls.some((c) => c.action === "scenes.walls_lights" && (c.params.operation === "deleteWalls" || c.params.operation === "deleteLights")));
  assert.ok(!impClient2.calls.some((c) => c.action === "notes.delete"));
  assert.ok(!impClient2.calls.some((c) => c.action === "scenes.sounds" && c.params.operation === "deleteSounds"));
  const impSceneUpdate = impClient2.calls.find((c) => c.action === "scenes.update");
  assert.equal(impSceneUpdate.params.updates["grid.size"], undefined);
  assert.equal(impSceneUpdate.params.updates.gridSize, undefined);
});

test("48. Regression: world.list_generated respects types filter with batch, compendiums.upsert_item cleans stale activities & non-weapon damage", async () => {
  const savedGame = globalThis.game;
  const savedConfig = globalThis.CONFIG;
  const savedFoundry = globalThis.foundry;

  const mockRegion = { id: "REG1", uuid: "Scene.S1.Region.REG1", name: "Link", flags: { "foundry-mayo-mcp": { generated: true, batch: "b1" } } };
  const mockActor = { id: "ACT1", uuid: "Actor.ACT1", name: "NPC", flags: { "foundry-mayo-mcp": { generated: true, batch: "b1" } } };

  const mockPackDoc = {
    id: "ITEM1",
    uuid: "Compendium.world.loot.Item.ITEM1",
    name: "Plasma Grenade",
    type: "consumable",
    img: "x.png",
    system: { activities: new Map([["oldAct1", { type: "save" }]]) },
    lastUpdate: null,
    async update(payload) { this.lastUpdate = payload; }
  };
  const mockPack = {
    collection: "world.loot",
    documentName: "Item",
    locked: false,
    async getIndex() {
      return {
        get: (id) => (id === "ITEM1" ? { _id: "ITEM1", name: "Plasma Grenade" } : null),
        find: (fn) => [{ _id: "ITEM1", name: "Plasma Grenade" }].find(fn)
      };
    },
    async getDocument() { return mockPackDoc; }
  };
  let levelBgUpdated = null;
  const mockLevel = {
    id: "LVL1",
    background: { src: "old/template.webp" },
    async update(patch) { levelBgUpdated = patch["background.src"]; }
  };
  const mockTemplateScene = {
    id: "TPL1",
    name: "Template",
    toObject: () => ({ name: "Template", levels: [{ _id: "LVL1", background: { src: "old/template.webp" } }] })
  };

  globalThis.foundry = {
    utils: {
      deepClone: (o) => structuredClone(o),
      mergeObject: (a, b) => ({ ...a, ...b }),
      randomID: () => `rnd${Math.random().toString(36).slice(2, 8)}`
    }
  };
  globalThis.CONFIG = { Level: { documentClass: class {} } };
  const origScene = globalThis.Scene;
  const origConst = globalThis.CONST;
  globalThis.CONST = { SCENE_FOG_MODES: { EXPLORED: 1 } };
  globalThis.Scene = {
    async create(data) {
      return {
        id: "S_NEW",
        uuid: "Scene.S_NEW",
        name: data.name,
        width: data.width ?? 1000,
        height: data.height ?? 1000,
        grid: data.grid ?? { size: 100 },
        initialLevel: "LVL1",
        levels: { size: 1, get: () => mockLevel, contents: [mockLevel] },
        folder: null,
        active: false
      };
    }
  };
  globalThis.game = {
    version: "14.0",
    system: { id: "dnd5e" },
    scenes: {
      contents: [
        { id: "S1", name: "Map", flags: {}, regions: { contents: [mockRegion], get: (id) => (id === "REG1" ? mockRegion : null) } },
        mockTemplateScene
      ],
      get: (id) => (id === "TPL1" ? mockTemplateScene : null),
      find: (fn) => [mockTemplateScene].find(fn)
    },
    actors: { contents: [mockActor] },
    items: { contents: [] },
    journal: { contents: [] },
    tables: { contents: [] },
    playlists: { contents: [] },
    macros: { contents: [] },
    folders: { contents: [] },
    packs: {
      filter: () => [],
      get: (id) => (id === "world.loot" ? mockPack : null),
      find: (fn) => [mockPack].find(fn)
    }
  };

  try {
    const resActorsOnly = await worldHandlers["world.list_generated"]({ types: ["Actor"], batch: "b1", includeCompendiums: false });
    assert.equal(resActorsOnly.documents.some((d) => d.type === "Actor"), true);
    assert.equal(resActorsOnly.documents.some((d) => d.type === "Region"), false);

    const resRegions = await worldHandlers["world.list_generated"]({ batch: "b1", includeCompendiums: false });
    assert.equal(resRegions.documents.some((d) => d.type === "Region"), true);

    await compendiumHandlers["compendiums.upsert_item"]({
      packId: "world.loot",
      name: "Plasma Grenade",
      type: "consumable",
      action: { name: "Throw", kind: "rwak", range: 60, damage: [{ number: 3, denomination: 6, type: "fire" }] }
    });
    assert.equal(mockPackDoc.lastUpdate.system.activities["-=oldAct1"], null);
    const newActKey = Object.keys(mockPackDoc.lastUpdate.system.activities).find((k) => !k.startsWith("-="));
    assert.ok(mockPackDoc.lastUpdate.system.activities[newActKey].damage.parts.length === 1);

    await sceneHandlers["scenes.create"]({
      name: "Cloned Deck",
      templateScene: "TPL1",
      background: "new/deck.webp"
    });
    assert.equal(levelBgUpdated, "new/deck.webp");
  } finally {
    globalThis.Scene = origScene;
    globalThis.CONST = origConst;
    globalThis.game = savedGame;
    globalThis.CONFIG = savedConfig;
    globalThis.foundry = savedFoundry;
  }
});

test("49. Regression: actors.update validates UUIDs before deleting items; notes.place keeps entryId & deduplicates labels; tokens.place centers", async () => {
  const savedGame = globalThis.game;
  const savedFoundry = globalThis.foundry;
  const savedFromUuid = globalThis.fromUuid;

  let deletedItemIds = null;
  const mockActor = {
    id: "A1",
    uuid: "Actor.A1",
    name: "Hero",
    type: "npc",
    img: "x.png",
    folder: null,
    items: { contents: [{ id: "I1", name: "Old Blade" }], size: 1 },
    hasPlayerOwner: false,
    prototypeToken: { width: 2, height: 2 },
    async update() {},
    async deleteEmbeddedDocuments(_t, ids) { deletedItemIds = ids; },
    async createEmbeddedDocuments(_t, docs) { return docs; },
    async getTokenDocument(overrides) { return { toObject: () => ({ ...overrides }) }; }
  };

  let noteUpdates = null;
  let noteDocsCreated = null;
  const mockJournal = {
    id: "J1",
    name: "Notes",
    folder: null,
    pages: { contents: [{ id: "P1", name: "Bridge" }] },
    async updateEmbeddedDocuments(_t, docs) { noteUpdates = docs; },
    async createEmbeddedDocuments(_t, docs) { return docs.map((d, i) => ({ id: `NP${i}`, name: d.name })); }
  };
  let placedTokens = null;
  const mockScene = {
    id: "S1",
    name: "Deck",
    width: 1000,
    height: 1000,
    padding: 0,
    grid: { size: 100 },
    notes: { contents: [] },
    tokens: { contents: [], map: () => [] },
    async createEmbeddedDocuments(type, docs) {
      if (type === "Note") { noteDocsCreated = docs; return docs.map((d, i) => ({ id: `N${i}`, ...d })); }
      if (type === "Token") { placedTokens = docs; return docs.map((d, i) => ({ id: `T${i}`, ...d })); }
      return docs;
    }
  };

  globalThis.foundry = { utils: { deepClone: (o) => structuredClone(o), mergeObject: (a, b) => ({ ...a, ...b }) } };
  globalThis.fromUuid = async () => null;
  globalThis.game = {
    actors: { contents: [mockActor], get: (id) => (id === "A1" ? mockActor : null), find: (fn) => [mockActor].find(fn) },
    scenes: { contents: [mockScene], get: (id) => (id === "S1" ? mockScene : null), find: (fn) => [mockScene].find(fn) },
    journal: { contents: [mockJournal], get: (id) => (id === "J1" ? mockJournal : null), find: (fn) => [mockJournal].find(fn) }
  };

  try {
    await assert.rejects(
      () => actorHandlers["actors.update"]({ actorId: "A1", replaceItems: true, compendiumItemUuids: ["Compendium.bad.Item.123"] }),
      /not found/i
    );
    assert.equal(deletedItemIds, null);

    await noteHandlers["notes.place"]({
      sceneId: "S1",
      journalId: "J1",
      notes: [
        { label: "Bridge", x: 0.2, y: 0.2, contentHtml: "<p>V1</p>" },
        { label: "Bridge", x: 0.3, y: 0.3, contentHtml: "<p>V2</p>" },
        { label: "External", x: 0.4, y: 0.4, entryId: "J_EXT" }
      ]
    });
    assert.equal(noteUpdates.length, 1);
    assert.equal(noteUpdates[0]["text.content"], "<p>V2</p>");
    assert.equal(noteDocsCreated[2].entryId, "J_EXT");
    assert.equal(noteDocsCreated[2].pageId, null);

    await tokenHandlers["tokens.place"]({
      sceneId: "S1",
      coordMode: "normalized",
      tokens: [{ actorId: "A1", x: 0.5, y: 0.5 }]
    });
    // 2x2 token centered at (500, 500) -> top-left (400, 400)
    assert.equal(placedTokens[0].x, 400);
    assert.equal(placedTokens[0].y, 400);
  } finally {
    globalThis.game = savedGame;
    globalThis.foundry = savedFoundry;
    globalThis.fromUuid = savedFromUuid;
  }
});

test("50. Regression: markdownToFoundryHtml preserves Windows paths/inline code; applySessionUpdates unhides revealed lanes; auditWorld skips Item folders", async () => {
  const html = markdownToFoundryHtml("Check `2 * 5` and **bold *inner***\n* * *\nC:\\Users\\nexus\\file.md");
  assert.match(html, /<code>2 \* 5<\/code>/);
  assert.match(html, /<strong>bold <em>inner<\/em><\/strong>/);
  assert.match(html, /<hr>/);
  assert.match(html, /C:\\Users\\nexus\\file\.md/);

  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "test-sec");
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(
    path.join(secDir, "sector.json"),
    JSON.stringify({
      sectorCode: "S99",
      sectorName: "Test Sec",
      slug: "test-sec",
      stars: [{ id: "a", name: "A", x: 0.3, y: 0.3, tier: "maw", maw: true }, { id: "b", name: "B", x: 0.7, y: 0.7 }],
      lanes: [{ from: "a", to: "b", type: "secret", hidden: true }],
      foundry: { sceneId: "SC1" }
    }),
    "utf8"
  );
  const mockClient = {
    async request(action) {
      if (action === "scenes.list") return [];
      if (action === "actors.list") return [];
      if (action === "journals.list") return [];
      if (action === "folders.list") return [{ id: "FI", type: "Item", name: "Loot", path: "Loot", parentId: null }];
      if (action === "rolltables.manage") return { tables: [] };
      if (action === "playlists.manage") return { playlists: [] };
      return { ok: true };
    }
  };
  await applySessionUpdates(
    { sectorReveals: [{ sectorSlug: "test-sec", revealLanes: [{ from: "a", to: "b", newType: "frontier" }], rerenderChart: false }] },
    mockClient,
    { repoRoot, dryRun: false }
  );
  const secAfter = readJsonFile(path.join(secDir, "sector.json"));
  assert.equal(secAfter.lanes[0].type, "frontier");
  assert.equal(secAfter.lanes[0].hidden, false);

  const audit = await auditWorld(mockClient, { repoRoot });
  assert.equal(audit.emptyFolders.length, 0);
});

test("51. Regression: generate-batch.ps1 -SummaryOnly survives failed job and detects gridlineSuspected on OrderedDictionary", () => {
  if (process.platform !== "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "foundry-batch-reg-"));
  const manifest = path.join(tmpDir, "jobs.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify([
      {
        id: "missing-skip",
        kind: "map",
        outputPath: path.join(tmpDir, "does_not_exist.png"),
        skipGeneration: true
      }
    ]),
    "utf8"
  );
  const batchScript = path.join(REPO_ROOT, ".agents/skills/dnd-battle-maps/scripts/generate-batch.ps1");
  let stdout = "";
  try {
    execFileSync("powershell", ["-ExecutionPolicy", "Bypass", "-File", batchScript, "-ManifestPath", manifest, "-SummaryOnly"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
    assert.fail("Expected non-zero exit when job fails");
  } catch (err) {
    stdout = err.stdout || "";
  }
  const summary = JSON.parse(stdout);
  assert.equal(summary.ok, false);
  assert.equal(summary.failed, 1);
  assert.equal(summary.jobs[0].id, "missing-skip");
  assert.equal(summary.jobs[0].ok, false);
  assert.ok(Array.isArray(summary.gridlineWarnings));
});

test("52. Optional scene.save validates @REF/types and renders Encounter Prep (SAVE) in review docs", () => {
  const repoRoot = makeTempRepo();
  const artifactDir = path.join(repoRoot, "artifacts");

  // 52a. Valid save object with @REF passes validateBlueprint and renders in per-map MD + artifact
  const validSpec = makeValidSystemSpec();
  validSpec.scenes[1].save = {
    stakes: "PCs want @REF[loot:core_key] intact; @REF[actor:boss] wants to purge the core and escape.",
    action: [
      "Coolant valve floods mid-deck with fog (DC 13 Tech)",
      "Sliding bulkhead locks on odd rounds"
    ],
    visceral: ["Frost crackling over cracked floor grating"],
    escalations: [
      "Round 2+: Reinforcements breach the airlock",
      "Boss vents deck gravity if cornered"
    ]
  };
  const validRes = validateBlueprint(validSpec, { repoRoot });
  assert.equal(validRes.ok, true, `Expected valid spec, got errors: ${validRes.errors.join("; ")}`);

  const review = buildReviewDocs(validSpec, { repoRoot, artifactDir, qaOverlays: false });
  const systemMd = fs.readFileSync(review.perMapPages[0].path, "utf8");
  const deckMd = fs.readFileSync(review.perMapPages[1].path, "utf8");
  const artifactMd = fs.readFileSync(review.artifactPath, "utf8");

  assert.ok(!systemMd.includes("## Encounter Prep (SAVE)"), "Scene without save should omit SAVE section");
  assert.ok(deckMd.includes("## Encounter Prep (SAVE)"));
  assert.ok(deckMd.includes("- **S — Stakes:** PCs want **Core Keycard** *(Item)* intact; **Captain Vex** *(Actor)* wants to purge the core and escape."));
  assert.ok(deckMd.includes("- **A — Action:**\n  - Coolant valve floods mid-deck with fog (DC 13 Tech)\n  - Sliding bulkhead locks on odd rounds"));
  assert.ok(deckMd.includes("- **V — Visceral Details:** Frost crackling over cracked floor grating"));
  assert.ok(deckMd.includes("- **E — Escalations:**\n  - Round 2+: Reinforcements breach the airlock\n  - Boss vents deck gravity if cornered"));
  assert.ok(artifactMd.includes("## Encounter Prep (SAVE)"));
  assert.ok(artifactMd.includes("**Captain Vex** *(Actor)* wants to purge the core"));

  // 52b. Invalid @REF and bad field types inside scene.save are rejected
  const badSpec = makeValidSystemSpec();
  badSpec.scenes[1].save = {
    stakes: "Confront @REF[actor:missing_npc] before launch.",
    action: 123,
    visceral: ["Valid cue", 42],
    escalations: "Keep flexible"
  };
  const badRes = validateBlueprint(badSpec, { repoRoot });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => e.includes("save.stakes") && e.includes("missing_npc")));
  assert.ok(badRes.errors.some((e) => e.includes("save.action") && e.includes("string or string[]")));
  assert.ok(badRes.errors.some((e) => e.includes("save.visceral[1]") && e.includes("expected string")));

  // 52c. Non-object scene.save is rejected
  const nonObjSpec = makeValidSystemSpec();
  nonObjSpec.scenes[1].save = ["not an object"];
  const nonObjRes = validateBlueprint(nonObjSpec, { repoRoot });
  assert.equal(nonObjRes.ok, false);
  assert.ok(nonObjRes.errors.some((e) => e.includes(".save: expected object")));
});

test("53. Scene SAVE brief compiles to top-sorted Scene Brief (SAVE) page, binds Scene Journal Notes, handles pinless/sync modes, and Foundry handlers support sort/journal fields", async () => {
  const repoRoot = makeTempRepo();

  // Helper mock tracking call order and realistic journal/page IDs
  const makeMock = () => {
    const calls = [];
    let seq = 1;
    const notesJournalByScene = new Map();
    const client = {
      calls,
      async uploadFile(localPath, opts) {
        return { path: `${opts.targetDir}/${path.basename(localPath)}`, dimensions: { width: 1, height: 1 } };
      },
      async request(action, params) {
        calls.push({ action, params });
        const id = `S53_${seq++}`;
        switch (action) {
          case "world.status": return { foundryVersion: "14" };
          case "folders.create": return { id };
          case "scenes.create": return { id };
          case "scenes.update": return { id: params.sceneId };
          case "compendiums.upsert_item": return { id, uuid: `Compendium.${params.packId}.Item.${id}` };
          case "actors.list": return [];
          case "compendiums.import": return { id };
          case "actors.create": return { id };
          case "compendiums.upsert_actor": return { id, uuid: `Compendium.world.darkmatter-generated.Actor.${id}` };
          case "rolltables.manage": return { table: { id, uuid: `RollTable.${id}` } };
          case "journals.create": return {
            id: `J_${id}`,
            name: params.name,
            pages: (params.pages ?? []).map((p, i) => ({ id: `P_${id}_${i}`, name: p.name, type: p.type }))
          };
          case "journals.upsert_page": return {
            action: "created",
            journalId: params.journalId,
            pageId: `P_${id}`,
            name: params.pageName
          };
          case "scenes.walls_lights": return { operation: params.operation, walls: [], lights: [], createdCount: 0 };
          case "tokens.list": return [];
          case "tokens.place": return { tokens: (params.tokens ?? []).map((_, i) => ({ id: `${id}_t${i}` })) };
          case "notes.list": return [];
          case "notes.delete": return { deletedCount: 0 };
          case "notes.place": {
            const jid = notesJournalByScene.get(params.sceneId) ?? `NJ_${id}`;
            notesJournalByScene.set(params.sceneId, jid);
            return { createdCount: params.notes.length, journalId: jid, journal: { id: jid, name: params.journalName } };
          }
          case "scenes.sounds": return { operation: params.operation, sounds: [], createdCount: 0 };
          case "playlists.manage": return { playlist: { id } };
          case "regions.link_scenes": return { fromRegion: { id: `FR_${id}` }, toRegion: { id: `TR_${id}` } };
          case "regions.delete": return { deletedCount: 1 };
          default: throw new Error(`Unexpected mock action: ${action}`);
        }
      }
    };
    return client;
  };

  // 53a. Scene 0 has SAVE brief + 0 notes; Scene 1 has SAVE brief + hooks + notes
  const spec = makeValidSystemSpec();
  spec.scenes[0].notes = [];
  spec.scenes[0].save = {
    summary: "Orbital approach through shifting debris.",
    stakes: "Secure safe jump window before patrol arrival.",
    action: ["Magnetized debris clusters drift across the lane"],
    visceral: "Amber beacon glinting off hull ribs",
    escalations: "Sensor sweep locks onto drive signature"
  };
  spec.scenes[1].save = {
    summary: "Stand-off over the core vault.",
    stakes: "Keep @REF[loot:core_key] out of @REF[actor:boss]'s hands.",
    action: ["Steam valve blinds center corridor (DC 13 Tech)", "Airlock override console"],
    visceral: ["Frost crackling on cracked deck grating"],
    escalations: ["Round 2+: Reinforcements breach airlock"]
  };
  spec.scenes[1].hooks = {
    primary: "Intercept the broker before departure.",
    conflict: "Dock security wants both sides detained.",
    campaignTieIn: "Links directly to the Sector Front."
  };

  // Check dry-run plan
  const dry = await compileBlueprint(spec, null, { repoRoot, dryRun: true });
  assert.ok(dry.operations.some((o) => o.action === "journals.create" && o.summary.includes(SAVE_BRIEF_PAGE_NAME)));
  assert.ok(dry.operations.some((o) => o.action === "journals.upsert_page" && o.summary.includes(SAVE_BRIEF_PAGE_NAME)));
  assert.ok(dry.operations.some((o) => o.action === "scenes.update" && o.summary.includes("Journal Notes") && o.summary.includes(SAVE_BRIEF_PAGE_NAME)));

  // Live run
  const client1 = makeMock();
  const live1 = await compileBlueprint(spec, client1, { repoRoot });
  assert.equal(live1.ok, true);

  const manifest1 = readExistingManifest(live1.manifestPath);
  const sysScene = manifest1.scenes.find((s) => s.key === "system");
  const sysSceneId = sysScene.id;
  const deckSceneId = manifest1.scenes.find((s) => s.key === "deck").id;

  // Verify JournalEntry folder was created for pinless Scene 0
  assert.ok(
    client1.calls.some((c) => c.action === "folders.create" && c.params.type === "JournalEntry" && c.params.path === sysScene.folderPath),
    "Expected JournalEntry folder for pinless scene with SAVE brief"
  );

  // Verify Scene 0 (pinless + save) created GM-only Map Notes journal with sort: 0 SAVE page & bound Scene.journal + journalEntryPage
  const sysJournalCreate = client1.calls.find(
    (c) => c.action === "journals.create" && c.params.name === `${spec.scenes[0].name} — Map Notes`
  );
  assert.ok(sysJournalCreate, "Expected journals.create for pinless scene SAVE brief");
  assert.equal(sysJournalCreate.params.ownership, undefined);
  assert.equal(sysJournalCreate.params.pages[0].name, SAVE_BRIEF_PAGE_NAME);
  assert.equal(sysJournalCreate.params.pages[0].sort, 0);
  assert.match(sysJournalCreate.params.pages[0].contentHtml, /<h3>S — Stakes<\/h3>/);
  assert.match(sysJournalCreate.params.pages[0].contentHtml, /Orbital approach through shifting debris\./);

  const sysBind = client1.calls.find((c) => c.action === "scenes.update" && c.params.sceneId === sysSceneId);
  assert.ok(sysBind);
  assert.match(sysBind.params.updates.journal, /^J_/);
  assert.match(sysBind.params.updates.journalEntryPage, /^P_/);

  // Verify Scene 1 (notes + save + hooks) ran notes.place -> journals.upsert_page (sort: 0) -> scenes.update
  const deckNotesIdx = client1.calls.findIndex((c) => c.action === "notes.place" && c.params.sceneId === deckSceneId);
  const deckSaveIdx = client1.calls.findIndex(
    (c) => c.action === "journals.upsert_page" && c.params.pageName === SAVE_BRIEF_PAGE_NAME
  );
  const deckBindIdx = client1.calls.findIndex(
    (c) => c.action === "scenes.update" && c.params.sceneId === deckSceneId
  );
  assert.ok(deckNotesIdx >= 0 && deckSaveIdx > deckNotesIdx && deckBindIdx > deckSaveIdx);
  const deckSaveCall = client1.calls[deckSaveIdx];
  assert.equal(deckSaveCall.params.sort, 0);
  assert.match(deckSaveCall.params.contentHtml, /@UUID\[Compendium\.world\.darkmatter-generated-loot\.Item\./);
  assert.match(deckSaveCall.params.contentHtml, /@UUID\[Actor\./);
  assert.match(deckSaveCall.params.contentHtml, /<h3>S — Stakes<\/h3>/);
  assert.match(deckSaveCall.params.contentHtml, /<h3>A — Action<\/h3>/);
  assert.match(deckSaveCall.params.contentHtml, /<h3>V — Visceral Details<\/h3>/);
  assert.match(deckSaveCall.params.contentHtml, /<h3>E — Escalations<\/h3>/);
  assert.match(deckSaveCall.params.contentHtml, /<h3>Plot Hooks<\/h3>/);
  const deckBindCall = client1.calls[deckBindIdx];
  assert.equal(deckBindCall.params.updates.journal, deckSaveCall.params.journalId);
  assert.match(deckBindCall.params.updates.journalEntryPage, /^P_/);

  // 53b. --sync with updated SAVE re-upserts AFTER replacePages: true and binds the new page ID
  const specSync1 = structuredClone(spec);
  specSync1.scenes[1].save.stakes = "Updated stakes: evacuate the crew intact.";
  const client2 = makeMock();
  await compileBlueprint(specSync1, client2, { repoRoot, sync: true, only: "notes" });
  const syncNotesIdx = client2.calls.findIndex((c) => c.action === "notes.place" && c.params.sceneId === deckSceneId);
  assert.equal(client2.calls[syncNotesIdx].params.replacePages, true);
  const syncSaveIdx = client2.calls.findIndex(
    (c) => c.action === "journals.upsert_page" && c.params.pageName === SAVE_BRIEF_PAGE_NAME && c.params.contentHtml.includes("Updated stakes")
  );
  const syncBindIdx = client2.calls.findIndex(
    (c) => c.action === "scenes.update" && c.params.sceneId === deckSceneId
  );
  assert.ok(syncSaveIdx > syncNotesIdx && syncBindIdx > syncSaveIdx);
  assert.match(client2.calls[syncBindIdx].params.updates.journalEntryPage, /^P_/);

  // 53c. --sync with SAVE removed clears journalEntryPage: null while keeping journal bound
  const specSync2 = structuredClone(spec);
  delete specSync2.scenes[1].save;
  const client3 = makeMock();
  await compileBlueprint(specSync2, client3, { repoRoot, sync: true, only: "notes" });
  const clearBind = client3.calls.find((c) => c.action === "scenes.update" && c.params.sceneId === deckSceneId);
  assert.ok(clearBind);
  assert.match(clearBind.params.updates.journal, /^NJ_/);
  assert.equal(clearBind.params.updates.journalEntryPage, null);

  // 53d. Direct Foundry handler checks: journals.create/upsert_page (sort), scenes.create/update/get (journal/journalEntryPage), notes.place (linkToScene)
  const savedGame = globalThis.game;
  const savedJournalEntry = globalThis.JournalEntry;
  const savedScene = globalThis.Scene;
  const savedFoundry = globalThis.foundry;
  const savedConfig = globalThis.CONFIG;
  const savedConst = globalThis.CONST;

  try {
    const journalStore = new Map();
    const sceneStore = new Map();
    let jSeq = 1;
    let pSeq = 1;

    const makeMockJournal = (data) => {
      const id = data._id || `MJ_${jSeq++}`;
      const pagesList = (data.pages ?? []).map((p) => {
        const pid = p._id || `MP_${pSeq++}`;
        const doc = {
          id: pid,
          name: p.name,
          type: p.type,
          sort: p.sort,
          text: p.text ?? { content: "", format: 1 },
          src: p.src ?? null,
          async update(u) {
            if (u.name !== undefined) doc.name = u.name;
            if (u["text.content"] !== undefined) doc.text.content = u["text.content"];
            if (u.src !== undefined) doc.src = u.src;
            if (u.sort !== undefined) doc.sort = u.sort;
          }
        };
        return doc;
      });
      const j = {
        id,
        uuid: `JournalEntry.${id}`,
        name: data.name,
        folder: null,
        pages: Object.assign([...pagesList], {
          contents: pagesList,
          get: (pid) => pagesList.find((p) => p.id === pid),
          find: (fn) => pagesList.find(fn),
          map: (fn) => pagesList.map(fn)
        }),
        async createEmbeddedDocuments(docType, docs) {
          assert.equal(docType, "JournalEntryPage");
          const created = docs.map((p) => {
            const pid = `MP_${pSeq++}`;
            const doc = {
              id: pid,
              name: p.name,
              type: p.type,
              sort: p.sort,
              text: p.text ?? { content: "", format: 1 },
              src: p.src ?? null,
              async update(u) {
                if (u.sort !== undefined) doc.sort = u.sort;
              }
            };
            pagesList.push(doc);
            j.pages.push(doc);
            return doc;
          });
          return created;
        },
        async deleteEmbeddedDocuments(docType, ids) {
          assert.equal(docType, "JournalEntryPage");
          for (const did of ids) {
            const idx = pagesList.findIndex((p) => p.id === did);
            if (idx >= 0) pagesList.splice(idx, 1);
          }
        }
      };
      journalStore.set(id, j);
      return j;
    };

    const makeMockScene = (data) => {
      const id = data._id || "MSC_1";
      const s = {
        id,
        uuid: `Scene.${id}`,
        name: data.name,
        active: false,
        navigation: Boolean(data.navigation),
        width: data.width ?? 1000,
        height: data.height ?? 1000,
        padding: data.padding ?? 0,
        grid: data.grid ?? { size: 100, type: 1 },
        dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 1000, sceneHeight: 1000 },
        journal: data.journal ?? null,
        journalEntryPage: data.journalEntryPage ?? null,
        playlist: data.playlist ?? null,
        playlistSound: data.playlistSound ?? null,
        folder: null,
        weather: "",
        tokens: Object.assign([], { size: 0, map: () => [] }),
        notes: Object.assign([], { size: 0, map: () => [] }),
        walls: Object.assign([], { size: 0, map: () => [] }),
        lights: Object.assign([], { size: 0, map: () => [] }),
        sounds: Object.assign([], { size: 0, contents: [] }),
        async update(payload) {
          if ("journal" in payload) s.journal = payload.journal;
          if ("journalEntryPage" in payload) s.journalEntryPage = payload.journalEntryPage;
        },
        async createEmbeddedDocuments(docType, docs) {
          if (docType === "Note") {
            return docs.map((d, i) => ({ id: `MN_${i}`, ...d }));
          }
          return [];
        }
      };
      sceneStore.set(id, s);
      return s;
    };

    globalThis.game = {
      version: "14",
      journal: {
        contents: [...journalStore.values()],
        get: (id) => journalStore.get(id),
        find: (fn) => [...journalStore.values()].find(fn)
      },
      scenes: {
        contents: [...sceneStore.values()],
        get: (id) => sceneStore.get(id),
        find: (fn) => [...sceneStore.values()].find(fn)
      }
    };
    globalThis.JournalEntry = { create: async (data) => makeMockJournal(data) };
    globalThis.Scene = { create: async (data) => makeMockScene(data) };
    globalThis.CONFIG = {};
    globalThis.CONST = { SCENE_FOG_MODES: { EXPLORED: 1 } };
    globalThis.foundry = {
      utils: {
        deepClone: (v) => structuredClone(v),
        mergeObject: (a, b) => ({ ...a, ...b })
      }
    };

    // journals.create preserves sort
    const jCreated = await journalHandlers["journals.create"]({
      name: "Handler Test Journal",
      pages: [{ name: SAVE_BRIEF_PAGE_NAME, contentHtml: "<p>brief</p>", sort: 0 }]
    });
    const jObj = journalStore.get(jCreated.id);
    assert.equal(jObj.pages[0].sort, 0);

    // journals.upsert_page sets sort on create and update
    const pCreated = await journalHandlers["journals.upsert_page"]({
      journalId: jCreated.id,
      pageName: "Extra",
      contentHtml: "<p>x</p>",
      sort: 50
    });
    assert.equal(jObj.pages.get(pCreated.pageId).sort, 50);
    await journalHandlers["journals.upsert_page"]({
      journalId: jCreated.id,
      pageId: pCreated.pageId,
      contentHtml: "<p>y</p>",
      sort: 5
    });
    assert.equal(jObj.pages.get(pCreated.pageId).sort, 5);

    // scenes.create accepts journalId/journalEntryPageId and scenes.get exposes them
    const sCreated = await sceneHandlers["scenes.create"]({
      name: "Handler Test Scene",
      journalId: jCreated.id,
      journalEntryPageId: jCreated.pages[0].id
    });
    globalThis.game.scenes.contents = [...sceneStore.values()];
    const sGot = await sceneHandlers["scenes.get"]({ sceneId: sCreated.id });
    assert.equal(sGot.journal, jCreated.id);
    assert.equal(sGot.journalEntryPage, jCreated.pages[0].id);

    // scenes.update translates journalId/journalEntryPageId shorthands
    await sceneHandlers["scenes.update"]({
      sceneId: sCreated.id,
      updates: { journalId: "J_NEW", journalEntryPageId: "P_NEW" }
    });
    const sUpdated = await sceneHandlers["scenes.get"]({ sceneId: sCreated.id });
    assert.equal(sUpdated.journal, "J_NEW");
    assert.equal(sUpdated.journalEntryPage, "P_NEW");

    // notes.place linkToScene binds scene.journal
    await noteHandlers["notes.place"]({
      sceneId: sCreated.id,
      journalId: jCreated.id,
      linkToScene: true,
      notes: [{ label: "Pin A", x: 0.5, y: 0.5, contentHtml: "<p>hi</p>" }]
    });
    assert.equal(sceneStore.get(sCreated.id).journal, jCreated.id);
  } finally {
    globalThis.game = savedGame;
    globalThis.JournalEntry = savedJournalEntry;
    globalThis.Scene = savedScene;
    globalThis.foundry = savedFoundry;
    globalThis.CONFIG = savedConfig;
    globalThis.CONST = savedConst;
  }
});

test("gatherContext surfaces handoff-brief.md, starMapNote, rumors, and atlas fallback; dry-run plans deletion-only graph-sync", async () => {
  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "brief-sec");
  const noBriefDir = path.join(repoRoot, "campaign-notes", "sectors", "nobrief-sec");
  fs.mkdirSync(secDir, { recursive: true });
  fs.mkdirSync(noBriefDir, { recursive: true });

  const makeSectorJson = (slug, code) => ({
    sectorCode: code,
    sectorName: `Sector ${code}`,
    slug,
    stars: [
      { id: "coord-star", name: "Coord Hub", tier: "maw", x: 0.5, y: 0.5 },
      { id: "label-star", name: "Cirrus (Ring Circuit)", tier: "star", x: 0.1, y: 0.1 }
    ],
    borderGates: [],
    lanes: [],
    factions: []
  });
  const makeSectorSpec = () => ({
    scenes: [
      {
        role: "sector-chart",
        notes: [
          { preset: "start", label: "Maw Pin", x: 0.51, y: 0.51, description: "Maw note body" },
          { preset: "area", label: "Cirrus / Ring Circuit", x: 0.85, y: 0.85, description: "Label fallback note body" }
        ]
      }
    ],
    rollTables: [
      { key: "rumors", name: "Sector Rumors", results: [{ name: "R1", text: "Dock whisper" }] }
    ],
    journals: [
      {
        key: "atlas",
        role: "atlas",
        pages: [
          { name: "Overlay", type: "image", src: "$gmChart" },
          { name: "Overview", content: "Atlas overview content" }
        ]
      }
    ]
  });

  fs.writeFileSync(path.join(secDir, "sector.json"), JSON.stringify(makeSectorJson("brief-sec", "S88")), "utf8");
  fs.writeFileSync(path.join(secDir, "sector-spec.json"), JSON.stringify(makeSectorSpec()), "utf8");
  fs.writeFileSync(path.join(secDir, "handoff-brief.md"), "# ANTIGRAVITY HANDOFF BRIEF - SECTOR\nLocked canon.\n", "utf8");

  fs.writeFileSync(path.join(noBriefDir, "sector.json"), JSON.stringify(makeSectorJson("nobrief-sec", "S89")), "utf8");
  fs.writeFileSync(path.join(noBriefDir, "sector-spec.json"), JSON.stringify(makeSectorSpec()), "utf8");

  // listSectors flags hasHandoffBrief accurately
  const listed = gatherContext({ repoRoot });
  const entryWith = listed.sectors.find((s) => s.slug === "brief-sec");
  const entryWithout = listed.sectors.find((s) => s.slug === "nobrief-sec");
  assert.equal(entryWith.hasHandoffBrief, true);
  assert.equal(entryWithout.hasHandoffBrief, false);

  // Coordinate-matched starMapNote + handoffBrief + rumors + sourceOfTruth (atlasPages omitted by default when brief exists)
  const ctxCoord = gatherContext({ repoRoot, sectorSlug: "brief-sec", starQuery: "coord-star" });
  assert.equal(ctxCoord.sector.sourceOfTruth.hasHandoffBrief, true);
  assert.equal(ctxCoord.sector.sourceOfTruth.handoffBriefPath, "campaign-notes/sectors/brief-sec/handoff-brief.md");
  assert.match(ctxCoord.sector.handoffBrief, /Locked canon/);
  assert.equal(ctxCoord.sector.starMapNote.label, "Maw Pin");
  assert.equal(ctxCoord.sector.rumors.length, 1);
  assert.deepEqual(ctxCoord.sector.atlasPageNames, ["Overview"]);
  assert.equal(ctxCoord.sector.atlasPages, undefined);

  // includeBrief: false omits handoffBrief; includeAtlas: true forces atlasPages
  const ctxFlags = gatherContext({ repoRoot, sectorSlug: "brief-sec", starQuery: "label-star", includeBrief: false, includeAtlas: true });
  assert.equal(ctxFlags.sector.handoffBrief, undefined);
  assert.equal(ctxFlags.sector.starMapNote.label, "Cirrus / Ring Circuit");
  assert.equal(ctxFlags.sector.atlasPages.length, 1);
  assert.equal(ctxFlags.sector.atlasPages[0].content, "Atlas overview content");

  // Fallback to atlasPages automatically when handoff-brief.md is absent
  const ctxNoBrief = gatherContext({ repoRoot, sectorSlug: "nobrief-sec", starQuery: "coord-star" });
  assert.equal(ctxNoBrief.sector.sourceOfTruth.hasHandoffBrief, false);
  assert.equal(ctxNoBrief.sector.handoffBrief, undefined);
  assert.equal(ctxNoBrief.sector.atlasPages.length, 1);
  assert.equal(ctxNoBrief.sector.atlasPages[0].name, "Overview");

  // Deletion-only spec.graph triggers graph-sync during dry-run
  const sysSpec = makeValidSystemSpec();
  sysSpec.graph = {
    removeNodeIds: ["stale-node"],
    removeEdges: [{ from: "a", to: "b", rel: "old" }]
  };
  const dry = await compileBlueprint(sysSpec, null, { repoRoot, dryRun: true });
  const graphOp = (dry.operations ?? []).find((op) => op.action === "local:campaign-graph.json");
  assert.ok(graphOp, "Expected dry-run to include a graph-sync operation for deletion-only patch");
  assert.match(graphOp.summary ?? graphOp.description ?? "", /remove 1 node/i);
  assert.match(graphOp.summary ?? graphOp.description ?? "", /remove 1 edge/i);
});

function makeSectorPostProcessFixture() {
  const repoRoot = makeTempRepo();
  const secDir = path.join(repoRoot, "campaign-notes", "sectors", "test-sec");
  const sysDir = path.join(repoRoot, "campaign-notes", "systems");
  const forgeSpecDir = path.join(sysDir, "forge");
  const lak13SpecDir = path.join(sysDir, "maw-01");
  fs.mkdirSync(secDir, { recursive: true });
  fs.mkdirSync(forgeSpecDir, { recursive: true });
  fs.mkdirSync(lak13SpecDir, { recursive: true });

  // compendium-index.json with a rank-and-file actor so it's NOT flagged as duplicate Category-2 NPC
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      updatedAt: "2026-12-26T00:00:00Z",
      packs: {
        "world.darkmatter-generated": [
          { uuid: "Compendium.world.darkmatter-generated.Actor.guard1", name: "Maw Guard", type: "Actor" }
        ]
      }
    }),
    "utf8"
  );

  const sectorJson = {
    sectorCode: "S99",
    sectorName: "Test Sector",
    slug: "test-sec",
    theme: "Test border sector.",
    foundry: {
      folderPath: "Generated Systems/Test Sector",
      sceneId: "sceneChart",
      atlasJournalId: "jourAtlas",
      handoutJournalId: "jourHandout",
      mapNotesJournalId: "jourChartNotes",
      rollTableIds: ["rtEnc"],
      playlistId: "pl1"
    },
    stars: [
      { id: "maw-01", name: "MAW-01 (MAW)", x: 0.5, y: 0.5, tier: "maw", maw: true, built: true, hidden: false, hook: "Starting hub maw-01.", systemSceneId: "sceneMaw01Sys" },
      { id: "cinder-s2", name: "FORGE\n(FORGE-2)", x: 0.7, y: 0.3, tier: "star", built: true, hidden: false, hook: "Raider hideout.", systemSceneId: "sceneForgeSys" },
      { id: "obsidian-spire", name: "EREBUS-X\n(OBSIDIAN SPIRE)", x: 0.85, y: 0.7, tier: "major", built: false, hidden: true, hook: "Hidden anomaly." }
    ],
    borderGates: [
      { id: "gate-s15", name: "→ Neighbor (S15)", x: 0.9, y: 0.1, tier: "gate", borderGate: true, targetSectorCode: "S15", targetSector: "Neighbor", targetSceneId: null }
    ],
    lanes: [
      { from: "gate-s15", to: "maw-01", type: "maw", risk: "Safe", hops: 1, notes: "Maw trunk" },
      { from: "maw-01", to: "cinder-s2", type: "hazard", risk: "Hazardous", hops: 1, notes: "Patrol lane to cinder-s2" }
    ],
    factions: [
      { name: "Raiders", fleet: "Skiff", goal: "Hold cinder-s2.", clock: "Strike maw-01 convoys." }
    ]
  };
  fs.writeFileSync(path.join(secDir, "sector.json"), JSON.stringify(sectorJson, null, 2), "utf8");

  const verseAtlas = {
    schemaVersion: 1,
    claimedCanonStars: {},
    sectors: {
      S99: { sectorCode: "S99", slug: "test-sec", foundrySceneId: "sceneChart", status: "built" },
      S15: { sectorCode: "S15", slug: "neighbor-sec", foundrySceneId: "sceneNeighborChart", status: "built" }
    }
  };
  fs.writeFileSync(path.join(repoRoot, "campaign-notes", "sectors", "verse-atlas.json"), JSON.stringify(verseAtlas, null, 2), "utf8");

  const graph = {
    schemaVersion: 1,
    campaign: "Test",
    lastUpdatedSession: 1,
    nodes: [
      { id: "maw-01", type: "station", name: "MAW-01", status: "built", foundryUuid: "Scene.sceneMaw01Sys", tags: ["test-sec"], summary: "Hub" },
      { id: "cinder-s2", type: "system", name: "Forge", status: "planned", tags: ["test-sec"], summary: "Old planned node" }
    ],
    edges: [
      { from: "maw-01", to: "cinder-s2", rel: "lane", note: "Hazard lane" }
    ]
  };
  fs.writeFileSync(path.join(repoRoot, "campaign-notes", "campaign-graph.json"), JSON.stringify(graph, null, 2), "utf8");

  // Built manifests
  fs.writeFileSync(
    path.join(sysDir, "maw-01.json"),
    JSON.stringify({
      systemName: "MAW-01 (Maw Station)",
      slug: "maw-01",
      partyLevel: 3,
      rootFolder: "Generated Systems/Test Sector/MAW-01",
      starChartJson: "campaign-notes/sectors/test-sec/sector.json",
      scenes: [
        { key: "sys", id: "sceneMaw01Sys", name: "MAW-01 — System", role: "system" },
        { key: "orbit", id: "sceneMaw01Orbit", name: "MAW-01 — Orbit", role: "orbit" }
      ],
      journals: [
        { key: "gm-dossier", id: "jourMaw01Dossier", name: "MAW-01 — GM System Dossier", role: "dossier" },
        { key: "player-scan", id: "jourMaw01Scan", name: "MAW-01 — Player Sensor Scan", role: "handout" }
      ],
      actors: [
        { key: "vance", id: "actVanceA", name: "Captain Vance" },
        { key: "guard", id: "actGuardA", name: "Maw Guard" },
        { key: "turret", id: "actSharedTurret", name: "Scrap Auto-Turret" }
      ],
      loot: [{ name: "Nav-Core", uuid: "Compendium.world.darkmatter-generated-loot.Item.nav1" }],
      rollTables: []
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(lak13SpecDir, "system-spec.json"),
    JSON.stringify({
      slug: "maw-01",
      name: "MAW-01 (Maw Station)",
      sector: { starId: "maw-01" },
      plotSpine: { summary: "Maw hub.", bullets: ["Meet Zeff."] },
      importActors: [{ key: "guard", name: "Maw Guard" }],
      actors: [{ key: "vance", name: "Captain Vance", shorthand: { cr: 3, biography: "Duplicate test." } }, { key: "turret", name: "Scrap Auto-Turret", shorthand: { cr: 1, biography: "Shared turret." } }],
      scenes: [
        { key: "sys", name: "MAW-01 — System", role: "system" },
        { key: "orbit", name: "MAW-01 — Orbit", role: "orbit", save: { stakes: "Portal control", action: "Lockdown", visceral: "Golden vortex", escalations: "Drones" } }
      ],
      journals: [
        { key: "gm-dossier", name: "MAW-01 — GM System Dossier", role: "dossier", pages: [{ name: "Overview", content: "Raiders stage inside Forge and talk to Captain Vance." }] },
        { key: "player-scan", name: "MAW-01 — Player Sensor Scan", role: "handout", pages: [{ name: "Scan", content: "Clear skies — definitely no mention of Erebus-X or GM-ONLY twists." }] }
      ]
    }),
    "utf8"
  );

  fs.writeFileSync(
    path.join(sysDir, "forge.json"),
    JSON.stringify({
      systemName: "Forge",
      slug: "forge",
      partyLevel: 3,
      rootFolder: "Generated Systems/Test Sector/Forge",
      starChartJson: "campaign-notes/sectors/test-sec/sector.json",
      scenes: [{ key: "sys", id: "sceneForgeSys", name: "Forge — System", role: "system" }],
      journals: [{ key: "gm-dossier", id: "jourForgeDossier", name: "Forge — GM System Dossier", role: "dossier" }],
      actors: [
        { key: "vance", id: "actVanceB", name: "Captain Vance" },
        { key: "guard", id: "actGuardB", name: "Maw Guard" },
        { key: "turret", id: "actSharedTurret", name: "Scrap Auto-Turret" }
      ],
      loot: [],
      rollTables: []
    }),
    "utf8"
  );
  fs.writeFileSync(
    path.join(forgeSpecDir, "system-spec.json"),
    JSON.stringify({
      slug: "forge",
      name: "Forge",
      sector: { starId: "cinder-s2" },
      plotSpine: { summary: "Pirate base.", bullets: ["Recover Nav-Core."] },
      importActors: [{ key: "guard", name: "Maw Guard" }],
      actors: [{ key: "vance", name: "Captain Vance", shorthand: { cr: 3, biography: "Orc boss." } }, { key: "turret", name: "Scrap Auto-Turret", shorthand: { cr: 1, biography: "Shared turret." } }],
      scenes: [{ key: "sys", name: "Forge — System", role: "system" }],
      journals: [{ key: "gm-dossier", name: "Forge — GM System Dossier", role: "dossier", pages: [{ name: "Overview", content: "Pirate hideout on cinder-s2." }] }]
    }),
    "utf8"
  );

  // sector-spec.json
  fs.writeFileSync(
    path.join(secDir, "sector-spec.json"),
    JSON.stringify({
      scenes: [{ role: "sector-chart", notes: [{ label: "MAW-01", description: "Hub @UUID[Scene.sceneMaw01Sys]{MAW-01}" }] }],
      journals: [
        { role: "atlas", name: "Test Sector — GM Sector Atlas", pages: [{ name: "Overview", content: "Covers cinder-s2 and @UUID[Scene.sceneMaw01Sys]{MAW-01}." }] },
        { role: "handout", name: "Test Sector — Astrogation Chart (Player Handout)", pages: [{ name: "Brief", content: "Public routes only." }] }
      ],
      rollTables: [{ name: "Rumors", results: [{ name: "R1", description: "Quiet space." }] }]
    }),
    "utf8"
  );

  return { repoRoot, secDir, sectorJsonPath: path.join(secDir, "sector.json") };
}

test("auditSector detects renamed-star match, ID leaks, dup NPCs, spoilers, missing cross-links, graph drift, and live traversal issues", async () => {
  const { repoRoot } = makeSectorPostProcessFixture();
  const outDir = path.join(repoRoot, "tmp-audit-out");

  // 1. Offline audit
  const offReport = await auditSector(null, { repoRoot, sectorSlug: "test-sec", outDir });
  assert.equal(offReport.mode, "offline");
  assert.equal(offReport.systems.length, 2);
  const forgeSys = offReport.systems.find((s) => s.slug === "forge");
  assert.equal(forgeSys.starId, "cinder-s2");
  assert.equal(forgeSys.matchMethod, "systemSceneId");

  // Leaked IDs: cinder-s2 IS flagged, maw-01 is NOT flagged
  assert.ok(offReport.idLeakIssues.some((l) => l.leakedId === "cinder-s2"));
  assert.ok(!offReport.idLeakIssues.some((l) => l.leakedId === "maw-01"));

  // Duplicate custom NPC: Captain Vance flagged, Maw Guard & shared-ID Scrap Auto-Turret NOT flagged
  assert.equal(offReport.duplicateActors.length, 1);
  assert.equal(offReport.duplicateActors[0].displayName, "Captain Vance");

  // Spoiler leak detected in Player Sensor Scan
  assert.ok(offReport.spoilerLeaks.some((s) => s.term.toLowerCase() === "erebus-x" && s.kind === "hidden-star"));
  assert.ok(offReport.spoilerLeaks.some((s) => s.term === "GM-ONLY" && s.kind === "gm-marker"));

  // Missing cross-links: Quest Compendium missing + Forge Scene missing in Atlas + plain-text candidate
  assert.ok(offReport.missingCrossLinks.some((c) => c.kind === "missing-quest-compendium"));
  assert.ok(offReport.missingCrossLinks.some((c) => c.kind === "atlas-missing-scene-link" && c.systemSlug === "forge"));
  assert.ok(offReport.missingCrossLinks.some((c) => c.kind === "candidate-crosslink" && c.suggestedUuid === "Scene.sceneForgeSys"));

  // Graph drift: cinder-s2 still planned + missing foundryUuid
  assert.ok(offReport.graphSyncIssues.some((g) => g.kind === "graph-stale-status" && g.nodeId === "cinder-s2"));
  assert.ok(offReport.graphSyncIssues.some((g) => g.kind === "graph-missing-uuid" && g.nodeId === "cinder-s2"));

  // Written artifacts exist
  assert.ok(fs.existsSync(path.join(outDir, "post-process-audit.json")));
  assert.ok(fs.existsSync(path.join(outDir, "post-process-report.md")));
  const md = formatSectorAuditMarkdown(offReport);
  assert.match(md, /Exact UUID Reference Cheat-Sheet/);
  assert.match(md, /@UUID\[Scene\.sceneForgeSys\]\{Forge — System\}/);

  // 2. Live mocked Foundry audit
  const mockLiveClient = {
    async request(method, params) {
      switch (method) {
        case "scenes.list":
          return [
            { id: "sceneChart", name: "S-99 - Test Sector — Star Chart", folder: "Generated Systems/Test Sector", navigation: true },
            { id: "sceneMaw01Sys", name: "MAW-01 — System", folder: "Generated Systems/Test Sector/MAW-01", navigation: false },
            { id: "sceneMaw01Orbit", name: "MAW-01 — Orbit", folder: "Generated Systems/Test Sector/MAW-01", navigation: false },
            { id: "sceneForgeSys", name: "Forge — System", folder: "Generated Systems/Test Sector/Forge", navigation: false }
          ];
        case "actors.list":
          return [
            { id: "actVanceA", name: "Captain Vance", folder: "Generated Systems/Test Sector/MAW-01" },
            { id: "actVanceB", name: "Captain Vance", folder: "Generated Systems/Test Sector/Forge" }
          ];
        case "journals.list":
          return [
            { id: "jourAtlas", name: "Test Sector — GM Sector Atlas", folder: "Generated Systems/Test Sector" },
            { id: "jourHandout", name: "Test Sector — Astrogation Chart (Player Handout)", folder: "Generated Systems/Test Sector" },
            { id: "jourChartNotes", name: "Chart — Map Notes", folder: "Generated Systems/Test Sector" },
            { id: "jourMaw01Dossier", name: "MAW-01 — GM System Dossier", folder: "Generated Systems/Test Sector/MAW-01" },
            { id: "jourMaw01Scan", name: "MAW-01 — Player Sensor Scan", folder: "Generated Systems/Test Sector/MAW-01" },
            { id: "jourForgeDossier", name: "Forge — GM System Dossier", folder: "Generated Systems/Test Sector/Forge" }
          ];
        case "journals.get": {
          const pagesById = {
            jourAtlas: [{ id: "p1", name: "Overview", type: "text", content: "Broken @UUID[Scene.doesNotExist99]{Ghost} and cinder-s2." }],
            jourHandout: [{ id: "p1", name: "Brief", type: "text", content: "Public routes only." }],
            jourChartNotes: [{ id: "p1", name: "MAW-01", type: "text", content: "@UUID[Scene.sceneMaw01Sys]{MAW-01}" }],
            jourMaw01Dossier: [{ id: "p1", name: "Overview", type: "text", content: "See Forge." }],
            jourMaw01Scan: [{ id: "p1", name: "Scan", type: "text", content: "No spoilers." }],
            jourForgeDossier: [
              { id: "p1", name: "Overview", type: "text", content: "Dup page." },
              { id: "p2", name: "Overview", type: "text", content: "Dup page 2." }
            ]
          };
          return { id: params.journalId, name: params.journalId, pages: pagesById[params.journalId] ?? [] };
        }
        case "folders.list":
          return [
            { id: "fRoot", type: "Scene", name: "Test Sector", path: "Generated Systems/Test Sector", parentId: null },
            { id: "fEmpty", type: "Actor", name: "EmptySub", path: "Generated Systems/Test Sector/EmptySub", parentId: null }
          ];
        case "rolltables.manage":
          return { tables: [{ id: "rtEnc", name: "Encounters", folder: "Generated Systems/Test Sector" }] };
        case "playlists.manage":
          return { playlists: [{ id: "pl1", name: "Test Music", folder: "Generated Systems/Test Sector" }] };
        case "regions.list": {
          if (params.sceneId === "sceneChart") {
            return {
              regions: [
                { id: "r1", name: "To MAW-01", behaviors: [{ type: "teleportToken", system: { destinations: ["Scene.sceneMaw01Sys.Region.rBack"] } }] },
                { id: "rSmart", name: "Smart To Forge", behaviors: [{ type: "executeScript", name: "ship-to-ship: Forge — System", system: {} }] },
                { id: "rDead", name: "Dead Gate", behaviors: [{ type: "teleportToken", system: { destinations: ["Scene.missingSceneId.Region.x"] } }] }
              ]
            };
          }
          if (params.sceneId === "sceneMaw01Sys") {
            return { regions: [{ id: "rBack", name: "To Chart", behaviors: [{ type: "teleportToken", system: { destinations: ["Scene.sceneChart.Region.r1"] } }] }] };
          }
          return { regions: [] };
        }
        case "notes.list":
          return { notes: [] };
        default:
          return {};
      }
    }
  };

  const liveReport = await auditSector(mockLiveClient, { repoRoot, sectorSlug: "test-sec", writeFiles: false });
  assert.equal(liveReport.mode, "live");
  assert.ok(liveReport.brokenUuids.some((b) => b.uuid === "Scene.doesNotExist99"));
  assert.ok(liveReport.brokenRegions.some((br) => br.regionName === "Dead Gate"));
  assert.ok(!liveReport.traversalIssues.some((t) => t.kind === "missing-chart-to-system-link" && t.systemSlug === "forge"));
  assert.ok(liveReport.traversalIssues.some((t) => t.kind === "missing-system-to-chart-link" && t.systemSlug === "forge"));
  assert.ok(liveReport.traversalIssues.some((t) => t.kind === "missing-maw-portal-link" && t.systemSlug === "maw-01"));
  assert.ok(liveReport.traversalIssues.some((t) => t.kind === "border-gate-target-mismatch" && t.gateId === "gate-s15"));
  assert.ok(liveReport.traversalIssues.some((t) => t.kind === "missing-border-gate-region" && t.gateId === "gate-s15"));
  assert.ok(liveReport.hygieneIssues.some((h) => h.kind === "pinned-navigation" && h.sceneId === "sceneChart"));
  assert.ok(liveReport.hygieneIssues.some((h) => h.kind === "duplicate-journal-page" && h.journalId === "jourForgeDossier"));
  assert.ok(liveReport.hygieneIssues.some((h) => h.kind === "empty-folder" && h.folderId === "fEmpty"));
});

test("applySectorPostProcess handles dry-run, idempotent Quest Compendium, {{QUEST_COMPENDIUM_UUID}}, patches, rollback, and graph sync", async () => {
  const { repoRoot, secDir, sectorJsonPath } = makeSectorPostProcessFixture();

  const plan = {
    sectorSlug: "test-sec",
    questCompendium: {
      pages: [
        { name: "Sector Quest Matrix (Quick Reference)", sort: 0, content: "## Matrix\n- Quest A" },
        { name: "Recover the Nav-Core", sort: 10, content: "## 1. At a Glance\n- **Quest Giver:** Zeff" }
      ]
    },
    journalPages: [
      { journalId: "jourAtlas", pageName: "Overview", content: "Quest Compendium: @UUID[{{QUEST_COMPENDIUM_UUID}}]{Test Sector — GM Quest & Arc Compendium}" }
    ],
    mapNoteUpdates: [{ sceneId: "sceneChart", noteId: "n1", updates: { text: "Forge" } }],
    regionLinks: [{ fromSceneId: "sceneChart", toSceneId: "sceneForgeSys", fromZone: { type: "ellipse", x: 0.7, y: 0.3, radiusX: 0.04, radiusY: 0.04 } }],
    sceneUpdates: [{ sceneId: "sceneChart", updates: { navigation: false } }],
    actorUpdates: [{ actorId: "actVanceB", shorthand: { biography: "Boss bio." } }],
    rollTableUpdates: [{ tableId: "rtEnc", name: "Encounters", gmOnly: true, results: [{ name: "E1", description: "Ambush" }] }],
    sectorJsonPatch: {
      factionUpdates: [{ name: "Raiders", goal: "Hold Forge-2.", clock: "Strike MAW-01 convoys." }],
      laneUpdates: [{ from: "maw-01", to: "cinder-s2", patch: { notes: "Patrol lane to Forge-2" } }],
      borderGateUpdates: { "gate-s15": { targetSceneId: "sceneNeighborChart" } }
    },
    graph: {
      nodes: [{ id: "cinder-s2", status: "built", foundryUuid: "Scene.sceneForgeSys" }]
    }
  };

  // 1. Dry-run executes zero RPC calls and mutates nothing
  const dry = await applySectorPostProcess(plan, null, { repoRoot, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.operationCount >= 8);

  // 2. Live run #1 creates Quest Compendium & resolves {{QUEST_COMPENDIUM_UUID}}
  const calls = [];
  const storedJournals = new Map();
  const mockClient = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === "journals.list") return [...storedJournals.values()];
      if (method === "journals.get") {
        if (!storedJournals.has(params.journalId)) throw new Error("Not found");
        return storedJournals.get(params.journalId);
      }
      if (method === "journals.create") {
        const doc = { id: "jourQuestNew", name: params.name, ownership: params.ownership, pages: params.pages };
        storedJournals.set(doc.id, doc);
        return doc;
      }
      return { ok: true };
    }
  };

  const res1 = await applySectorPostProcess(plan, mockClient, { repoRoot, dryRun: false });
  assert.equal(res1.summary.questCompendium.action, "created");
  assert.equal(res1.summary.questCompendium.journalId, "jourQuestNew");
  assert.equal(res1.summary.journalPages, 1);
  assert.equal(res1.summary.mapNoteUpdates, 1);
  assert.equal(res1.summary.regionLinks, 1);
  assert.equal(res1.summary.sceneUpdates, 1);
  assert.equal(res1.summary.actorUpdates, 1);
  assert.equal(res1.summary.rollTableUpdates, 1);
  assert.equal(res1.summary.sectorJsonUpdated, true);
  assert.equal(res1.summary.graphSync.nodesUpserted, 1);

  const createCall = calls.find((c) => c.method === "journals.create");
  assert.deepEqual(createCall.params.ownership, { default: 0 });
  const atlasUpsert = calls.find((c) => c.method === "journals.upsert_page" && c.params.journalId === "jourAtlas");
  assert.match(atlasUpsert.params.contentHtml, /@UUID\[JournalEntry\.jourQuestNew\]/);

  // Local mirror & sector.json updated
  const mirrorPath = path.join(secDir, "quest-compendium.md");
  assert.ok(fs.existsSync(mirrorPath));
  assert.match(fs.readFileSync(mirrorPath, "utf8"), /Recover the Nav-Core/);
  const updatedSector = readJsonFile(sectorJsonPath);
  assert.equal(updatedSector.foundry.questJournalId, "jourQuestNew");
  assert.equal(updatedSector.factions[0].goal, "Hold Forge-2.");
  assert.equal(updatedSector.borderGates[0].targetSceneId, "sceneNeighborChart");

  // 3. Live run #2 is idempotent (updates pages instead of creating duplicate journal)
  calls.length = 0;
  const res2 = await applySectorPostProcess(plan, mockClient, { repoRoot, dryRun: false });
  assert.equal(res2.summary.questCompendium.action, "updated");
  assert.equal(res2.summary.questCompendium.journalId, "jourQuestNew");
  assert.ok(!calls.some((c) => c.method === "journals.create"));
  assert.equal(
    calls.filter((c) => c.method === "journals.upsert_page" && c.params.journalId === "jourQuestNew").length,
    2
  );

  // 4. Rollback check when sector.json validation fails (remove maw flag)
  const beforeRaw = fs.readFileSync(sectorJsonPath, "utf8");
  await assert.rejects(
    () =>
      applySectorPostProcess(
        {
          sectorSlug: "test-sec",
          sectorJsonPatch: { starUpdates: { "maw-01": { maw: false, tier: "star" } } }
        },
        mockClient,
        { repoRoot, dryRun: false }
      )
  );
  assert.equal(fs.readFileSync(sectorJsonPath, "utf8"), beforeRaw);
});

test("P0/P1 factory upgrades: linkFirstTextMatch, journalOwnershipUpdates, autoLinkCandidates, journals.update, 2-pass loot, --only journals:<key>, live journal cache, spoiler ownership skip, and lockZone", async () => {
  // 1. HTML-safe linkFirstTextMatch skips tags, <code>, headings, existing @UUID, and adjective compounds
  const html = `<h1>Forge</h1><p><code>Forge</code> and Core Republic vessels near Forge carry intel on @UUID[Scene.abc]{Other}.</p>`;
  const linked1 = linkFirstTextMatch(html, null, "Scene.forge1");
  assert.equal(linked1.changed, false); // targetName omitted; verify explicit regex
  const linkedForge = linkFirstTextMatch(html, "Forge", "Scene.forge1");
  assert.equal(linkedForge.changed, true);
  assert.ok(linkedForge.html.includes("<h1>Forge</h1>"));
  assert.ok(linkedForge.html.includes("<code>Forge</code>"));
  assert.ok(linkedForge.html.includes("@UUID[Scene.forge1]{Forge}"));
  const linkedAdj = linkFirstTextMatch("<p>Core Republic fleet left Vanguard.</p>", "Vanguard", "Scene.van1");
  assert.equal(linkedAdj.changed, true);
  assert.ok(linkedAdj.html.includes("Core Republic fleet left @UUID[Scene.van1]{Vanguard}."));

  // 2. journalHandlers exposes ownership on list/get and supports journals.update
  const origGame = globalThis.game;
  try {
    let savedUpdates = null;
    const fakeJournal = {
      id: "jTest1",
      uuid: "JournalEntry.jTest1",
      name: "Secret Scan",
      folder: null,
      ownership: { default: 2 },
      pages: {
        map: (fn) => [{ id: "p1", name: "P1", type: "text", sort: 0 }].map(fn),
        contents: [{ id: "p1", name: "P1", type: "text", sort: 0, text: { content: "hi" }, src: null }]
      },
      async update(u) {
        savedUpdates = u;
        if (u.ownership) this.ownership = u.ownership;
        if (u.name) this.name = u.name;
      }
    };
    globalThis.game = {
      journal: {
        contents: [fakeJournal],
        get: (id) => (id === "jTest1" ? fakeJournal : null),
        find: (fn) => (fn(fakeJournal) ? fakeJournal : null)
      }
    };
    const listed = await journalHandlers["journals.list"]();
    assert.deepEqual(listed[0].ownership, { default: 2 });
    const fetched = await journalHandlers["journals.get"]({ journalId: "jTest1" });
    assert.deepEqual(fetched.ownership, { default: 2 });
    const updated = await journalHandlers["journals.update"]({ journalId: "jTest1", ownership: { default: 0 } });
    assert.deepEqual(savedUpdates, { ownership: { default: 0 } });
    assert.deepEqual(updated.ownership, { default: 0 });
  } finally {
    globalThis.game = origGame;
  }

  // 3. compileBlueprint 2-pass loot resolves forward @REF[loot:...] and --only journals:<key> targets one journal
  const repoRoot = makeTempRepo();
  const spec = makeValidSystemSpec();
  spec.loot.unshift({
    key: "alpha_key",
    name: "Alpha Key",
    mode: "upsert",
    type: "loot",
    folderPath: "Loot/Keys",
    description: "Pairs with @REF[loot:core_key]."
  });
  const calls = [];
  let seq = 1;
  const mockClient = {
    async uploadFile(absPath, opts) {
      return { path: `assets/mock/${path.basename(absPath)}`, dimensions: { width: 1000, height: 1000 }, targetDir: opts?.targetDir };
    },
    async request(method, params) {
      calls.push({ method, params });
      if (method === "world.status") return { ok: true };
      if (method === "folders.create") return { id: `f_${seq++}` };
      if (method === "scenes.create") return { id: `sc_${seq++}` };
      if (method === "actors.list") return [];
      if (method === "actors.create") return { id: `ac_${seq++}` };
      if (method === "compendiums.import") return { id: `ac_${seq++}` };
      if (method === "compendiums.upsert_actor") return { id: `ca_${seq++}`, uuid: `Compendium.world.darkmatter-generated.Actor.ca_${seq}` };
      if (method === "compendiums.upsert_item") {
        const id = `it_${params.name.replace(/\W+/g, "_")}`;
        return { id, uuid: `Compendium.world.darkmatter-generated-loot.Item.${id}` };
      }
      if (method === "rolltables.manage") return { id: `rt_${seq++}`, uuid: `RollTable.rt_${seq}` };
      if (method === "journals.create") return { id: `jr_${seq++}`, uuid: `JournalEntry.jr_${seq}` };
      if (method === "journals.upsert_page") return { action: "updated" };
      if (method === "journals.update") return { id: params.journalId, ownership: params.ownership };
      if (method === "playlists.manage") return { id: `pl_${seq++}` };
      if (method === "regions.link_scenes") return { fromRegionId: `rf_${seq++}`, toRegionId: `rt_${seq++}` };
      if (method === "tokens.place") return { tokens: (params.tokens ?? []).map(() => ({ id: `tk_${seq++}` })) };
      return { ok: true };
    }
  };

  const deployed = await compileBlueprint(spec, mockClient, { repoRoot });
  assert.equal(deployed.ok, true);
  const alphaCalls = calls.filter((c) => c.method === "compendiums.upsert_item" && c.params.name === "Alpha Key");
  assert.equal(alphaCalls.length, 2, "Expected 2-pass upsert for Alpha Key forward loot ref");
  assert.match(alphaCalls[1].params.descriptionHtml, /@UUID\[Compendium\.world\.darkmatter-generated-loot\.Item\.it_Core_Keycard\]\{Core Keycard\}/);

  // Targeted --only journals:handout syncs ONLY handout + pushes ownership
  calls.length = 0;
  const handout = spec.journals.find((j) => j.key === "handout");
  handout.gmOnly = true;
  const syncRes = await compileBlueprint(spec, mockClient, { repoRoot, sync: true, only: "journals:handout" });
  assert.equal(syncRes.ok, true);
  const pageCalls = calls.filter((c) => c.method === "journals.upsert_page");
  assert.equal(pageCalls.length, 1);
  assert.equal(pageCalls[0].params.pageName, "Telemetry");
  const ownCalls = calls.filter((c) => c.method === "journals.update");
  assert.equal(ownCalls.length, 1);
  assert.deepEqual(ownCalls[0].params.ownership, { default: 0 });

  // 4. auditSector live journal cache + spoiler ownership skip + idLeak scope + applySectorPostProcess autoLinkCandidates/journalOwnershipUpdates
  const fix = makeSectorPostProcessFixture();
  const outDir = path.join(fix.repoRoot, "tmp-audit-live");
  const liveAuditClient = {
    async request(method, params) {
      switch (method) {
        case "scenes.list":
          return [
            { id: "sceneChart", name: "S-99 - Test Sector — Star Chart", folder: "Generated Systems/Test Sector", navigation: false },
            { id: "sceneMaw01Sys", name: "MAW-01 — System", folder: "Generated Systems/Test Sector/MAW-01", navigation: false },
            { id: "sceneForgeSys", name: "Forge — System", folder: "Generated Systems/Test Sector/Forge", navigation: false }
          ];
        case "actors.list":
          return [];
        case "journals.list":
          return [
            { id: "jourAtlas", name: "Test Sector — GM Sector Atlas", folder: "Generated Systems/Test Sector" },
            { id: "jourMaw01Dossier", name: "MAW-01 — GM System Dossier", folder: "Generated Systems/Test Sector/MAW-01" },
            { id: "jourMaw01Scan", name: "MAW-01 — Player Sensor Scan", folder: "Generated Systems/Test Sector/MAW-01" }
          ];
        case "journals.get": {
          if (params.journalId === "jourAtlas") {
            return { id: "jourAtlas", name: "Test Sector — GM Sector Atlas", ownership: { default: 0 }, pages: [{ id: "p1", name: "Overview", type: "text", content: "<p>See @UUID[Scene.sceneMaw01Sys]{MAW-01}</p>" }] };
          }
          if (params.journalId === "jourMaw01Dossier") {
            return { id: "jourMaw01Dossier", name: "MAW-01 — GM System Dossier", ownership: { default: 0 }, pages: [{ id: "p1", name: "Overview", type: "text", content: "<p>Visit Forge for salvage.</p>" }] };
          }
          if (params.journalId === "jourMaw01Scan") {
            return { id: "jourMaw01Scan", name: "MAW-01 — Player Sensor Scan", ownership: { default: 0 }, pages: [{ id: "p1", name: "Scan", type: "text", content: "<p>EREBUS-X hidden text safely GM-only.</p>" }] };
          }
          throw new Error("not found");
        }
        case "folders.list":
          return [];
        case "rolltables.manage":
          return { tables: [] };
        case "playlists.manage":
          return { playlists: [] };
        case "regions.list":
          return { regions: [] };
        case "notes.list":
          return { notes: [] };
        default:
          return {};
      }
    }
  };
  const liveRep = await auditSector(liveAuditClient, { repoRoot: fix.repoRoot, sectorSlug: "test-sec", outDir });
  assert.equal(liveRep.spoilerLeaks.length, 0, "GM-only ownership.default === 0 handout must not flag spoilerLeaks");
  assert.ok(fs.existsSync(path.join(outDir, "post-process-live-journals.json")));
  assert.ok(liveRep.idLeakIssues.every((l) => l.scope === "live" || l.scope === "historical"));
  assert.ok(liveRep.missingCrossLinks.some((c) => c.kind === "candidate-crosslink" && c.journalId === "jourMaw01Dossier" && c.suggestedUuid === "Scene.sceneForgeSys"));

  // Run applySectorPostProcess with journalOwnershipUpdates + autoLinkCandidates reading the cache
  const ppCalls = [];
  const ppClient = {
    async request(method, params) {
      ppCalls.push({ method, params });
      return { ok: true };
    }
  };
  const ppRes = await applySectorPostProcess(
    {
      sectorSlug: "test-sec",
      journalOwnershipUpdates: [{ journalId: "jourMaw01Scan", gmOnly: true }],
      autoLinkCandidates: {
        enabled: true,
        auditPath: path.join(outDir, "post-process-audit.json"),
        liveJournalsPath: path.join(outDir, "post-process-live-journals.json"),
        onlySystemLinks: true
      }
    },
    ppClient,
    { repoRoot: fix.repoRoot }
  );
  assert.equal(ppRes.summary.journalOwnershipUpdates, 1);
  assert.equal(ppRes.summary.autoLinkedPages, 1);
  assert.equal(ppRes.summary.autoLinkedCount, 1);
  const autoUpsert = ppCalls.find((c) => c.method === "journals.upsert_page" && c.params.journalId === "jourMaw01Dossier");
  assert.ok(autoUpsert);
  assert.match(autoUpsert.params.contentHtml, /@UUID\[Scene\.sceneForgeSys\]\{Forge\}/);
});

test("58. Regression: auditWorld detects missing compendium packs (renamed packs) and broken RollTable documentUuids/descriptions", async () => {
  const repoRoot = makeTempRepo();
  fs.mkdirSync(path.join(repoRoot, "campaign-notes"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "campaign-notes", "compendium-index.json"),
    JSON.stringify({
      schemaVersion: 1,
      packs: {
        "mage-hand-press-dark-matter.equipment": [
          { id: "eqOk", uuid: "Compendium.mage-hand-press-dark-matter.equipment.Item.eqOk", name: "Blaster" }
        ]
      }
    }),
    "utf8"
  );

  const mockClient = {
    async request(action, params) {
      switch (action) {
        case "scenes.list":
          return [{ id: "SC1", name: "Bridge", navigation: false, folder: null, folderId: null }];
        case "actors.list":
          return [{ id: "AC1", name: "Hero", folder: null, folderId: null }];
        case "journals.list":
          return [{ id: "J1", name: "Loot Log", folder: null, folderId: null }];
        case "journals.get":
          return {
            id: params.journalId,
            pages: [
              {
                name: "Gear",
                content:
                  "@UUID[Compendium.mage-hand-press-dark-matter.equipment.Item.eqOk] " +
                  "@UUID[Compendium.mage-hand-press-dark-matter.items.Item.legacyItem]"
              }
            ]
          };
        case "folders.list":
          return [];
        case "playlists.manage":
          return { playlists: [] };
        case "regions.list":
          return { regions: [] };
        case "compendiums.list":
          return [{ collection: "mage-hand-press-dark-matter.equipment", type: "Item" }];
        case "rolltables.manage":
          if (params.operation === "list") {
            return { tables: [{ id: "RT1", name: "Random Salvage", folder: null, folderId: null }] };
          }
          return {
            id: "RT1",
            name: "Random Salvage",
            results: [
              { name: "Valid Item", documentUuid: "Compendium.mage-hand-press-dark-matter.equipment.Item.eqOk", description: "" },
              { name: "Renamed Pack Item", documentUuid: "Compendium.mage-hand-press-dark-matter.items.Item.old123", description: "" },
              { name: "Dead Actor Ref", documentUuid: "", description: "Spawns @UUID[Actor.DEAD99]{Ghost}" }
            ]
          };
        default:
          throw new Error(`Unexpected action: ${action}`);
      }
    }
  };

  const report = await auditWorld(mockClient, { repoRoot });
  assert.equal(report.ok, false);
  assert.equal(report.brokenUuids.length, 1);
  assert.equal(report.brokenUuids[0].uuid, "Compendium.mage-hand-press-dark-matter.items.Item.legacyItem");
  assert.match(report.brokenUuids[0].reason, /missing compendium pack/);
  assert.equal(report.brokenRollTableResults.length, 2);
  assert.ok(report.brokenRollTableResults.some((r) => r.uuid === "Compendium.mage-hand-press-dark-matter.items.Item.old123" && /missing compendium pack/.test(r.reason)));
  assert.ok(report.brokenRollTableResults.some((r) => r.uuid === "Actor.DEAD99" && /missing live Actor/.test(r.reason)));
});

test("59. query-graph.mjs and query-sector.mjs support --repo-root validate (pass and fail)", () => {
  const repoRoot = makeTempRepo();
  const graphScript = path.join(REPO_ROOT, "mcp-server", "scripts", "query-graph.mjs");
  const sectorScript = path.join(REPO_ROOT, "mcp-server", "scripts", "query-sector.mjs");
  const graphPath = path.join(repoRoot, "campaign-notes", "campaign-graph.json");
  const sectorDir = path.join(repoRoot, "campaign-notes", "sectors", "demo-sec");
  const sectorPath = path.join(sectorDir, "sector.json");
  fs.mkdirSync(sectorDir, { recursive: true });

  // Valid graph
  fs.writeFileSync(
    graphPath,
    JSON.stringify({
      schemaVersion: 1,
      campaign: "Demo",
      lastUpdatedSession: 1,
      nodes: [
        { id: "a", type: "location", name: "A", status: "active", summary: "A" },
        { id: "b", type: "npc", name: "B", status: "active", summary: "B" }
      ],
      edges: [{ from: "b", to: "a", rel: "at", secret: false, note: "At A" }]
    }),
    "utf8"
  );
  const gOk = execFileSync(process.execPath, [graphScript, "--repo-root", repoRoot, "validate"], { encoding: "utf8" });
  assert.match(gOk, /Errors: 0/);

  // Invalid graph (broken edge)
  fs.writeFileSync(
    graphPath,
    JSON.stringify({
      schemaVersion: 1,
      campaign: "Demo",
      lastUpdatedSession: 1,
      nodes: [{ id: "a", type: "location", name: "A", status: "active", summary: "A" }],
      edges: [{ from: "a", to: "missing", rel: "links", secret: false, note: "Bad" }]
    }),
    "utf8"
  );
  assert.throws(
    () => execFileSync(process.execPath, [graphScript, "--repo-root", repoRoot, "validate"], { stdio: "pipe" }),
    (err) => err.status === 1
  );

  // Valid sector
  fs.writeFileSync(
    sectorPath,
    JSON.stringify({
      sectorCode: "S90",
      sectorName: "Demo Sector",
      slug: "demo-sec",
      stars: [
        { id: "maw-1", name: "Maw One", x: 0.5, y: 0.5, tier: "maw", maw: true },
        { id: "star-1", name: "Star One", x: 0.3, y: 0.4, tier: "minor" }
      ],
      borderGates: [],
      lanes: [{ from: "maw-1", to: "star-1", type: "charted" }]
    }),
    "utf8"
  );
  const sOk = execFileSync(process.execPath, [sectorScript, "--repo-root", repoRoot, "validate"], { encoding: "utf8" });
  assert.equal(JSON.parse(sOk).ok, true);

  // Invalid sector (missing Maw + dangling lane)
  fs.writeFileSync(
    sectorPath,
    JSON.stringify({
      sectorCode: "S90",
      sectorName: "Demo Sector",
      slug: "demo-sec",
      stars: [{ id: "star-1", name: "Star One", x: 0.3, y: 0.4, tier: "minor" }],
      borderGates: [],
      lanes: [{ from: "star-1", to: "ghost", type: "charted" }]
    }),
    "utf8"
  );
  assert.throws(
    () => execFileSync(process.execPath, [sectorScript, "--repo-root", repoRoot, "validate"], { stdio: "pipe" }),
    (err) => err.status === 1
  );
});

test("60. Token-efficiency factory upgrades: replaceTextInHtml, parsePagesFromMarkdown, autoFixIdLeaks, journalTextPatches, filterHandoffBriefForStar, audit --query, and validate --dir", async () => {
  // 1. HTML-safe replaceTextInHtml preserves tags, <code>, and @UUID links
  const rawHtml = '<p>Travel to vulcanis-s2 or <code>vulcanis-s2</code> via @UUID[Scene.vulcanis-s2]{vulcanis-s2} today.</p>';
  const patched = replaceTextInHtml(rawHtml, /\bvulcanis-s2\b/gi, "Saktor");
  assert.equal(patched.changed, true);
  assert.equal(patched.count, 1);
  assert.equal(patched.html, '<p>Travel to Saktor or <code>vulcanis-s2</code> via @UUID[Scene.vulcanis-s2]{vulcanis-s2} today.</p>');

  // 2. parsePagesFromMarkdown splits by ## headings
  const mdPages = parsePagesFromMarkdown("# Title\n\n> Note\n\n## Page One\nBody 1\n\n---\n\n## Page Two\nBody 2\n");
  assert.equal(mdPages.length, 2);
  assert.equal(mdPages[0].name, "Page One");
  assert.equal(mdPages[0].content, "Body 1");
  assert.equal(mdPages[1].name, "Page Two");
  assert.equal(mdPages[1].content, "Body 2");

  // 3. filterHandoffBriefForStar keeps sector header + target + 1-hop neighbors and omits distant stars
  const bigBrief = [
    "# HANDOFF BRIEF",
    "- **Sector:** Demo Sector",
    "Global rules and lore. ".repeat(120),
    "## Faction Fronts",
    "- **Lakshay Fleet:** Keeps moving.",
    "## Star Roster",
    "| Name | Hook |",
    "| :--- | :--- |",
    "| **Alpha** (`alpha-1`) | Target star hook. |",
    "| **Beta** (`beta-2`) | Direct neighbor hook. |",
    "| **Gamma** (`gamma-3`) | Distant unrelated star. |",
    "## S.A.V.E. Encounter Prep",
    "- **Alpha Dock:** Target encounter.\n  - **Stakes:** High.",
    "- **Gamma Ruins:** Distant encounter.\n  - **Stakes:** Unrelated."
  ].join("\n");
  const filtered = filterHandoffBriefForStar(
    bigBrief,
    { id: "alpha-1", name: "Alpha" },
    [
      { id: "alpha-1", name: "Alpha" },
      { id: "beta-2", name: "Beta" },
      { id: "gamma-3", name: "Gamma" }
    ],
    [{ otherKind: "star", otherId: "beta-2" }]
  );
  assert.equal(filtered.filtered, true);
  assert.equal(filtered.omittedCount, 2);
  assert.match(filtered.text, /Lakshay Fleet/);
  assert.match(filtered.text, /Alpha Dock/);
  assert.match(filtered.text, /Beta/);
  assert.doesNotMatch(filtered.text, /Gamma Ruins/);

  // 4. applySectorPostProcess: pagesFromMarkdown + journalTextPatches + autoFixIdLeaks + single batched upsert
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fmayo-tokeff-"));
  try {
    const secDir = path.join(tmpDir, "campaign-notes", "sectors", "demo-sec");
    fs.mkdirSync(secDir, { recursive: true });
    fs.writeFileSync(
      path.join(secDir, "sector.json"),
      JSON.stringify({
        sectorCode: "S91",
        sectorName: "Demo Sector",
        slug: "demo-sec",
        stars: [{ id: "maw-1", name: "Maw One", x: 0.5, y: 0.5, tier: "maw", maw: true }],
        borderGates: [],
        lanes: [],
        foundry: { folderPath: "Generated Systems/Demo Sector" }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(secDir, "quest-compendium.md"),
      "# Demo Sector — GM Quest & Arc Compendium\n\n## Sector Quest Matrix\nOverview table.\n\n## Arc 1\nDetails.\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(secDir, "post-process-audit.json"),
      JSON.stringify({
        ok: false,
        sectorSlug: "demo-sec",
        sectorCode: "S91",
        sectorName: "Demo Sector",
        mode: "live",
        systems: [],
        unbuiltStars: [],
        starSyncIssues: [],
        idLeakIssues: [
          { scope: "live", leakedId: "vulcanis-s2", canonicalName: "Saktor", source: "Atlas", journalId: "jAtlas", location: "Overview" }
        ],
        duplicateActors: [],
        missingCrossLinks: [],
        spoilerLeaks: [],
        graphSyncIssues: [],
        brokenUuids: [],
        brokenRegions: [],
        traversalIssues: [],
        hygieneIssues: [],
        corpus: { systems: [], graphSubgraph: { nodes: [], edges: [] } }
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(secDir, "post-process-live-journals.json"),
      JSON.stringify({
        journals: {
          jAtlas: {
            id: "jAtlas",
            name: "Atlas",
            pages: [{ id: "p1", name: "Overview", type: "text", content: "<p>Route to vulcanis-s2 is open.</p>" }]
          }
        }
      }),
      "utf8"
    );

    // Test querySectorAudit slicer
    const qLeaks = querySectorAudit(secDir, "leaks");
    assert.equal(qLeaks.length, 1);
    const qJ = querySectorAudit(secDir, "journal:jAtlas:Overview");
    assert.equal(qJ.pages.length, 1);
    const summaryObj = formatSectorAuditSummary(readJsonFile(path.join(secDir, "post-process-audit.json")));
    assert.equal(summaryObj.ok, false);
    assert.ok(summaryObj.issues.includes("liveIdLeaks=1"));

    const upserts = [];
    const mockClient = {
      request: async (action, params) => {
        if (action === "journals.list") return [];
        if (action === "journals.create") return { id: "jQuest1" };
        if (action === "journals.upsert_page") {
          upserts.push(params);
          return { ok: true };
        }
        return {};
      }
    };

    const ppRes = await applySectorPostProcess(
      {
        sectorSlug: "demo-sec",
        questCompendium: {
          pagesFromMarkdown: "campaign-notes/sectors/demo-sec/quest-compendium.md"
        },
        journalTextPatches: [
          {
            journalId: "jAtlas",
            pageName: "Overview",
            append: "Quest log: @UUID[{{QUEST_COMPENDIUM_UUID}}]{Quest Compendium}"
          }
        ],
        autoFixIdLeaks: { enabled: true }
      },
      mockClient,
      { repoRoot: tmpDir, dryRun: false }
    );
    assert.equal(ppRes.summary.questCompendium.pagesCount, 2);
    assert.equal(ppRes.summary.idLeaksFixedCount, 1);
    assert.equal(ppRes.summary.journalTextPatchedPages, 1);
    // Both journalTextPatches AND autoFixIdLeaks batched into ONE upsert for jAtlas::Overview!
    assert.equal(upserts.length, 1);
    assert.match(upserts[0].contentHtml, /Route to Saktor is open/);
    assert.match(upserts[0].contentHtml, /@UUID\[JournalEntry\.jQuest1\]/);

    // 5. applySessionUpdates supports journalPages[].patches and append
    const sessUpserts = [];
    const sessClient = {
      request: async (action, params) => {
        if (action === "journals.get") {
          return {
            id: "jAtlas",
            name: "Atlas",
            pages: [{ id: "p1", name: "Factions", type: "text", content: "<p>Clock: 1/4</p>" }]
          };
        }
        if (action === "journals.upsert_page") {
          sessUpserts.push(params);
          return { ok: true };
        }
        return {};
      }
    };
    await applySessionUpdates(
      {
        markSession: false,
        journalPages: [
          {
            journalId: "jAtlas",
            pageName: "Factions",
            patches: [{ find: "Clock: 1/4", replace: "Clock: 2/4" }],
            append: "Session 6 note."
          }
        ]
      },
      sessClient,
      { repoRoot: tmpDir, dryRun: false }
    );
    assert.equal(sessUpserts.length, 1);
    assert.match(sessUpserts[0].contentHtml, /Clock: 2\/4/);
    assert.match(sessUpserts[0].contentHtml, /Session 6 note\./);

    // 6. validate-blueprint.mjs --dir validates mixed fragment folders in ONE call
    const partsDir = path.join(tmpDir, "parts");
    fs.mkdirSync(path.join(partsDir, "loot"), { recursive: true });
    fs.mkdirSync(path.join(partsDir, "rollTables"), { recursive: true });
    fs.writeFileSync(
      path.join(partsDir, "loot", "chip.json"),
      JSON.stringify({ key: "chip", name: "Data Chip", mode: "upsert", type: "loot", description: "Encoded chip." }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(partsDir, "rollTables", "rumors.json"),
      JSON.stringify({ key: "rumors", name: "Rumors", formula: "1d2", results: [{ name: "R1", text: "One" }, { name: "R2", text: "Two" }] }),
      "utf8"
    );
    const valScript = path.join(REPO_ROOT, "mcp-server/scripts/factory/validate-blueprint.mjs");
    const valOut = execFileSync(process.execPath, [valScript, "--dir", partsDir, "--json"], { encoding: "utf8" });
    const valJson = JSON.parse(valOut);
    assert.equal(valJson.ok, true);
    assert.equal(valJson.valid, 2);
    assert.equal(valJson.total, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
