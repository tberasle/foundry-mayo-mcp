#!/usr/bin/env node
/**
 * Unit tests for Wave 1 (v0.5.5) immersion & story features:
 * - Interactive Journals (:::secret, callouts, dnd5e enrichers, per-page ownership, video/pdf, targeted show)
 * - Broadcast Engine (image, transmission, sfx, banner, scene arrivalBanner)
 * - Scene initial camera framing (normalized -> padded canvas px)
 * - Content Factory integration (schema auto-derivation, markdown linting, apply-blueprint forwarding)
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  markdownToFoundryHtml,
  lintFoundryMarkdown,
  normalizeDnd5eSkill
} from "../dist/markdown.js";
import { journalHandlers } from "../../foundry-module/scripts/handlers/journals.mjs";
import { sceneHandlers } from "../../foundry-module/scripts/handlers/scenes.mjs";
import { broadcastHandlers } from "../../foundry-module/scripts/handlers/broadcast.mjs";
import {
  broadcastApi,
  resolveTargetUserIds,
  buildTransmissionHtml,
  normalizeArrivalBanner
} from "../../foundry-module/scripts/broadcast-engine.mjs";
import { flushSessionLogNow } from "../../foundry-module/scripts/session-logger.mjs";
import { normalizeBlueprint, validateBlueprint } from "./factory/lib/schema.mjs";
import { compileBlueprint } from "./factory/apply-blueprint.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockFoundryGlobals() {
  const saved = {
    game: globalThis.game,
    foundry: globalThis.foundry,
    CONFIG: globalThis.CONFIG,
    CONST: globalThis.CONST,
    Scene: globalThis.Scene,
    JournalEntry: globalThis.JournalEntry,
    Journal: globalThis.Journal,
    ChatMessage: globalThis.ChatMessage,
    canvas: globalThis.canvas
  };

  const emittedSockets = [];
  const playedAudio = [];
  const shownJournals = [];
  const createdMessages = [];
  const journalStore = new Map();
  const sceneStore = new Map();

  globalThis.foundry = {
    utils: {
      deepClone: (v) => structuredClone(v),
      mergeObject: (a, b) => ({ ...(a ?? {}), ...(b ?? {}) })
    },
    audio: {
      AudioHelper: {
        play: async (opts, push) => {
          playedAudio.push({ opts, push });
        }
      }
    }
  };
  globalThis.CONFIG = { Level: { documentClass: {} } };
  globalThis.CONST = { SCENE_FOG_MODES: { NONE: 0, EXPLORED: 1 } };
  globalThis.canvas = { scene: null };

  const users = [
    { id: "u_gm", name: "GM", isGM: true, active: true, character: null },
    { id: "u_kairo", name: "Josh", isGM: false, active: true, character: { id: "a_kairo", name: "Kairo Vaelen" } },
    { id: "u_webster", name: "Jake", isGM: false, active: true, character: { id: "a_webster", name: "Webster MD" } }
  ];

  globalThis.game = {
    version: "14.371",
    user: users[0],
    users: {
      contents: users,
      activeGM: users[0],
      filter: (fn) => users.filter(fn),
      get: (id) => users.find((u) => u.id === id)
    },
    settings: {
      get: () => true,
      set: async () => {}
    },
    socket: {
      emit: (channel, msg) => emittedSockets.push({ channel, msg }),
      on: () => {}
    },
    folders: { contents: [], find: () => null, get: () => null },
    journal: {
      contents: [],
      get: (id) => journalStore.get(id) ?? null,
      find: (fn) => Array.from(journalStore.values()).find(fn) ?? null
    },
    scenes: {
      contents: [],
      active: null,
      viewed: null,
      get: (id) => sceneStore.get(id) ?? null,
      find: (fn) => Array.from(sceneStore.values()).find(fn) ?? null
    }
  };

  let jSeq = 1;
  let pSeq = 1;
  globalThis.JournalEntry = {
    create: async (data) => {
      const id = `j_${jSeq++}`;
      const pagesArr = (data.pages ?? []).map((p) => {
        const pid = `p_${pSeq++}`;
        const pageDoc = {
          id: pid,
          ...structuredClone(p),
          update: async (u) => {
            if (u.name !== undefined) pageDoc.name = u.name;
            if (u["text.content"] !== undefined) {
              pageDoc.text = { ...(pageDoc.text ?? {}), content: u["text.content"] };
            }
            if (u.src !== undefined) pageDoc.src = u.src;
            if (u["image.caption"] !== undefined) {
              pageDoc.image = { ...(pageDoc.image ?? {}), caption: u["image.caption"] };
            }
            if (u.sort !== undefined) pageDoc.sort = u.sort;
            if (u.ownership !== undefined) pageDoc.ownership = u.ownership;
          }
        };
        return pageDoc;
      });
      const pagesCol = {
        contents: pagesArr,
        get size() {
          return pagesArr.length;
        },
        map: (fn) => pagesArr.map(fn),
        get: (pid) => pagesArr.find((p) => p.id === pid) ?? null,
        find: (fn) => pagesArr.find(fn) ?? null
      };
      const doc = {
        id,
        uuid: `JournalEntry.${id}`,
        name: data.name,
        folder: null,
        ownership: data.ownership ?? { default: 0 },
        flags: data.flags ?? {},
        pages: pagesCol,
        createEmbeddedDocuments: async (_type, docs) => {
          const created = docs.map((d) => {
            const pid = `p_${pSeq++}`;
            const pageDoc = {
              id: pid,
              ...structuredClone(d),
              update: async (u) => Object.assign(pageDoc, u)
            };
            pagesArr.push(pageDoc);
            return pageDoc;
          });
          return created;
        }
      };
      journalStore.set(id, doc);
      globalThis.game.journal.contents = Array.from(journalStore.values());
      return doc;
    }
  };

  globalThis.Journal = {
    show: async (doc, opts) => {
      shownJournals.push({ doc, opts });
    }
  };

  let msgSeq = 1;
  globalThis.ChatMessage = {
    create: async (data) => {
      const msg = { id: `m_${msgSeq++}`, ...structuredClone(data) };
      createdMessages.push(msg);
      return msg;
    }
  };

  let sSeq = 1;
  globalThis.Scene = {
    create: async (data) => {
      const id = `sc_${sSeq++}`;
      const width = data.width ?? 2000;
      const height = data.height ?? 1000;
      const gridSize = data.grid?.size ?? 100;
      const padding = data.padding ?? 0.25;
      const padX = Math.ceil((width * padding) / gridSize) * gridSize;
      const padY = Math.ceil((height * padding) / gridSize) * gridSize;
      const level = {
        id: "lvl_1",
        name: "Ground",
        background: { src: data.background?.src ?? null },
        update: async (u) => {
          if (u["background.src"] !== undefined) level.background.src = u["background.src"];
        }
      };
      const doc = {
        id,
        uuid: `Scene.${id}`,
        name: data.name,
        active: false,
        navigation: Boolean(data.navigation),
        width,
        height,
        padding,
        grid: { size: gridSize, type: 1, distance: 5, units: "ft", ...(data.grid ?? {}) },
        dimensions: {
          sceneX: padX,
          sceneY: padY,
          sceneWidth: width,
          sceneHeight: height,
          size: gridSize
        },
        initial: data.initial ?? null,
        initialLevel: "lvl_1",
        levels: {
          size: 1,
          contents: [level],
          get: (lid) => (lid === "lvl_1" ? level : null)
        },
        fog: data.fog ?? { mode: 1 },
        environment: data.environment ?? {},
        weather: data.weather ?? "",
        flags: structuredClone(data.flags ?? {}),
        tokens: { size: 0, map: () => [] },
        notes: { size: 0, map: () => [] },
        walls: { size: 0, map: () => [] },
        lights: { size: 0, map: () => [] },
        sounds: { size: 0, contents: [], map: () => [] },
        update: async (u) => {
          for (const [k, v] of Object.entries(u)) {
            if (k.startsWith("flags.")) {
              const parts = k.split(".");
              let cur = doc;
              for (let i = 0; i < parts.length - 1; i++) {
                cur[parts[i]] = cur[parts[i]] ?? {};
                cur = cur[parts[i]];
              }
              cur[parts[parts.length - 1]] = v;
            } else {
              doc[k] = v;
            }
          }
        },
        activate: async () => {
          doc.active = true;
        }
      };
      sceneStore.set(id, doc);
      globalThis.game.scenes.contents = Array.from(sceneStore.values());
      return doc;
    }
  };

  return {
    emittedSockets,
    playedAudio,
    shownJournals,
    createdMessages,
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        globalThis[k] = v;
      }
    }
  };
}

test("1. markdownToFoundryHtml renders :::secret, diegetic callouts, and normalized dnd5e enrichers", () => {
  assert.equal(normalizeDnd5eSkill("tech"), "tec");
  assert.equal(normalizeDnd5eSkill("Data"), "dat");
  assert.equal(normalizeDnd5eSkill("Piloting"), "pil");
  assert.equal(normalizeDnd5eSkill("inv"), "inv");
  assert.equal(normalizeDnd5eSkill("nonexistent"), null);

  const md = [
    "Scan result: [[/check skill=tech dc=14]] or [[/check skill=data dc=15]] for [[/award 250cr]].",
    "",
    ":::readaloud",
    "Frost creeps across the *cracked* viewport.",
    ":::",
    "",
    ":::datapad Flight Log #44",
    "Destination: **LAK-13** — hazard [[/save ability=dex dc=13]] taking [[/damage 2d6 fire]].",
    ":::",
    "",
    ":::secret Active Scan (DC 14)",
    "Hidden relay frequency detected.",
    ":::"
  ].join("\n");

  const html = markdownToFoundryHtml(md);
  assert.match(html, /\[\[\/check skill=tec dc=14\]\]/);
  assert.match(html, /\[\[\/check skill=dat dc=15\]\]/);
  assert.match(html, /\[\[\/award 250cr\]\]/);
  assert.match(html, /\[\[\/save ability=dex dc=13\]\]/);
  assert.match(html, /\[\[\/damage 2d6 fire\]\]/);
  assert.match(html, /class="mayo-callout mayo-callout-readaloud"/);
  assert.match(html, /class="mayo-callout mayo-callout-datapad"/);
  assert.match(html, /Flight Log #44/);
  assert.match(html, /<section class="secret" id="secret-[0-9a-f]{8}">/);
  assert.match(html, /<strong>Active Scan \(DC 14\)<\/strong>/);

  // Deterministic secret ID across repeated renders
  assert.equal(markdownToFoundryHtml(md), html);

  const cleanLint = lintFoundryMarkdown(md);
  assert.deepEqual(cleanLint.errors, []);
  assert.deepEqual(cleanLint.warnings, []);

  // Unclosed fence & bad skill code linting
  const badLint = lintFoundryMarkdown(":::secret Unclosed\nHidden\n[[/check skill=astrology dc=12]]\n`[[/check skill=ignored]]`");
  assert.equal(badLint.errors.length, 1);
  assert.match(badLint.errors[0], /unclosed ":::secret"/);
  assert.equal(badLint.warnings.length, 1);
  assert.match(badLint.warnings[0], /astrology/);
});

test("2. Foundry journal handlers support per-page ownership, video/pdf pages, and targeted journals.show", async () => {
  const env = makeMockFoundryGlobals();
  try {
    const created = await journalHandlers["journals.create"]({
      name: "Crew Intel Log",
      ownership: { default: 2 },
      pages: [
        { name: "Public Brief", type: "text", contentHtml: "<p>Visible</p>", gmOnly: false },
        { name: "Encrypted Chip", type: "text", contentHtml: "<p>Secret</p>", gmOnly: true },
        { name: "Holo Clip", type: "video", src: "assets/clip.webm" },
        { name: "Bounty Dossier", type: "pdf", src: "assets/bounty.pdf" }
      ]
    });

    assert.equal(created.pages.length, 4);
    const full = await journalHandlers["journals.get"]({ journalId: created.id });
    assert.deepEqual(full.pages[0].ownership, { default: 2 });
    assert.deepEqual(full.pages[1].ownership, { default: 0 });
    assert.equal(full.pages[2].type, "video");
    assert.equal(full.pages[3].type, "pdf");

    // Unlock Encrypted Chip page via upsert_page
    const up = await journalHandlers["journals.upsert_page"]({
      journalId: created.id,
      pageName: "Encrypted Chip",
      gmOnly: false
    });
    assert.equal(up.action, "updated");
    assert.deepEqual(up.ownership, { default: 2 });

    // Targeted show by PC actor name
    const shown = await journalHandlers["journals.show"]({
      journalId: "Crew Intel Log",
      pageId: created.pages[1].id,
      users: ["Webster MD"]
    });
    assert.deepEqual(shown.users, ["u_webster"]);
    assert.equal(env.shownJournals.length, 1);
    assert.deepEqual(env.shownJournals[0].opts, { force: true, users: ["u_webster"] });
  } finally {
    env.restore();
  }
});

test("3. Broadcast engine & handler support targeted image, transmission, sfx, banner, and scene arrivalBanner", async () => {
  const env = makeMockFoundryGlobals();
  try {
    assert.deepEqual(resolveTargetUserIds(["Kairo Vaelen"], game.users), ["u_kairo"]);
    assert.deepEqual(resolveTargetUserIds(["gm"], game.users), ["u_gm"]);
    assert.deepEqual(resolveTargetUserIds(["players"], game.users), ["u_kairo", "u_webster"]);
    assert.equal(resolveTargetUserIds(["all"], game.users), null);

    const txHtml = buildTransmissionHtml({
      template: "datapad-log",
      title: "Brass Cloud Core Log",
      sender: "Webster MD",
      subtitle: "DECODED // 98.4%",
      bodyHtml: "<p>Coordinates unlocked.</p>"
    });
    assert.match(txHtml, /mayo-tx-datapad-log/);
    assert.match(txHtml, /DATAPAD ENTRY/);
    assert.match(txHtml, /Brass Cloud Core Log/);

    // Transmission targeted to Webster MD whispers to Webster + GM and plays paired SFX
    const txRes = await broadcastHandlers["broadcast.execute"]({
      operation: "transmission",
      template: "void-static",
      sender: "The Murmurs",
      bodyHtml: "<p>Static whispers.</p>",
      users: ["Webster MD"],
      sfx: "assets/sfx/static.ogg",
      sfxVolume: 0.3
    });
    assert.equal(txRes.ok, true);
    assert.equal(env.createdMessages.length, 1);
    assert.deepEqual(env.createdMessages[0].whisper.sort(), ["u_gm", "u_webster"]);
    assert.equal(env.emittedSockets.some((e) => e.msg.type === "broadcast.sfx"), true);

    // Image popout broadcast
    const imgRes = await broadcastHandlers["broadcast.execute"]({
      operation: "image",
      src: "assets/portraits/commander_vaelen.jpg",
      title: "Commander Vaelen",
      users: ["players"],
      includeSelf: false
    });
    assert.equal(imgRes.ok, true);
    assert.deepEqual(imgRes.targets, ["u_kairo", "u_webster"]);
    assert.equal(env.emittedSockets.some((e) => e.msg.type === "broadcast.image"), true);

    // Arrival banner normalization & emit
    assert.equal(normalizeArrivalBanner(false, "Foo"), null);
    const normBanner = normalizeArrivalBanner({ threat: "WARHORDE", subtitle: "Ironjaw" }, "Sector 2");
    assert.equal(normBanner.title, "Sector 2");
    assert.equal(normBanner.threat, "WARHORDE");

    const fired = broadcastApi.emitSceneArrivalBanner(
      { name: "Ironjaw Orbit", flags: { "foundry-mayo-mcp": { arrivalBanner: normBanner } } },
      { delayMs: 0 }
    );
    assert.equal(fired, true);
    assert.equal(env.emittedSockets.some((e) => e.msg.type === "broadcast.banner"), true);
    assert.equal(broadcastApi.emitSceneArrivalBanner({ name: "Plain", flags: {} }, { delayMs: 0 }), false);
    await flushSessionLogNow();
  } finally {
    env.restore();
  }
});

test("4. Scene handlers resolve normalized scene.initial with padding and persist arrivalBanner", async () => {
  const env = makeMockFoundryGlobals();
  try {
    const created = await sceneHandlers["scenes.create"]({
      name: "Outpost Pad",
      width: 2000,
      height: 1000,
      gridSize: 100,
      padding: 0.25,
      initial: { x: 0.25, y: 0.5, scale: 0.8 },
      arrivalBanner: { threat: "OUTPOST", subtitle: "Landing Pad 4", color: "#f59e0b" }
    });

    const got = await sceneHandlers["scenes.get"]({ sceneId: created.id });
    // padX = 500, padY = 300 -> x = 500 + 0.25*2000 = 1000, y = 300 + 0.5*1000 = 800
    assert.deepEqual(got.initial, { x: 1000, y: 800, scale: 0.8 });
    assert.equal(got.arrivalBanner.title, "Outpost Pad");
    assert.equal(got.arrivalBanner.threat, "OUTPOST");

    // Update clears arrivalBanner with false and moves initial camera
    await sceneHandlers["scenes.update"]({
      sceneId: created.id,
      updates: {
        initial: { x: 0.5, y: 0.5, scale: 1.0 },
        arrivalBanner: false
      }
    });
    const got2 = await sceneHandlers["scenes.get"]({ sceneId: created.id });
    assert.deepEqual(got2.initial, { x: 1500, y: 800, scale: 1.0 });
    assert.equal(got2.arrivalBanner, undefined);
  } finally {
    env.restore();
  }
});

test("5. Content Factory auto-derives scene.initial & arrivalBanner, lints fences/skills, and compiles per-page ownership", async () => {
  const tmpDir = makeTempDir("mayo-wave1-");
  try {
    const mapFile = path.join(tmpDir, "pad.png");
    // Minimal valid PNG header with 1000x1000 IHDR dimensions for getImageDimensions()
    const pngHeader = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(13, 8);
    pngHeader.write("IHDR", 12, "ascii");
    pngHeader.writeUInt32BE(1000, 16);
    pngHeader.writeUInt32BE(1000, 20);
    fs.writeFileSync(mapFile, pngHeader);

    const rawSpec = {
      schemaVersion: 1,
      kind: "star-system",
      name: "Vega Test",
      slug: "vega-test",
      starClass: "G-Type Yellow",
      scenes: [
        {
          key: "sys",
          name: "Vega Test — System",
          role: "system",
          tier: "SPACE-SYSTEM",
          localMapPath: mapFile,
          startArea: { x: 0.2, y: 0.5 }
        },
        {
          key: "pad",
          name: "Vega Prime — Pad",
          planet: "Vega Prime",
          role: "surface",
          tier: "M",
          localMapPath: mapFile,
          globalLight: true,
          startArea: { x: 0.15, y: 0.5 },
          notes: [
            {
              preset: "start",
              label: "Landing Pad",
              x: 0.15,
              y: 0.5,
              description: "Scan [[/check skill=tech dc=14]].\n:::secret Hidden Signal\nRelay active.\n:::"
            }
          ]
        }
      ],
      journals: [
        {
          key: "intel",
          name: "Vega — Intel",
          gmOnly: false,
          pages: [
            { name: "Public Scan", content: "Safe orbit.", gmOnly: false },
            { name: "GM Twist", content: ":::secret\nSecret twist.\n:::", gmOnly: true }
          ]
        }
      ],
      links: [
        {
          fromSceneKey: "sys",
          toSceneKey: "pad",
          fromZone: { type: "ellipse", x: 0.5, y: 0.5, radiusX: 0.05, radiusY: 0.05 },
          transitMode: "ship-to-crew"
        }
      ]
    };

    const norm = normalizeBlueprint(rawSpec, { repoRoot: tmpDir });
    // Space scene does not auto-derive initial; tactical scene does!
    assert.equal(norm.scenes[0].initial, undefined);
    assert.deepEqual(norm.scenes[1].initial, { x: 0.15, y: 0.5, scale: 0.75, coordMode: "normalized" });
    assert.equal(norm.scenes[0].arrivalBanner.threat, "STAR SYSTEM");
    assert.equal(norm.scenes[0].arrivalBanner.subtitle, "G-Type Yellow");
    assert.equal(norm.scenes[1].arrivalBanner.threat, "SURFACE LANDING");

    const val = validateBlueprint(rawSpec, { repoRoot: tmpDir, allowCustomAudio: true });
    assert.equal(val.ok, true, `Expected valid blueprint, got errors: ${val.errors.join("; ")}`);

    // Broken fence + invalid page type caught by validator
    const badSpec = structuredClone(rawSpec);
    badSpec.journals[0].pages.push({ name: "Broken", type: "spreadsheet", content: ":::secret\nNever closed" });
    const badVal = validateBlueprint(badSpec, { repoRoot: tmpDir, allowCustomAudio: true });
    assert.equal(badVal.ok, false);
    assert.equal(badVal.errors.some((e) => /invalid type "spreadsheet"/.test(e)), true);
    assert.equal(badVal.errors.some((e) => /unclosed ":::secret"/.test(e)), true);

    // Compile with mock client and verify initial, arrivalBanner, and per-page gmOnly forwarded
    const calls = [];
    let seq = 1;
    const mockClient = {
      uploadFile: async (localPath, targetDir) => ({ path: `${targetDir}/${path.basename(localPath)}`, dimensions: { width: 1000, height: 1000 } }),
      request: async (action, params) => {
        calls.push({ action, params });
        if (action === "folders.create") return { id: `f_${seq++}` };
        if (action === "scenes.create") return { id: `sc_${seq++}` };
        if (action === "journals.create") return { id: `j_${seq++}`, pages: (params.pages ?? []).map((_, i) => ({ id: `p_${i}` })) };
        if (action === "notes.place") return { journal: { id: `jn_${seq++}` }, notes: [] };
        if (action === "regions.link_scenes") return { linked: true };
        return { ok: true };
      }
    };

    const result = await compileBlueprint(rawSpec, mockClient, {
      repoRoot: tmpDir,
      dryRun: false,
      allowCustomAudio: true,
      skipSector: true
    });
    assert.equal(result.ok, true);

    const padCreate = calls.find((c) => c.action === "scenes.create" && c.params.name === "Vega Prime — Pad");
    assert.deepEqual(padCreate.params.initial, { x: 0.15, y: 0.5, scale: 0.75, coordMode: "normalized" });
    assert.equal(padCreate.params.arrivalBanner.title, "Vega Prime — Pad");

    const jCreate = calls.find((c) => c.action === "journals.create" && c.params.name === "Vega — Intel");
    assert.equal(jCreate.params.pages[0].gmOnly, false);
    assert.equal(jCreate.params.pages[1].gmOnly, true);
    assert.match(jCreate.params.pages[1].contentHtml, /<section class="secret" id="secret-/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
