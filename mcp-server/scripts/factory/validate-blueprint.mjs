#!/usr/bin/env node
/**
 * CLI: Pre-flight validator & convention linter for system-spec.json / ship-spec.json / fragments.
 *
 * Usage:
 *   node mcp-server/scripts/factory/validate-blueprint.mjs <specPath> [--fragment <scene|actor|loot|journal|rollTable>] [--skip-files] [--allow-custom-audio] [--strict] [--json]
 *   node mcp-server/scripts/factory/validate-blueprint.mjs --template <space-scene|tactical-scene|scene|actor|loot|journal|rollTable|root|list>
 */
import fs from "node:fs";
import path from "node:path";
import { findRepoRoot } from "./lib/catalogs.mjs";
import { readJsonFile } from "./lib/manifest.mjs";
import { validateBlueprint, validateFragment } from "./lib/schema.mjs";

const FRAGMENT_TEMPLATES = {
  "space-scene": {
    key: "example-orbit",
    name: "Example Planet — Orbit",
    planet: "Example Planet",
    role: "orbit",
    tier: "SPACE-PLANET",
    localMapPath: "campaign-notes/maps/systems/example/01_example_orbit.jpg",
    music: "orbit",
    startArea: { x: 0.12, y: 0.5 },
    tokens: [
      { actorKey: "freighter", name: "Docking Freighter", x: 0.28, y: 0.34, disposition: 0, role: "Neutral cargo hauler" }
    ],
    notes: [
      { preset: "start", label: "Orbital Approach Lane", x: 0.12, y: 0.5, description: "Standard warp-in vector." },
      { preset: "area", label: "Landing Zone", x: 0.38, y: 0.5, description: "Links to @REF[scene:example-surface]." }
    ],
    sounds: [{ preset: "space-orbit", x: 0.5, y: 0.5 }]
  },
  "tactical-scene": {
    key: "example-surface",
    name: "Example Planet — Outpost",
    planet: "Example Planet",
    role: "surface",
    tier: "M",
    localMapPath: "campaign-notes/maps/systems/example/02_example_outpost.jpg",
    globalLight: false,
    darkness: 0.45,
    autoFillLights: true,
    weather: "",
    music: "dark-spaces",
    startArea: { x: 0.15, y: 0.5 },
    save: {
      stakes: "PCs want the telemetry core intact; the warden wants to purge it and lock down the pad before backup arrives.",
      action: ["East console vents steam across central catwalk (DC 13 Tech)", "Cargo lift drops every 2 rounds if power holds"],
      visceral: ["Hissing frost over cracked viewport", "Flickering amber warning lamps on wet grates"],
      escalations: ["Round 2+: Reinforcements breach north bulkhead", "Warden triggers core purge countdown (3 rounds)"]
    },
    polylines: [
      {
        points: [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8], [0.2, 0.2]],
        openings: [{ type: "door", from: [0.2, 0.45], to: [0.2, 0.55] }]
      },
      { type: "terrain-cliff", points: [[0.05, 0.1], [0.18, 0.12]] }
    ],
    lights: [
      { preset: "beacon-amber", x: 0.15, y: 0.5, alpha: 0.16 },
      { preset: "ceiling", bright: 18, dim: 36, alpha: 0.14, points: [[0.4, 0.5], [0.6, 0.5]] }
    ],
    tokens: [
      { actorKey: "example-npc", name: "Site Warden", x: 0.65, y: 0.5, disposition: -1, role: "Encounter boss" }
    ],
    notes: [
      { preset: "start", label: "Shuttle Landing Pad", x: 0.15, y: 0.5, description: "Arrival point from @REF[scene:example-orbit]." },
      { preset: "encounter", label: "Warden Stand-Off (SAVE)", x: 0.65, y: 0.5, description: "**S:** Protect telemetry core vs. warden purge. **A:** Steam console, moving lift. **V:** Cracked viewport, amber strobe. **E:** Drop-in bulkhead breach or 3-round purge." },
      { preset: "loot", label: "Supply Lockbox (DC 14)", x: 0.72, y: 0.3, description: "Contains 250 cr and @REF[loot:example-item]." }
    ],
    sounds: [{ preset: "scifi-circuits", x: 0.5, y: 0.5 }]
  },
  actor: {
    key: "example-npc",
    name: "Captain Mara Vance",
    mode: "custom",
    type: "npc",
    folder: "Example Planet",
    disposition: 0,
    portraitLocalPath: "campaign-notes/portraits/systems/example/mara_vance.jpg",
    tokenLocalPath: "campaign-notes/tokens/systems/example/mara_vance_token.png",
    archive: { enabled: false },
    shorthand: {
      cr: 4,
      size: "med",
      creatureType: "humanoid",
      subtype: "human",
      alignment: "Neutral",
      ac: 15,
      hp: { value: 72, max: 72, formula: "11d8 + 22" },
      speed: 30,
      abilities: { str: 12, dex: 16, con: 14, int: 13, wis: 14, cha: 15 },
      saves: ["dex", "wis"],
      skills: { per: 1, ins: 1, tec: 1 },
      languages: ["common"],
      biography: "- **Role:** Outpost commander at @REF[scene:example-surface]."
    },
    actions: [
      { name: "Multiattack", kind: "action", description: "Makes two attacks with Blaster Pistol or Shock Baton." },
      { name: "Blaster Pistol", kind: "rwak", ability: "dex", toHit: 5, range: 60, longRange: 180, damage: { formula: "2d6 + 3", type: "radiant" }, description: "Plasma sidearm." },
      { name: "Shock Baton", kind: "mwak", ability: "dex", toHit: 5, reach: 5, damage: { formula: "1d8 + 3", type: "lightning" }, description: "Stun baton." },
      { name: "Suppressing Volley", kind: "save", activation: "bonus", saveAbility: "wis", saveDc: 13, onSave: "none", recharge: 5, description: "DC 13 WIS save or lose reactions until next turn." }
    ]
  },
  loot: {
    key: "example-item",
    name: "Example Plot Datachip",
    mode: "upsert",
    type: "loot",
    folderPath: "Loot/Plot Clues",
    folderColor: "#0e7490",
    img: "icons/commodities/tech/data-pad.webp",
    price: 0,
    weight: 0.2,
    rarity: "common",
    description: "Encrypted chip linking @REF[scene:example-surface] to a nearby wreck."
  },
  journal: {
    key: "example-guide",
    name: "Example Planet — GM Location Guide",
    role: "location",
    folder: "Example Planet",
    gmOnly: true,
    pages: [
      { name: "Overview & Encounters", content: "# Example Planet\n\nLinked scene: @REF[scene:example-surface]" }
    ]
  },
  rollTable: {
    key: "example-encounters",
    name: "Example System — Orbital Encounters",
    formula: "1d4",
    gmOnly: true,
    img: "icons/svg/d20-grey.svg",
    description: "Roll **1d4** while transiting between orbits.",
    results: [
      { name: "Drifting Beacon", range: [1, 1], description: "Faint distress ping." },
      { name: "Debris Squall", range: [2, 2], description: "DC 13 Piloting check." },
      { name: "Patrol Sweep", range: [3, 3], description: "Neutral scout scans cargo holds." },
      { name: "Ghost Signal", range: [4, 4], description: "Static echo from @REF[scene:example-surface]." }
    ]
  },
  root: {
    schemaVersion: 1,
    kind: "star-system",
    name: "Example System",
    slug: "example-system",
    preset: "Standard",
    partyLevel: 5,
    starClass: "K-Type Orange-Amber Dwarf",
    folderColors: { "Example System": "#0e7490", "Example Planet": "#0284c7" },
    sector: {
      sectorSlug: "example-sector",
      sectorName: "Example Sector",
      starId: "example-star",
      rerenderChart: true,
      updateSectorScene: true,
      sectorLink: { toSceneKey: "example-system", fromName: "Enter System → Example", toName: "Return → Sector Chart", fromRadius: 0.038, color: "#10b981" }
    },
    plotSpine: { summary: "Concise system premise.", bullets: ["Primary conflict."] },
    existingLoot: [{ key: "blaster-power-cell", name: "Blaster Power Cell" }],
    importActors: [{ key: "freighter", name: "Freighter", folder: "Example Planet" }],
    links: [
      { fromSceneKey: "example-orbit", toSceneKey: "example-surface", fromZone: { type: "ellipse", x: 0.38, y: 0.5, radiusX: 0.16, radiusY: 0.16 }, transitMode: "ship-to-crew", color: "#38bdf8" }
    ]
  }
};
FRAGMENT_TEMPLATES.scene = FRAGMENT_TEMPLATES["tactical-scene"];

