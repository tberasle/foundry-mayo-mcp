#!/usr/bin/env node
/**
 * Unit tests for Wave 2 (v0.6.0) immersion & story features:
 * - Scoped Story & Environment Regions (all 5 v14 presets, one-shot story-trigger, console-switch, auto indoor-shelter)
 * - Tag-based Scene State Cues ("SAVE Director": trigger, reversible baseline capture/reset, cueTag plumbing)
 * - Content Factory integration (schema validation, polyline opening cueTag, auto-shelters, compileBlueprint, buildReviewDocs)
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { expandWallInputs, expandLightInputs } from "../../foundry-module/scripts/formatters.mjs";
import { regionApi, buildRegionPresetPayload } from "../../foundry-module/scripts/region-engine.mjs";
import { cueApi } from "../../foundry-module/scripts/cue-engine.mjs";
import { cueHandlers } from "../../foundry-module/scripts/handlers/cues.mjs";
import { regionHandlers } from "../../foundry-module/scripts/handlers/regions.mjs";
import { flushSessionLogNow } from "../../foundry-module/scripts/session-logger.mjs";
import { normalizeBlueprint, validateBlueprint } from "./factory/lib/schema.mjs";
import { compileBlueprint } from "./factory/apply-blueprint.mjs";
import { buildSceneOverlayPayload, buildReviewDocs } from "./factory/build-review.mjs";
import { buildBackfillPlan, applyBackfillPlan } from "./factory/backfill-immersion.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeValidPng(filePath, width = 1000, height = 1000) {
  const pngHeader = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
  pngHeader.writeUInt32BE(13, 8);
  pngHeader.write("IHDR", 12, "ascii");
  pngHeader.writeUInt32BE(width, 16);
  pngHeader.writeUInt32BE(height, 20);
  fs.writeFileSync(filePath, pngHeader);
}

function applyDotPatch(obj, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (k === "_id") continue;
    const parts = k.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = v;
  }
}

function makeEmbeddedCollection(initial = []) {
  const arr = [...initial];
  return {
    get contents() {
      return arr;
    },
    get size() {
      return arr.length;
    },
    get: (id) => arr.find((d) => d.id === id) ?? null,
    map: (fn) => arr.map(fn),
    pushDoc: (d) => arr.push(d),
    updateMany: (updates) => {
      for (const u of updates) {
        const doc = arr.find((d) => d.id === u._id);
        if (doc) applyDotPatch(doc, u);
      }
    }
  };
}

function makeWave2FoundryEnv() {
  const saved = {
    game: globalThis.game,
    foundry: globalThis.foundry,
    ChatMessage: globalThis.ChatMessage,
    canvas: globalThis.canvas,
    CONFIG: globalThis.CONFIG,
    CONST: globalThis.CONST
  };

  const pausedCalls = [];
  const socketEmits = [];
  const chatMessages = [];
  const playedPlaylistSounds = [];

  const sceneRegions = makeEmbeddedCollection();
  const sceneLights = makeEmbeddedCollection([
    {
      id: "l_ceil",
      x: 500,
      y: 500,
      hidden: false,
      config: { color: "#ffffff", alpha: 0.16, bright: 20, dim: 40, animation: { type: null, speed: 5, intensity: 5 } },
      flags: { "foundry-mayo-mcp": { cueTag: "ceiling" } }
    },
    {
      id: "l_alarm",
      x: 600,
      y: 500,
      hidden: true,
      config: { color: "#ef4444", alpha: 0.2, bright: 16, dim: 32, animation: { type: "pulse", speed: 6, intensity: 6 } },
      flags: { "foundry-mayo-mcp": { cueTag: "alarm" } }
    }
  ]);
  const sceneWalls = makeEmbeddedCollection([
    { id: "w_door", c: [200, 400, 200, 500], door: 1, ds: 0, flags: { "foundry-mayo-mcp": { cueTag: "bulkhead" } } }
  ]);
  const sceneTokens = makeEmbeddedCollection([
    { id: "t_pc", name: "Kairo", x: 300, y: 500, width: 1, height: 1, disposition: 1, hidden: false, flags: {} },
    { id: "t_ambush", name: "Vect Drone", x: 700, y: 500, width: 1, height: 1, disposition: -1, hidden: true, flags: { "foundry-mayo-mcp": { cueTag: "ambush" } } },
    { id: "t_secret_gm", name: "Untagged GM Spy", x: 800, y: 500, width: 1, height: 1, disposition: -1, hidden: true, flags: {} }
  ]);
  const sceneSounds = makeEmbeddedCollection([
    { id: "s_klaxon", path: "assets/klaxon.ogg", hidden: true, volume: 0.2, flags: { "foundry-mayo-mcp": { cueTag: "klaxon" } } }
  ]);

  let rSeq = 1;
  let bSeq = 1;
  const makeRegionDoc = (data) => {
    const id = `r_${rSeq++}`;
    const behaviors = makeEmbeddedCollection(
      (data.behaviors ?? []).map((b) => ({
        id: `b_${bSeq++}`,
        name: b.name,
        type: b.type,
        disabled: Boolean(b.disabled),
        system: structuredClone(b.system ?? {})
      }))
    );
    const doc = {
      id,
      uuid: `Scene.sc_1.Region.${id}`,
      name: data.name,
      color: data.color,
      visibility: data.visibility ?? 0,
      shapes: structuredClone(data.shapes ?? []),
      behaviors,
      flags: structuredClone(data.flags ?? {}),
      update: async (u) => applyDotPatch(doc, u),
      updateEmbeddedDocuments: async (_type, updates) => behaviors.updateMany(updates)
    };
    return doc;
  };

  const scene = {
    id: "sc_1",
    name: "Vault Core",
    width: 2000,
    height: 1000,
    grid: { size: 100 },
    dimensions: { sceneX: 0, sceneY: 0, sceneWidth: 2000, sceneHeight: 1000, size: 100 },
    environment: { darknessLevel: 0.3 },
    weather: "",
    playlist: "pl_1",
    playlistSound: "ps_calm",
    levels: {
      size: 2,
      contents: [
        { id: "lvl_1", name: "Deck 1" },
        { id: "lvl_2", name: "Deck 2" }
      ],
      get: (id) => (id === "lvl_1" ? { id: "lvl_1", name: "Deck 1" } : id === "lvl_2" ? { id: "lvl_2", name: "Deck 2" } : null)
    },
    initialLevel: "lvl_1",
    flags: {},
    lights: sceneLights,
    walls: sceneWalls,
    tokens: sceneTokens,
    sounds: sceneSounds,
    regions: sceneRegions,
    update: async (u) => applyDotPatch(scene, u),
    createEmbeddedDocuments: async (type, docs) => {
      if (type === "Region") {
        const created = docs.map(makeRegionDoc);
        created.forEach((d) => sceneRegions.pushDoc(d));
        return created;
      }
      return [];
    },
    updateEmbeddedDocuments: async (type, updates) => {
      if (type === "AmbientLight") sceneLights.updateMany(updates);
      else if (type === "Wall") sceneWalls.updateMany(updates);
      else if (type === "Token") sceneTokens.updateMany(updates);
      else if (type === "AmbientSound") sceneSounds.updateMany(updates);
    }
  };

  const playlist = {
    id: "pl_1",
    name: "Vault Soundtrack",
    playing: true,
    sounds: {
      contents: [
        { id: "ps_calm", name: "Dark Spaces" },
        { id: "ps_boss", name: "Red Shift" }
      ]
    },
    playSound: async (s) => playedPlaylistSounds.push(s.name),
    stopAll: async () => {}
  };

  const users = [{ id: "u_gm", name: "GM", isGM: true, active: true }];
  globalThis.foundry = {
    utils: {
      deepClone: (v) => structuredClone(v),
      mergeObject: (a, b) => ({ ...(a ?? {}), ...(b ?? {}) })
    },
    audio: { AudioHelper: { play: async () => {} } }
  };
  globalThis.CONFIG = {};
  globalThis.CONST = {};
  globalThis.canvas = {
    scene,
    interface: { createScrollingText: () => {} }
  };
  globalThis.ChatMessage = {
    create: async (m) => {
      const doc = { id: `m_${chatMessages.length + 1}`, ...structuredClone(m) };
      chatMessages.push(doc);
      return doc;
    }
  };
  globalThis.game = {
    user: users[0],
    users: { contents: users, activeGM: users[0] },
    scenes: { contents: [scene], active: scene, get: (id) => (id === scene.id ? scene : null) },
    playlists: { contents: [playlist], get: (id) => (id === playlist.id ? playlist : null) },
    settings: { get: () => true, set: async () => {} },
    socket: { emit: (ch, msg) => socketEmits.push({ ch, msg }), on: () => {} },
    togglePause: (state, opts) => pausedCalls.push({ state, opts }),
    modules: {
      get: () => ({ api: { cues: cueApi, regions: regionApi } })
    }
  };

  return {
    scene,
    pausedCalls,
    socketEmits,
    chatMessages,
    playedPlaylistSounds,
    restore: () => {
      for (const [k, v] of Object.entries(saved)) globalThis[k] = v;
    }
  };
}

test("1. Region preset builders produce native Foundry v14 behaviors & story-trigger/console-switch runtime works", async () => {
  const env = makeWave2FoundryEnv();
  try {
    // All 5 presets build cleanly
    const shelter = buildRegionPresetPayload({ type: "indoor-shelter", darknessModifier: 0.2 });
    assert.equal(shelter.behaviors[0].type, "suppressWeather");
    assert.equal(shelter.behaviors[1].type, "adjustDarknessLevel");

    const hazard = buildRegionPresetPayload({ type: "hazard-zone", movementMultiplier: 2, saveCheck: "[[/save ability=con dc=14]]" });
    assert.equal(hazard.behaviors[0].type, "modifyMovementCost");
    assert.equal(hazard.behaviors[0].system.difficulties.walk, 2);
    assert.equal(hazard.behaviors[1].type, "executeScript");

    const lvlLink = buildRegionPresetPayload({ type: "level-link", destinationLevelName: "Deck 2", choice: true }, { scene: env.scene });
    assert.equal(lvlLink.behaviors[0].type, "changeLevel");
    assert.equal(lvlLink.behaviors[0].system.destination, "lvl_2");

    // Create hazard region + console-switch + story-trigger on scene
    const hazRes = await regionHandlers["regions.create"]({
      sceneId: "sc_1",
      name: "Laser Grid",
      regionTag: "laser-grid",
      shapes: [{ type: "rectangle", x: 0.5, y: 0.5, width: 0.2, height: 0.2 }],
      preset: { type: "hazard-zone", movementMultiplier: 2 }
    });
    assert.equal(hazRes.region.regionTag, "laser-grid");

    const swRes = await regionHandlers["regions.create"]({
      sceneId: "sc_1",
      name: "Security Terminal",
      shapes: [{ type: "rectangle", x: 0.3, y: 0.5, width: 0.08, height: 0.08 }],
      preset: { type: "console-switch", targetRegionTag: "laser-grid", action: "disable", choice: false }
    });

    const trigRes = await regionHandlers["regions.create"]({
      sceneId: "sc_1",
      name: "Ambush Threshold",
      shapes: [{ type: "rectangle", x: 0.6, y: 0.5, width: 0.1, height: 0.2 }],
      preset: {
        type: "story-trigger",
        once: true,
        pause: true,
        scrollingText: "Bulkhead seals hiss!",
        revealTokenTags: ["ambush"],
        gmWhisper: "<p>Ambush sprung!</p>"
      }
    });

    // Fire story trigger -> pauses, unhides tagged ambush token (NOT untagged spy!), whispers GM
    const run1 = await regionApi.executeStoryTriggerAsGM({ sceneId: "sc_1", regionId: trigRes.region.id, tokenId: "t_pc" });
    assert.equal(run1.triggered, true);
    assert.equal(run1.revealedTokens, 1);
    assert.equal(env.pausedCalls.length, 1);
    assert.equal(env.scene.tokens.get("t_ambush").hidden, false);
    assert.equal(env.scene.tokens.get("t_secret_gm").hidden, true);
    assert.equal(env.socketEmits.some((e) => e.msg.type === "region.scroll_text"), true);

    // Second fire skipped because once=true
    const run2 = await regionApi.executeStoryTriggerAsGM({ sceneId: "sc_1", regionId: trigRes.region.id, tokenId: "t_pc" });
    assert.equal(run2.skipped, true);

    // Reset story triggers re-arms it
    const resetCount = await regionApi.resetStoryTriggers(env.scene);
    assert.equal(resetCount, 1);

    // Console switch disables laser-grid behaviors
    const swExec = await regionApi.executeConsoleSwitchAsGM({ sceneId: "sc_1", regionId: swRes.region.id, tokenId: "t_pc" });
    assert.equal(swExec.toggledBehaviors, 1);
    assert.equal(env.scene.regions.get(hazRes.region.id).behaviors.contents[0].disabled, true);

    await flushSessionLogNow();
  } finally {
    env.restore();
  }
});

test("2. Cue engine triggers multi-element SAVE escalations and restores exact baseline on reset", async () => {
  const env = makeWave2FoundryEnv();
  try {
    // Verify formatters preserve cueTag on walls & lights
    const walls = expandWallInputs({
      polylines: [{ type: "door", points: [[0.2, 0.4], [0.2, 0.5]], cueTag: "bulkhead" }],
      resolvePoint: ({ x, y }) => ({ x: Math.round(x * 1000), y: Math.round(y * 1000) })
    });
    assert.equal(walls[0].flags["foundry-mayo-mcp"].cueTag, "bulkhead");

    const lights = expandLightInputs({
      lights: [{ preset: "beacon-amber", x: 0.5, y: 0.5, hidden: true, cueTag: "alarm" }],
      resolvePoint: ({ x, y }) => ({ x: Math.round(x * 1000), y: Math.round(y * 1000) })
    });
    assert.equal(lights[0].hidden, true);
    assert.equal(lights[0].flags["foundry-mayo-mcp"].cueTag, "alarm");

    // Add a tagged region for the cue to toggle
    const hazRes = await regionHandlers["regions.create"]({
      sceneId: "sc_1",
      name: "Venting Steam",
      regionTag: "steam-vent",
      shapes: [{ type: "rectangle", x: 0.5, y: 0.5, width: 0.15, height: 0.15 }],
      preset: { type: "hazard-zone", movementMultiplier: 2, disabled: true }
    });

    // Upsert Red Alert cue
    await cueHandlers["cues.manage"]({
      operation: "upsert",
      sceneId: "sc_1",
      cues: [
        {
          key: "red-alert",
          label: "Red Alert Lockdown",
          darkness: 0.85,
          animateDarkness: 1500,
          lights: [
            { tag: "ceiling", hidden: true },
            { tag: "alarm", hidden: false, color: "#ff0000" }
          ],
          doors: [{ tag: "bulkhead", state: "locked" }],
          tokens: [{ tag: "ambush", hidden: false }],
          sounds: [{ tag: "klaxon", hidden: false, volume: 0.25 }],
          regions: [{ tag: "steam-vent", disabled: false }],
          playlistTrack: "Red Shift",
          gmWhisper: "<p>Phase 2 started!</p>"
        }
      ]
    });

    const trig = await cueHandlers["cues.manage"]({ operation: "trigger", sceneId: "sc_1", cueKey: "red-alert" });
    assert.equal(trig.ok, true);
    assert.equal(trig.baselineCaptured, true);
    assert.equal(trig.lightsUpdated, 2);
    assert.equal(trig.doorsUpdated, 1);
    assert.equal(trig.tokensUpdated, 1);
    assert.equal(trig.soundsUpdated, 1);
    assert.equal(trig.regionsUpdated, 1);
    assert.equal(env.scene.environment.darknessLevel, 0.85);
    assert.equal(env.scene.lights.get("l_ceil").hidden, true);
    assert.equal(env.scene.lights.get("l_alarm").hidden, false);
    assert.equal(env.scene.walls.get("w_door").ds, 2);
    assert.equal(env.scene.tokens.get("t_ambush").hidden, false);
    assert.equal(env.scene.tokens.get("t_secret_gm").hidden, true);
    assert.equal(env.scene.sounds.get("s_klaxon").hidden, false);
    assert.equal(env.scene.regions.get(hazRes.region.id).behaviors.contents[0].disabled, false);
    assert.deepEqual(env.playedPlaylistSounds, ["Red Shift"]);

    // Reset restores exact pre-escalation baseline
    const reset = await cueHandlers["cues.manage"]({ operation: "reset", sceneId: "sc_1" });
    assert.equal(reset.hadBaseline, true);
    assert.equal(env.scene.environment.darknessLevel, 0.3);
    assert.equal(env.scene.lights.get("l_ceil").hidden, false);
    assert.equal(env.scene.lights.get("l_alarm").hidden, true);
    assert.equal(env.scene.walls.get("w_door").ds, 0);
    assert.equal(env.scene.tokens.get("t_ambush").hidden, true);
    assert.equal(env.scene.sounds.get("s_klaxon").hidden, true);
    assert.equal(env.scene.regions.get(hazRes.region.id).behaviors.contents[0].disabled, true);

    await flushSessionLogNow();
  } finally {
    env.restore();
  }
});

test("3. Content Factory auto-derives indoor-shelter polygons, validates cueTags/regions, compiles, and renders review overlays", async () => {
  const tmpDir = makeTempDir("mayo-wave2-");
  try {
    const mapFile = path.join(tmpDir, "outpost.png");
    writeValidPng(mapFile, 1200, 1200);

    const rawSpec = {
      schemaVersion: 1,
      kind: "star-system",
      name: "Stormgate",
      slug: "stormgate",
      scenes: [
        {
          key: "outpost",
          name: "Stormgate — Outpost",
          role: "surface",
          tier: "M",
          localMapPath: mapFile,
          globalLight: true,
          weather: "rain",
          music: "dark-spaces",
          startArea: { x: 0.1, y: 0.5 },
          polylines: [
            {
              points: [
                [0.25, 0.25],
                [0.75, 0.25],
                [0.75, 0.75],
                [0.25, 0.75],
                [0.25, 0.25]
              ],
              openings: [
                { type: "door", from: [0.25, 0.45], to: [0.25, 0.55], cueTag: "front-door" }
              ]
            }
          ],
          lights: [
            { preset: "beacon-amber", x: 0.5, y: 0.5, cueTag: "alarm" }
          ],
          tokens: [
            { actorKey: "guard", name: "Sentry", x: 0.6, y: 0.5, hidden: true, cueTag: "ambush" }
          ],
          notes: [
            { preset: "start", label: "Pad", x: 0.1, y: 0.5, description: "Rainy landing pad." }
          ],
          regions: [
            {
              name: "Laser Barrier",
              regionTag: "barrier",
              zone: { type: "rectangle", x: 0.4, y: 0.5, width: 0.08, height: 0.2 },
              preset: { type: "hazard-zone", movementMultiplier: 2, saveCheck: "[[/save ability=dex dc=14]]" }
            },
            {
              name: "Override Console",
              zone: { type: "rectangle", x: 0.32, y: 0.35, width: 0.06, height: 0.06 },
              preset: { type: "console-switch", targetRegionTag: "barrier", cueKey: "lockdown" }
            }
          ],
          cues: [
            {
              key: "lockdown",
              label: "Station Lockdown",
              darkness: 0.75,
              music: "red-shift",
              lights: [{ tag: "alarm", color: "#ef4444" }],
              doors: [{ tag: "front-door", state: "locked" }],
              tokens: [{ tag: "ambush", hidden: false }],
              regions: [{ tag: "barrier", disabled: false }],
              gmWhisper: "Lockdown triggered!"
            }
          ]
        }
      ],
      actors: [
        {
          key: "guard",
          name: "Sentry",
          mode: "custom",
          shorthand: { cr: 1, ac: 13, hp: { value: 20, max: 20 }, biography: "Outpost sentry." },
          actions: [{ name: "Blaster", kind: "rwak", toHit: 4, damage: { formula: "1d8+2", type: "radiant" } }]
        }
      ]
    };

    const norm = normalizeBlueprint(rawSpec, { repoRoot: tmpDir });
    const sc = norm.scenes[0];

    // Polyline opening kept cueTag on door segment
    const doorSeg = sc.polylines.find((p) => p.type === "door");
    assert.equal(doorSeg.cueTag, "front-door");

    // Auto-derived indoor-shelter polygon added for closed building on rainy map!
    const autoShelter = sc.regions.find((r) => r.autoDerived && r.preset?.type === "indoor-shelter");
    assert.ok(autoShelter, "Expected auto-derived indoor-shelter polygon region");
    assert.equal(autoShelter.shapes[0].type, "polygon");
    assert.equal(autoShelter.shapes[0].points.length, 4);

    // Cue music preset auto-added to synthesized playlist
    assert.equal(norm.playlist.sounds.some((s) => s.name === "Red Shift"), true);

    const val = validateBlueprint(rawSpec, { repoRoot: tmpDir, allowCustomAudio: true });
    assert.equal(val.ok, true, `Expected valid spec, got errors: ${val.errors.join("; ")}`);

    // Dangling tags caught by linter
    const badSpec = structuredClone(rawSpec);
    badSpec.scenes[0].cues[0].doors[0].tag = "nonexistent-door";
    badSpec.scenes[0].regions[1].preset.targetRegionTag = "missing-region";
    const badVal = validateBlueprint(badSpec, { repoRoot: tmpDir, allowCustomAudio: true });
    assert.equal(badVal.ok, false);
    assert.equal(badVal.errors.some((e) => /nonexistent-door/.test(e)), true);
    assert.equal(badVal.errors.some((e) => /missing-region/.test(e)), true);

    // Overlay payload includes dashed regions for story/hazard/shelter
    const overlay = buildSceneOverlayPayload(sc, norm, tmpDir);
    assert.equal(overlay.payload.regions.filter((r) => r.dashed).length, 3);

    // Review docs include Reactive Regions & Scene Cues section
    const rev = buildReviewDocs(rawSpec, { repoRoot: tmpDir, qaOverlays: false });
    const firstMapPage = typeof rev.perMapPages[0] === "string" ? rev.perMapPages[0] : rev.perMapPages[0]?.path;
    const sceneMd = fs.readFileSync(firstMapPage, "utf8");
    assert.match(sceneMd, /## Reactive Regions & Scene Cues/);
    assert.match(sceneMd, /Indoor Shelter 1/);
    assert.match(sceneMd, /Station Lockdown/);

    // Compile forwards cueTag + regions.create + cues.manage
    const calls = [];
    let seq = 1;
    const mockClient = {
      uploadFile: async (localPath, targetDir) => ({ path: `${targetDir}/${path.basename(localPath)}`, dimensions: { width: 1200, height: 1200 } }),
      request: async (action, params) => {
        calls.push({ action, params });
        if (action === "folders.create") return { id: `f_${seq++}` };
        if (action === "scenes.create") return { id: `sc_${seq++}` };
        if (action === "actors.create") return { id: `a_${seq++}` };
        if (action === "playlists.manage") return { playlist: { id: "pl_1", sounds: [{ id: "ps_1", name: "Dark Spaces" }, { id: "ps_2", name: "Red Shift" }] } };
        if (action === "notes.place") return { journal: { id: `jn_${seq++}` }, notes: [] };
        if (action === "regions.create") return { region: { id: `r_${seq++}` } };
        if (action === "cues.manage") return { count: params.cues?.length ?? 0 };
        return { ok: true };
      }
    };

    const res = await compileBlueprint(rawSpec, mockClient, {
      repoRoot: tmpDir,
      dryRun: false,
      allowCustomAudio: true,
      skipSector: true
    });
    assert.equal(res.ok, true);

    const regCalls = calls.filter((c) => c.action === "regions.create");
    assert.equal(regCalls.length, 3);
    assert.equal(regCalls.some((c) => c.params.preset?.type === "indoor-shelter"), true);

    const cueCall = calls.find((c) => c.action === "cues.manage");
    assert.ok(cueCall);
    assert.equal(cueCall.params.cues[0].key, "lockdown");

    const tokCall = calls.find((c) => c.action === "tokens.place");
    assert.equal(tokCall.params.tokens[0].cueTag, "ambush");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. backfill-immersion.mjs plans and non-destructively applies initial camera, arrivalBanner, and idempotent shelters", async () => {
  const tmpDir = makeTempDir("mayo-backfill-");
  try {
    const sysDir = path.join(tmpDir, "campaign-notes", "systems");
    const slugDir = path.join(sysDir, "alpha");
    const secDir = path.join(tmpDir, "campaign-notes", "sectors", "s99-test");
    fs.mkdirSync(slugDir, { recursive: true });
    fs.mkdirSync(secDir, { recursive: true });

    const mapFile = path.join(tmpDir, "pad.png");
    writeValidPng(mapFile, 1200, 1200);

    fs.writeFileSync(
      path.join(sysDir, "alpha.json"),
      JSON.stringify({
        systemName: "Alpha",
        slug: "alpha",
        batch: "system-alpha",
        starClass: "G-Type",
        scenes: [
          { key: "sys", id: "sc_sys", name: "Alpha — System", role: "system", tier: "SPACE-SYSTEM" },
          { key: "pad", id: "sc_pad", name: "Alpha — Pad", role: "surface", tier: "M", planet: "Alpha-1", startAreaNormalized: { x: 0.15, y: 0.5 } }
        ]
      })
    );
    fs.writeFileSync(
      path.join(slugDir, "system-spec.json"),
      JSON.stringify({
        schemaVersion: 1,
        kind: "star-system",
        name: "Alpha",
        slug: "alpha",
        starClass: "G-Type",
        scenes: [
          { key: "sys", name: "Alpha — System", role: "system", tier: "SPACE-SYSTEM", localMapPath: mapFile },
          {
            key: "pad",
            name: "Alpha — Pad",
            role: "surface",
            tier: "M",
            planet: "Alpha-1",
            localMapPath: mapFile,
            globalLight: true,
            weather: "rain",
            startArea: { x: 0.15, y: 0.5 },
            polylines: [{ points: [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7], [0.3, 0.3]] }]
          }
        ]
      })
    );
    fs.writeFileSync(
      path.join(secDir, "sector.json"),
      JSON.stringify({
        sectorCode: "S99",
        sectorName: "Test Sector",
        slug: "s99-test",
        foundry: { sceneId: "sc_sec" }
      })
    );

    const plan = buildBackfillPlan({ repoRoot: tmpDir });
    assert.equal(plan.summary.systemsScanned, 1);
    assert.equal(plan.summary.sectorsScanned, 1);
    assert.equal(plan.summary.scenesPlanned, 3);
    assert.equal(plan.summary.initialUpdates, 1);
    assert.equal(plan.summary.bannerUpdates, 3);
    assert.equal(plan.summary.shelterRegions, 1);

    // Live apply with mock client (strictly minimal scenes.update + shelter region)
    const calls = [];
    let hasShelterNow = false;
    const mockClient = {
      request: async (action, params) => {
        calls.push({ action, params });
        if (action === "regions.list") {
          return { regions: hasShelterNow ? [{ id: "r_1", name: "Indoor Shelter 1", regionRole: "indoor-shelter" }] : [] };
        }
        if (action === "regions.create") {
          hasShelterNow = true;
          return { region: { id: "r_1" } };
        }
        return { ok: true };
      }
    };

    const res1 = await applyBackfillPlan(plan, mockClient, { dryRun: false });
    assert.equal(res1.ok, true);
    assert.equal(res1.scenesUpdated, 3);
    assert.equal(res1.initialApplied, 1);
    assert.equal(res1.bannersApplied, 3);
    assert.equal(res1.sheltersCreated, 1);

    // Verify scenes.update payload ONLY contains initial / arrivalBanner (never walls/tokens/lights/weather)
    for (const c of calls.filter((x) => x.action === "scenes.update")) {
      const keys = Object.keys(c.params.updates);
      assert.equal(keys.every((k) => k === "initial" || k === "arrivalBanner"), true);
    }

    // Second run is idempotent on shelters (does not duplicate!)
    const res2 = await applyBackfillPlan(plan, mockClient, { dryRun: false });
    assert.equal(res2.sheltersCreated, 0);
    assert.equal(res2.skippedExisting, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
