import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SCALE_RANGES,
  FOG_COLORS_LOCKED,
  FOG_COLORS_UNLOCKED,
  _clearSweepTimersForTests,
  buildShipTokenVisionUpdate,
  computeEffectiveRanges,
  computeStaggeredShipRotation,
  configureSpaceSceneVision,
  detectSpaceSceneScale,
  evaluateSweepTargets,
  getTokenFacingBearing,
  performSensorSweep,
  resetSpaceFog,
  resolveShipSensorProfile,
  setStarmapUnlocked,
  shouldBlockSectorShipMovement,
  staggerNpcShipRotations
} from "../../foundry-module/scripts/sensor-engine.mjs";
import { validateBlueprint, normalizeBlueprint } from "./factory/lib/schema.mjs";

const MODULE_ID = "foundry-mayo-mcp";

function makeMockScene({
  id = "scn1",
  name = "Test Space Scene",
  units = "LY",
  distance = 10,
  size = 100,
  bg = "assets/foundry-mayo-mcp/maps/sectors/test/sector_chart.jpg",
  flags = {}
} = {}) {
  const updates = [];
  const scene = {
    id,
    name,
    grid: { size, distance, units },
    background: { src: bg },
    levels: {
      size: 1,
      initialLevel: "lvl1",
      get: () => ({ id: "lvl1", background: { src: bg } }),
      contents: [{ id: "lvl1", background: { src: bg } }]
    },
    initialLevel: "lvl1",
    tokenVision: false,
    fog: { mode: 0, overlay: null, colors: { unexplored: "#000000", explored: "#000000" } },
    environment: { globalLight: { enabled: true, bright: true }, darknessLevel: 0 },
    tokens: { contents: [], find: () => null, get: () => null },
    flags,
    async update(patch) {
      updates.push(patch);
      for (const [k, v] of Object.entries(patch)) {
        const parts = k.split(".");
        let cur = scene;
        for (let i = 0; i < parts.length - 1; i++) {
          if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
          cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = v;
      }
      return scene;
    }
  };
  return { scene, updates };
}

test("1. detectSpaceSceneScale identifies sector/system/orbit, rejects 5 ft tactical, honors flags", () => {
  assert.equal(detectSpaceSceneScale({ grid: { units: "LY", distance: 10 } }), "sector");
  assert.equal(detectSpaceSceneScale({ grid: { units: "AU", distance: 1 } }), "system");
  assert.equal(detectSpaceSceneScale({ grid: { units: "ft", distance: 500 } }), "orbit");
  assert.equal(detectSpaceSceneScale({ grid: { units: "mi", distance: 1 } }), "orbit");
  assert.equal(detectSpaceSceneScale({ grid: { units: "ft", distance: 5 } }), null);
  assert.equal(detectSpaceSceneScale({ grid: { units: "m", distance: 2 } }), null);
  assert.equal(
    detectSpaceSceneScale({
      grid: { units: "ft", distance: 5 },
      flags: { [MODULE_ID]: { spaceVision: { enabled: true, scale: "orbit" } } }
    }),
    "orbit"
  );
  assert.equal(
    detectSpaceSceneScale({
      grid: { units: "LY", distance: 10 },
      flags: { [MODULE_ID]: { spaceVision: { enabled: false } } }
    }),
    null
  );
});

test("2. resolveShipSensorProfile & computeEffectiveRanges cover Freelancer, tiers, upgrades, disabled Sensors, Silent, and nebula interference", () => {
  const freelancer = {
    id: "ship1",
    name: "Freelancer",
    type: "mage-hand-press-dark-matter.ship",
    hasPlayerOwner: true,
    items: [{ name: "Sensors", system: { identifier: "sensors", hp: { value: null } } }],
    flags: {}
  };
  const sector = { grid: { units: "LY", distance: 10 }, flags: {} };
  const system = { grid: { units: "AU", distance: 1 }, flags: {} };
  const orbit = { grid: { units: "ft", distance: 500 }, flags: {} };

  assert.equal(computeEffectiveRanges(freelancer, sector).passiveRange, DEFAULT_SCALE_RANGES.sector);
  assert.equal(computeEffectiveRanges(freelancer, system).passiveRange, DEFAULT_SCALE_RANGES.system);
  assert.equal(computeEffectiveRanges(freelancer, orbit).passiveRange, DEFAULT_SCALE_RANGES.orbit);
  assert.equal(computeEffectiveRanges(freelancer, { grid: { units: "ft", distance: 5 } }), null);

  // Scout tier + custom ranges
  const reconShip = {
    id: "ship2",
    name: "Sparrow Scout",
    flags: { [MODULE_ID]: { sensors: { tier: "scout", ranges: { sector: 50 } } } },
    items: []
  };
  const reconRanges = computeEffectiveRanges(reconShip, sector);
  assert.equal(reconRanges.passiveRange, 75); // 50 * 1.5
  assert.equal(reconRanges.scanBonus, 4);

  // Upgraded sensor item
  const upgraded = {
    ...freelancer,
    items: [
      { name: "Sensors", system: { identifier: "sensors", hp: { value: 10 } } },
      { name: "High-Grade Thruster & Sensor Array" }
    ]
  };
  const upProf = resolveShipSensorProfile(upgraded);
  assert.equal(upProf.equipmentMultiplier, 1.5);
  assert.equal(upProf.scanBonus, 2);
  assert.equal(computeEffectiveRanges(upgraded, system).passiveRange, 30);

  // Disabled Sensors item -> 0.3x emergency visual only
  const blinded = {
    ...freelancer,
    items: [{ name: "Sensors", system: { identifier: "sensors", hp: { value: 0 } } }]
  };
  const blindRanges = computeEffectiveRanges(blinded, system);
  assert.equal(blindRanges.status, "disabled");
  assert.equal(blindRanges.passiveRange, 6);
  assert.equal(blindRanges.contactRange, 6);
  assert.equal(blindRanges.activeRange, 6);

  // Silent Running (0.5x passive, active sweep breaks silent penalty)
  const silent = {
    ...freelancer,
    flags: { [MODULE_ID]: { sensors: { mode: "silent" } } }
  };
  const silentRanges = computeEffectiveRanges(silent, system);
  assert.equal(silentRanges.passiveRange, 10);
  assert.equal(silentRanges.activeRange, 45); // 20 * 2.25

  // Nebula interference (0.5x scene-wide)
  const nebula = { grid: { units: "AU", distance: 1 }, flags: { [MODULE_ID]: { spaceVision: { interference: 0.5 } } } };
  assert.equal(computeEffectiveRanges(freelancer, nebula).passiveRange, 10);
});

test("3. buildShipTokenVisionUpdate produces sight + invisible light + shipSensors mode and is idempotent", () => {
  const ranges = { passiveRange: 40, contactRange: 70 };
  const token = {
    sight: { enabled: false, range: 0, angle: 360, visionMode: "basic", attenuation: 0.1 },
    light: { bright: 0, dim: 0, angle: 360, alpha: 0.5, color: "#fff", attenuation: 0.5, luminosity: 0.5 },
    detectionModes: [{ id: "basicSight", enabled: true, range: 10 }]
  };

  const patch = buildShipTokenVisionUpdate(token, ranges);
  assert.ok(patch);
  assert.equal(patch["sight.enabled"], true);
  assert.equal(patch["sight.range"], 40);
  assert.equal(patch["light.bright"], 40);
  assert.equal(patch["light.dim"], 50);
  assert.equal(patch["light.alpha"], 0);
  assert.equal(patch["light.color"], null);
  assert.equal(patch.detectionModes.length, 2);
  assert.deepEqual(patch.detectionModes.find((m) => m.id === "shipSensors"), {
    id: "shipSensors",
    enabled: true,
    range: 70
  });

  // Apply patch to token state -> second call must return null (no update loop)
  const synced = {
    sight: { enabled: true, range: 40, angle: 360, visionMode: "basic", attenuation: 0.15 },
    light: { bright: 40, dim: 50, angle: 360, alpha: 0, color: null, attenuation: 0.35, luminosity: 0.5 },
    detectionModes: patch.detectionModes
  };
  assert.equal(buildShipTokenVisionUpdate(synced, ranges), null);
});

test("4. configureSpaceSceneVision & setStarmapUnlocked toggle full-fog -> public starmap overlay -> re-fog", async () => {
  globalThis.CONFIG = { Level: { documentClass: class {} } };
  globalThis.CONST = { SCENE_FOG_MODES: { NONE: 0, EXPLORED: 1 } };
  globalThis.game = {
    version: "14.371",
    user: { isGM: true },
    users: { activeGM: { id: "gm" } },
    settings: { get: () => true }
  };

  const { scene } = makeMockScene({ units: "LY", distance: 10 });
  const cfgRes = await configureSpaceSceneVision(scene, { enabled: true, syncTokens: false });
  assert.equal(cfgRes.scale, "sector");
  assert.equal(cfgRes.starmapUnlocked, false);
  assert.equal(scene.tokenVision, true);
  assert.equal(scene.fog.mode, 1);
  assert.equal(scene.fog.overlay, null);
  assert.equal(scene.fog.colors.unexplored, FOG_COLORS_LOCKED.unexplored);
  assert.equal(scene.environment.globalLight.enabled, false);

  // Unlock public starmap
  const unlockRes = await setStarmapUnlocked(scene, true, { announce: false });
  assert.equal(unlockRes.starmapUnlocked, true);
  assert.equal(scene.fog.overlay, "assets/foundry-mayo-mcp/maps/sectors/test/sector_chart.jpg");
  assert.equal(scene.fog.colors.unexplored, FOG_COLORS_UNLOCKED.unexplored);
  assert.equal(scene.fog.colors.explored, FOG_COLORS_UNLOCKED.explored);

  // Re-fog
  const lockRes = await setStarmapUnlocked(scene, false, { announce: false });
  assert.equal(lockRes.starmapUnlocked, false);
  assert.equal(scene.fog.overlay, null);
  assert.equal(scene.fog.colors.unexplored, FOG_COLORS_LOCKED.unexplored);
});

test("5. evaluateSweepTargets handles 360° ping, 60° cone wraparound (0°/360°), stealth DC/ghosts, untagged hidden safety, and EM alerts", () => {
  const origin = { x: 1000, y: 1000 };
  const tokens = [
    { id: "orig", name: "Freelancer", x: 1000, y: 1000, isOrigin: true, disposition: 1 },
    // North (bearing 0°), 10 units
    { id: "n_ship", name: "Picket Corvette", x: 1000, y: 0, hidden: false, disposition: -1, actorType: "mage-hand-press-dark-matter.ship" },
    // Slightly west of North (bearing ~348.7°), inside 60° cone centered at 5°
    { id: "nnw_mine", name: "Hidden Minefield", x: 800, y: 0, hidden: true, disposition: -1, flags: { [MODULE_ID]: { stealth: { dc: 15, category: "minefield", label: "Cloaked Mines" } } } },
    // East (bearing 90°), 10 units -> outside North cone, inside 360° omni
    { id: "e_ghost", name: "Ghost Ambush", x: 2000, y: 1000, hidden: true, disposition: -1, actorType: "mage-hand-press-dark-matter.ship", flags: { [MODULE_ID]: { stealth: { dc: 18, category: "ship" } } } },
    // South (bearing 180°), 8 units, untagged GM-hidden -> MUST NEVER appear!
    { id: "secret_gm", name: "GM Surprise Plot NPC", x: 1000, y: 1800, hidden: true, disposition: -1 },
    // Hostile ship at 14 units (outside 12-unit sweep, inside 1.5x = 18-unit EM alert!)
    { id: "em_ship", name: "Far Raider", x: 2400, y: 1000, hidden: false, disposition: -1, actorType: "mage-hand-press-dark-matter.ship" }
  ];

  // 60° cone centered at 5° (spans 335°..35° across 0°/360° wraparound), roll 16
  const coneRes = evaluateSweepTargets({
    origin,
    sweepRadius: 12,
    coneAngle: 60,
    coneBearing: 5,
    gridSize: 100,
    gridDistance: 1,
    units: "AU",
    rollTotal: 16,
    tokens,
    isPartyShip: () => false
  });
  assert.deepEqual(coneRes.visibleContacts.map((c) => c.id), ["n_ship"]);
  assert.deepEqual(coneRes.revealedStealth.map((c) => c.id), ["nnw_mine"]);
  assert.equal(coneRes.revealedStealth[0].label, "Cloaked Mines");
  assert.equal(coneRes.ghostContacts.length, 0);
  assert.deepEqual(coneRes.emAlertedHostiles.map((h) => h.id).sort(), ["e_ghost", "em_ship", "n_ship"]);

  // 360° omni sweep with roll 15 -> minefield revealed (15>=15), e_ghost is faint ghost (15>=18-4=14), secret_gm completely ignored!
  const omniRes = evaluateSweepTargets({
    origin,
    sweepRadius: 12,
    coneAngle: 360,
    gridSize: 100,
    gridDistance: 1,
    units: "AU",
    rollTotal: 15,
    tokens,
    isPartyShip: () => false
  });
  assert.deepEqual(omniRes.visibleContacts.map((c) => c.id), ["n_ship"]);
  assert.deepEqual(omniRes.revealedStealth.map((c) => c.id), ["nnw_mine"]);
  assert.deepEqual(omniRes.ghostContacts.map((g) => g.id), ["e_ghost"]);
  assert.equal(omniRes.ghostContacts[0].category, "ship");
  assert.equal(omniRes.ghostContacts[0].label, undefined); // doesn't spoil hidden name!
  assert.equal(
    JSON.stringify(omniRes).includes("GM Surprise Plot NPC"),
    false
  );
});

test("6. schema.mjs passes globalLight:false with 0 lights on SPACE-* scenes, still fails on tactical interior", () => {
  const spaceSpec = normalizeBlueprint(
    {
      schemaVersion: 1,
      kind: "star-system",
      name: "Sensor Test System",
      slug: "sensor-test-system",
      plotSpine: { summary: "Check space vision defaults." },
      scenes: [
        { key: "sys", name: "Test — System", role: "system", tier: "SPACE-SYSTEM", localMapPath: "sys.png", standalone: true },
        { key: "orb", name: "Test — Orbit", role: "orbit", tier: "SPACE-PLANET", localMapPath: "orb.png", standalone: true }
      ]
    },
    { skipFiles: true }
  );
  assert.equal(spaceSpec.scenes[0].globalLight, false);
  assert.equal(spaceSpec.scenes[0].tokenVision, true);
  assert.equal(spaceSpec.scenes[0].fogExploration, true);
  assert.equal(spaceSpec.scenes[1].globalLight, false);

  const spaceVal = validateBlueprint(spaceSpec, { skipFiles: true });
  assert.equal(
    spaceVal.errors.some((e) => e.includes("zero-dark-pocket")),
    false,
    `Unexpected dark-pocket error: ${spaceVal.errors.join("; ")}`
  );

  const tacticalVal = validateBlueprint(
    {
      schemaVersion: 1,
      kind: "star-system",
      name: "Dark Room System",
      slug: "dark-room-system",
      plotSpine: { summary: "Ensure tactical maps still require lighting." },
      scenes: [
        {
          key: "deck",
          name: "Unlit Room",
          role: "interior",
          tier: "S",
          localMapPath: "deck.png",
          globalLight: false,
          standalone: true
        }
      ]
    },
    { skipFiles: true }
  );
  assert.equal(
    tacticalVal.errors.some((e) => e.includes("zero-dark-pocket")),
    true
  );
});

test("7. Sector charts disable active sweeps (sweepsEnabled: false & performSensorSweep rejects) and block non-GM movement", async () => {
  const freelancer = {
    id: "ship1",
    name: "Freelancer",
    type: "mage-hand-press-dark-matter.ship",
    hasPlayerOwner: true,
    items: [],
    flags: {}
  };
  const sectorScene = { id: "sec1", name: "S-17 - Lakshay Sector — Star Chart", grid: { units: "LY", distance: 10, size: 100 }, flags: {} };
  const systemScene = { id: "sys1", name: "Lakshay — System", grid: { units: "AU", distance: 1, size: 100 }, flags: {} };
  const orbitScene = { id: "orb1", name: "Lakshay Prime — Orbit", grid: { units: "ft", distance: 500, size: 100 }, flags: {} };

  assert.equal(computeEffectiveRanges(freelancer, sectorScene).sweepsEnabled, false);
  assert.equal(computeEffectiveRanges(freelancer, systemScene).sweepsEnabled, true);
  assert.equal(computeEffectiveRanges(freelancer, orbitScene).sweepsEnabled, true);

  let tokenUpdated = false;
  let socketEmitted = false;
  const mockShipToken = {
    id: "tok1",
    name: "Freelancer",
    actorId: "ship1",
    actor: freelancer,
    x: 100,
    y: 100,
    width: 1,
    height: 1,
    rotation: 0,
    async update() {
      tokenUpdated = true;
    }
  };
  const mockSector = {
    ...sectorScene,
    tokens: {
      get: (id) => (id === "tok1" ? mockShipToken : null),
      find: (fn) => (fn(mockShipToken) ? mockShipToken : null),
      contents: [mockShipToken]
    }
  };
  globalThis.game = {
    version: "14.371",
    user: { isGM: true, id: "gm" },
    users: { activeGM: { id: "gm" } },
    actors: { get: (id) => (id === "ship1" ? freelancer : null) },
    scenes: { get: (id) => (id === "sec1" ? mockSector : null), active: mockSector },
    settings: { get: () => true },
    socket: {
      emit: () => {
        socketEmitted = true;
      }
    }
  };
  globalThis.ui = { notifications: { info: () => {}, warn: () => {} } };

  await assert.rejects(
    () => performSensorSweep({ sceneId: "sec1", tokenId: "tok1", pattern: "omni" }),
    /disabled on Sector Star Charts/i
  );
  assert.equal(tokenUpdated, false);
  assert.equal(socketEmitted, false);

  // shouldBlockSectorShipMovement checks
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: false, settingEnabled: true, scene: sectorScene, tokenDoc: mockShipToken, changes: { x: 200 } }),
    true
  );
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: false, settingEnabled: true, scene: sectorScene, tokenDoc: mockShipToken, changes: { y: 200 } }),
    true
  );
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: true, settingEnabled: true, scene: sectorScene, tokenDoc: mockShipToken, changes: { x: 200 } }),
    false
  );
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: false, settingEnabled: true, scene: systemScene, tokenDoc: mockShipToken, changes: { x: 200 } }),
    false
  );
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: false, settingEnabled: true, scene: orbitScene, tokenDoc: mockShipToken, changes: { x: 200 } }),
    false
  );
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: false, settingEnabled: true, scene: sectorScene, tokenDoc: mockShipToken, changes: { rotation: 90 } }),
    false
  );
  assert.equal(
    shouldBlockSectorShipMovement({ isGM: false, settingEnabled: false, scene: sectorScene, tokenDoc: mockShipToken, changes: { x: 200 } }),
    false
  );
});

