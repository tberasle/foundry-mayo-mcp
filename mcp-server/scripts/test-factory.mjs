import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateBlueprint, normalizeBlueprint } from "./factory/lib/schema.mjs";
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
import { readExistingManifest, readJsonFile, writeManifest } from "./factory/lib/manifest.mjs";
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

  // Ensure scenes.update (needsSceneSizeUpdate) ran BEFORE walls/lights/tokens/notes
  const firstUpdateIdx = calls.findIndex((c) => c.action === "scenes.update");
  const firstWallIdx = calls.findIndex((c) => c.action === "scenes.walls_lights");
  assert.ok(firstUpdateIdx > 0 && firstUpdateIdx < firstWallIdx);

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