const DIR_TO_FRAGMENT_KIND = {
  scenes: "scene",
  actors: "actor",
  loot: "loot",
  journals: "journal",
  rolltables: "rollTable"
};

function inferFragmentKind(filePath, explicitFragment) {
  if (explicitFragment) return explicitFragment;
  const parent = path.basename(path.dirname(filePath)).toLowerCase();
  return DIR_TO_FRAGMENT_KIND[parent] ?? null;
}

function collectFilesFromDir(dirPath) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Directory not found: "${absDir}"`);
  }
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.toLowerCase().endsWith(".json")) out.push(full);
    }
  };
  walk(absDir);
  return out.sort();
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    specPaths: [],
    dir: null,
    fragment: null,
    template: null,
    skipFiles: false,
    allowCustomAudio: false,
    strict: false,
    json: false
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--skip-files") opts.skipFiles = true;
    else if (a === "--allow-custom-audio") opts.allowCustomAudio = true;
    else if (a === "--strict") opts.strict = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--fragment") opts.fragment = args[++i];
    else if (a === "--template") opts.template = args[++i];
    else if (a === "--dir") opts.dir = args[++i];
    else if (!a.startsWith("-")) opts.specPaths.push(a);
  }
  return opts;
}

const opts = parseArgs(process.argv);
if (opts.template) {
  if (opts.template === "list") {
    console.log(Object.keys(FRAGMENT_TEMPLATES).join("\n"));
    process.exit(0);
  }
  const tpl = FRAGMENT_TEMPLATES[opts.template];
  if (!tpl) {
    console.error(`Unknown template "${opts.template}". Valid: ${Object.keys(FRAGMENT_TEMPLATES).join(", ")}, list`);
    process.exit(1);
  }
  console.log(JSON.stringify(tpl, null, 2));
  process.exit(0);
}

let targetPaths = [...opts.specPaths];
if (opts.dir) {
  targetPaths.push(...collectFilesFromDir(opts.dir));
}
targetPaths = [...new Set(targetPaths.map((p) => path.resolve(p)))];

if (targetPaths.length === 0) {
  console.error(
    "Usage: node mcp-server/scripts/factory/validate-blueprint.mjs <specPath...> [--dir <partsDir>] [--fragment <scene|actor|loot|journal|rollTable>] [--skip-files] [--allow-custom-audio] [--strict] [--json]\n   or: node mcp-server/scripts/factory/validate-blueprint.mjs --template <space-scene|tactical-scene|scene|actor|loot|journal|rollTable|root|list>"
  );
  process.exit(1);
}

// Single-file mode preserves exact legacy output format
if (targetPaths.length === 1 && !opts.dir) {
  const absSpec = targetPaths[0];
  if (!fs.existsSync(absSpec)) {
    console.error(`Blueprint spec not found: "${absSpec}"`);
    process.exit(1);
  }
  const raw = readJsonFile(absSpec);
  const repoRoot = findRepoRoot(path.dirname(absSpec));
  const res = opts.fragment
    ? validateFragment(raw, opts.fragment, {
        repoRoot,
        skipFiles: opts.skipFiles,
        allowCustomAudio: opts.allowCustomAudio,
        strict: opts.strict
      })
    : validateBlueprint(raw, {
        repoRoot,
        skipFiles: opts.skipFiles,
        allowCustomAudio: opts.allowCustomAudio,
        strict: opts.strict
      });

  if (opts.json) {
    console.log(JSON.stringify({ ok: res.ok, errors: res.errors, warnings: res.warnings, stats: res.stats }));
  } else {
    const s = res.stats;
    if (opts.fragment) {
      console.log(`Fragment (${s.kind}, count=${s.count}) — ${res.ok ? "VALID" : "INVALID"}`);
    } else {
      console.log(`Blueprint: ${s.slug} (${s.kind}) — ${res.ok ? "VALID" : "INVALID"}`);
      console.log(
        `Stats: scenes=${s.scenes}, actors=${s.actors}, loot=${s.loot}, journals=${s.journals}, rollTables=${s.rollTables}, links=${s.links}, walls=${s.walls}, lights=${s.lights}, tokens=${s.tokens}, notes=${s.notes}, sounds=${s.sounds}`
      );
    }
    if (res.errors.length > 0) {
      console.log(`\nErrors (${res.errors.length}):`);
      for (const e of res.errors) console.log(`  [ERROR] ${e}`);
    }
    if (res.warnings.length > 0) {
      console.log(`\nWarnings (${res.warnings.length}):`);
      for (const w of res.warnings) console.log(`  [WARN]  ${w}`);
    }
    if (!res.ok && opts.fragment) {
      console.log(`\nTip: run "node mcp-server/scripts/factory/validate-blueprint.mjs --template ${opts.fragment}" for the exact schema (do not read schema.mjs).`);
    }
  }
  process.exit(res.ok ? 0 : 1);
}

// Batch mode: validate all files in a single CLI call (eliminates N sequential worker turns)
const results = [];
let validCount = 0;
for (const absSpec of targetPaths) {
  const relLabel = path.basename(path.dirname(absSpec)) + "/" + path.basename(absSpec);
  if (!fs.existsSync(absSpec)) {
    results.push({ file: relLabel, ok: false, errors: [`File not found: "${absSpec}"`], warnings: [] });
    continue;
  }
  const repoRoot = findRepoRoot(path.dirname(absSpec));
  const kind = inferFragmentKind(absSpec, opts.fragment);
  try {
    const raw = readJsonFile(absSpec);
    const res = kind
      ? validateFragment(raw, kind, {
          repoRoot,
          skipFiles: opts.skipFiles,
          allowCustomAudio: opts.allowCustomAudio,
          strict: opts.strict
        })
      : validateBlueprint(raw, {
          repoRoot,
          skipFiles: opts.skipFiles,
          allowCustomAudio: opts.allowCustomAudio,
          strict: opts.strict
        });
    if (res.ok) validCount++;
    results.push({
      file: relLabel,
      kind: kind || res.stats?.kind || "blueprint",
      ok: res.ok,
      errors: res.errors,
      warnings: res.warnings
    });
  } catch (err) {
    results.push({ file: relLabel, kind: kind || "unknown", ok: false, errors: [err.message], warnings: [] });
  }
}

const allOk = validCount === results.length;
if (opts.json) {
  const failing = results.filter((r) => !r.ok || r.warnings.length > 0);
  console.log(JSON.stringify({ ok: allOk, valid: validCount, total: results.length, issues: failing }));
} else {
  console.log(`Batch Validation: ${validCount}/${results.length} VALID${allOk ? "" : " — ISSUES FOUND"}`);
  for (const r of results) {
    if (r.ok && r.warnings.length === 0) continue;
    console.log(`${r.ok ? "[WARN]" : "[FAIL]"} ${r.file} (${r.kind})`);
    for (const e of r.errors) console.log(`  [ERROR] ${e}`);
    for (const w of r.warnings) console.log(`  [WARN]  ${w}`);
  }
}
process.exit(allOk ? 0 : 1);