test("8. getTokenFacingBearing & live-facing 60° cone sweeps follow ship rotation without mutating rotation", async () => {
  // Dark Matter nose-down (South) token convention: 0°->180° S, 90°->270° W, 180°->0° N, 270°->90° E
  assert.equal(getTokenFacingBearing({ rotation: 0 }), 180);
  assert.equal(getTokenFacingBearing({ rotation: 90 }), 270);
  assert.equal(getTokenFacingBearing({ rotation: 180 }), 0);
  assert.equal(getTokenFacingBearing({ rotation: 270 }), 90);
  assert.equal(getTokenFacingBearing({ rotation: 45 }), 225);
  assert.equal(
    getTokenFacingBearing({ rotation: 0 }, { flags: { [MODULE_ID]: { sensors: { facingOffset: 180 } } } }),
    0
  );

  const freelancer = {
    id: "ship1",
    name: "Freelancer",
    type: "mage-hand-press-dark-matter.ship",
    hasPlayerOwner: true,
    items: [],
    flags: {}
  };
  const updates = [];
  const shipToken = {
    id: "tok_ship",
    name: "Freelancer",
    actorId: "ship1",
    actor: freelancer,
    x: 1000,
    y: 1000,
    width: 1,
    height: 1,
    rotation: 270, // facing East (90° compass)
    disposition: 1,
    hidden: false,
    sight: { enabled: true, range: 20, angle: 360, visionMode: "basic", attenuation: 0.15 },
    light: { bright: 20, dim: 25, angle: 360, alpha: 0, color: null, attenuation: 0.35, luminosity: 0.5 },
    detectionModes: [],
    async update(patch) {
      updates.push(patch);
    }
  };
  const eastTarget = { id: "east", name: "East Contact", x: 2000, y: 1000, width: 1, height: 1, hidden: false, disposition: -1 };
  const westTarget = { id: "west", name: "West Contact", x: 0, y: 1000, width: 1, height: 1, hidden: false, disposition: -1 };
  const northTarget = { id: "north", name: "North Contact", x: 1000, y: 0, width: 1, height: 1, hidden: false, disposition: -1 };
  const allTokens = [shipToken, eastTarget, westTarget, northTarget];
  const systemScene = {
    id: "sys1",
    name: "Test — System",
    grid: { units: "AU", distance: 1, size: 100 },
    flags: {},
    tokens: {
      get: (id) => allTokens.find((t) => t.id === id) ?? null,
      find: (fn) => allTokens.find(fn) ?? null,
      contents: allTokens
    }
  };

  globalThis.foundry = { utils: { deepClone: (x) => structuredClone(x) } };
  globalThis.game = {
    version: "14.371",
    user: { isGM: true, id: "gm" },
    users: { activeGM: { id: "gm" }, contents: [{ id: "gm", isGM: true }] },
    actors: { get: (id) => (id === "ship1" ? freelancer : null) },
    scenes: { get: (id) => (id === "sys1" ? systemScene : null), active: systemScene },
    settings: { get: (_mod, key) => (key === "enableSessionLogging" ? false : true) },
    socket: { emit: () => {} }
  };
  globalThis.ui = { notifications: { info: () => {}, warn: () => {} } };

  try {
    // Facing East (rotation 270 -> bearing 90)
    const eastSweep = await performSensorSweep({ sceneId: "sys1", tokenId: "tok_ship", pattern: "cone" });
    assert.equal(eastSweep.coneBearing, 90);
    assert.deepEqual(eastSweep.results.visibleContacts.map((c) => c.id), ["east"]);
    assert.ok(updates.length >= 1);
    assert.equal("rotation" in updates[0], false);

    // Rotate live token to face North (rotation 180 -> bearing 0)
    shipToken.rotation = 180;
    const northSweep = await performSensorSweep({ sceneId: "sys1", tokenId: "tok_ship", pattern: "cone" });
    assert.equal(northSweep.coneBearing, 0);
    assert.deepEqual(northSweep.results.visibleContacts.map((c) => c.id), ["north"]);
    assert.equal("rotation" in updates[1], false);
  } finally {
    _clearSweepTimersForTests();
  }
});

test("9. resetSpaceFog, computeStaggeredShipRotation, staggerNpcShipRotations, and schema auto-stagger", async () => {
  // 1. computeStaggeredShipRotation produces varied headings avoiding straight-down 350..10
  const angles = Array.from({ length: 8 }, (_, i) => computeStaggeredShipRotation(i, `sceneA:ship${i}`));
  assert.equal(new Set(angles).size >= 6, true, `Expected varied rotations, got ${JSON.stringify(angles)}`);
  for (const a of angles) {
    assert.ok(a > 10 && a < 350, `Expected non-south angle, got ${a}`);
  }

  // 2. resetSpaceFog resets all space scenes, calls canvas.fog.reset() on viewed scene, skips 5 ft tactical
  const fogResets = [];
  let canvasFogResetCalled = false;
  const sector = {
    id: "sec1",
    name: "S-17 — Star Chart",
    grid: { units: "LY", distance: 10 },
    flags: {},
    tokens: { contents: [] },
    async update(patch) {
      fogResets.push({ id: "sec1", patch });
    }
  };
  const orbitUpdates = [];
  const freelancer = { id: "pcShip", name: "Freelancer", type: "mage-hand-press-dark-matter.ship", hasPlayerOwner: true };
  const npcShipA = { id: "npcA", name: "Corvette", type: "mage-hand-press-dark-matter.ship", hasPlayerOwner: false };
  const npcShipB = { id: "npcB", name: "Barge", type: "vehicle", hasPlayerOwner: false };
  const orbit = {
    id: "orb1",
    name: "Lakshay Prime — Orbit",
    grid: { units: "ft", distance: 500 },
    flags: {},
    tokens: {
      contents: [
        { id: "t_pc", actorId: "pcShip", actor: freelancer, rotation: 0 },
        { id: "t_npc1", actorId: "npcA", actor: npcShipA, rotation: 0 },
        { id: "t_npc2", actorId: "npcB", actor: npcShipB, rotation: 90 }
      ]
    },
    async update(patch) {
      fogResets.push({ id: "orb1", patch });
    },
    async updateEmbeddedDocuments(type, docs) {
      orbitUpdates.push({ type, docs });
    }
  };
  const tactical = {
    id: "tac1",
    name: "Cantina",
    grid: { units: "ft", distance: 5 },
    flags: {},
    tokens: { contents: [{ id: "t_guard", actorId: "npcA", actor: npcShipA, rotation: 0 }] },
    async update(patch) {
      fogResets.push({ id: "tac1", patch });
    },
    async updateEmbeddedDocuments(type, docs) {
      orbitUpdates.push({ type, docs, tactical: true });
    }
  };

  globalThis.foundry = { utils: { deepClone: (x) => structuredClone(x) } };
  globalThis.canvas = { scene: orbit, fog: { async reset() { canvasFogResetCalled = true; } } };
  globalThis.game = {
    user: { isGM: true, id: "gm" },
    users: { activeGM: { id: "gm" } },
    actors: { get: (id) => ({ pcShip: freelancer, npcA: npcShipA, npcB: npcShipB })[id] ?? null },
    scenes: { contents: [sector, orbit, tactical], get: (id) => ({ sec1: sector, orb1: orbit, tac1: tactical })[id] ?? null },
    settings: { get: (_m, k) => (k === "enableSessionLogging" ? false : "") }
  };

  const resetRes = await resetSpaceFog({ allSpaceScenes: true });
  assert.equal(resetRes.count, 2);
  assert.deepEqual(fogResets.map((r) => r.id).sort(), ["orb1", "sec1"]);
  assert.ok(typeof fogResets[0].patch["fog.reset"] === "number");
  assert.equal(canvasFogResetCalled, true);

  // 3. staggerNpcShipRotations rotates only NPC ships on space scenes, respects onlyZeroRotation
  const stagOnlyZero = await staggerNpcShipRotations({ allSpaceScenes: true, onlyZeroRotation: true });
  assert.equal(stagOnlyZero.scenesUpdated, 1);
  assert.equal(stagOnlyZero.tokensUpdated, 1);
  assert.equal(orbitUpdates[0].docs[0]._id, "t_npc1");
  assert.ok(orbitUpdates[0].docs[0].rotation > 10 && orbitUpdates[0].docs[0].rotation < 350);

  orbitUpdates.length = 0;
  const stagAll = await staggerNpcShipRotations({ allSpaceScenes: true, onlyZeroRotation: false });
  assert.equal(stagAll.tokensUpdated, 2);
  assert.deepEqual(orbitUpdates[0].docs.map((d) => d._id), ["t_npc1", "t_npc2"]);

  // 4. schema.mjs auto-staggers omitted rotation on SPACE-* tokens, preserves explicit, skips tactical
  const norm = normalizeBlueprint(
    {
      schemaVersion: 1,
      kind: "star-system",
      name: "Stagger Check",
      slug: "stagger-check",
      plotSpine: { summary: "Verify auto rotation stagger." },
      scenes: [
        {
          key: "sys",
          name: "Test — System",
          role: "system",
          tier: "SPACE-SYSTEM",
          localMapPath: "sys.png",
          standalone: true,
          tokens: [
            { actorKey: "a", name: "Patrol 1", x: 0.3, y: 0.3 },
            { actorKey: "b", name: "Patrol 2", x: 0.7, y: 0.7, rotation: 215 }
          ]
        },
        {
          key: "room",
          name: "Interior Room",
          role: "interior",
          tier: "S",
          localMapPath: "room.png",
          standalone: true,
          tokens: [{ actorKey: "g", name: "Guard", x: 0.5, y: 0.5 }]
        }
      ]
    },
    { skipFiles: true }
  );
  assert.ok(typeof norm.scenes[0].tokens[0].rotation === "number");
  assert.ok(norm.scenes[0].tokens[0].rotation > 10 && norm.scenes[0].tokens[0].rotation < 350);
  assert.equal(norm.scenes[0].tokens[1].rotation, 215);
  assert.equal(norm.scenes[1].tokens[0].rotation, undefined);
});
