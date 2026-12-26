/**
 * Canonical preset definitions (imported straight from foundry-module/scripts/formatters.mjs
 * so there is zero drift) plus runtime catalog parser for spatial audio & music Markdown tables.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WALL_TYPE_PRESETS,
  LIGHT_PRESETS as FOUNDRY_LIGHT_PRESETS,
  NOTE_PRESETS as FOUNDRY_NOTE_PRESETS
} from "../../../../foundry-module/scripts/formatters.mjs";

export const WALL_TYPES = Object.freeze(Object.keys(WALL_TYPE_PRESETS));
export const LIGHT_PRESETS = Object.freeze(Object.keys(FOUNDRY_LIGHT_PRESETS));
export const LIGHT_PRESET_SPECS = FOUNDRY_LIGHT_PRESETS;
export const NOTE_PRESETS = Object.freeze(Object.keys(FOUNDRY_NOTE_PRESETS));
export const NOTE_PRESET_SPECS = FOUNDRY_NOTE_PRESETS;
export const WEATHER_EFFECTS = Object.freeze([
  "",
  "leaves",
  "autumnLeaves",
  "rain",
  "rainStorm",
  "snow",
  "blizzard",
  "fog"
]);
export const TRANSIT_MODES = Object.freeze([
  "standard",
  "ship-to-ship",
  "ship-to-crew",
  "crew-to-ship"
]);

/**
 * Exact spatial AmbientSound preset catalog matching
 * `.agents/skills/create-star-system/references/spatial-audio-catalog.md`.
 */
export const SPATIAL_AUDIO_PRESETS = Object.freeze({
  "space-system": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Space%20Drones%20and%20Atmospheres/Space_Ambiences_03.ogg",
    radius: 150,
    volume: 0.15,
    walls: false,
    easing: true,
    repeat: true
  }),
  "space-orbit": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Space%20Drones%20and%20Atmospheres/Space_Ambiences_07.ogg",
    radius: 150,
    volume: 0.14,
    walls: false,
    easing: true,
    repeat: true
  }),
  "space-alien": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Space%20Drones%20and%20Atmospheres/Space_Ambiences_14.ogg",
    radius: 150,
    volume: 0.14,
    walls: false,
    easing: true,
    repeat: true
  }),
  "ship-hum": Object.freeze({
    path: "modules/gAudioBundle-4/src/Spaceship%20Interiors/Spaceship_Interiors_Low_10.ogg",
    radius: 60,
    volume: 0.16,
    walls: true,
    easing: true,
    repeat: true
  }),
  "ship-engine": Object.freeze({
    path: "modules/gAudioBundle-4/src/Spaceship%20Interiors/Spaceship_Interiors_Low_53.ogg",
    radius: 45,
    volume: 0.22,
    walls: true,
    easing: true,
    repeat: true
  }),
  "scifi-circuits": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Sci%20Fi/Ambience_Scifi_Circuits.ogg",
    radius: 22,
    volume: 0.20,
    walls: true,
    easing: true,
    repeat: true
  }),
  "scifi-machine": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Sci%20Fi/Ambience_Scifi_Machine_03.ogg",
    radius: 30,
    volume: 0.20,
    walls: true,
    easing: true,
    repeat: true
  }),
  "neon-hum": Object.freeze({
    path: "modules/gAudioBundle-2/src/Electricity%20Hums%20Light%20Machines/Electric_Hum_Buzz_01.ogg",
    radius: 20,
    volume: 0.16,
    walls: true,
    easing: true,
    repeat: true
  }),
  "desert-wind": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Bolivia%20Desert%20Vol1/Bolivia_Uyuni_Desert_Amb_Ext_14_St.ogg",
    radius: 140,
    volume: 0.14,
    walls: false,
    easing: true,
    repeat: true
  }),
  "desert-outpost": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Bolivia%20Desert%20Vol1/Bolivia_Uruchipaya_Community_Desert_Amb_Ext_02_Ambix.ogg",
    radius: 75,
    volume: 0.18,
    walls: false,
    easing: true,
    repeat: true
  }),
  "cantina-murmur": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Restaurant/Catering_Walla_Int_Exhibition_20_30_People_Bulgaria_Zoom_H6.ogg",
    radius: 45,
    volume: 0.22,
    walls: true,
    easing: true,
    repeat: true
  }),
  "quiet-bar": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Restaurant/Restaurant_Bar_Night_Fridges_Empty_Room_Tone_Neumann_Km184_Ortf.ogg",
    radius: 30,
    volume: 0.16,
    walls: true,
    easing: true,
    repeat: true
  }),
  "cantina-kitchen": Object.freeze({
    path: "modules/gAudioBundle-1/src/Ambiences%20Restaurant/Restaurant_Kitchen_Lunch_Working_Ambience_Zoom_H4.ogg",
    radius: 25,
    volume: 0.18,
    walls: true,
    easing: true,
    repeat: true
  }),
  "crowd-bazaar": Object.freeze({
    path: "modules/gAudioBundle-2/src/Crowd%20Ambiance/Hall_Ambiance_People_Far_St.ogg",
    radius: 50,
    volume: 0.18,
    walls: true,
    easing: true,
    repeat: true
  }),
  "rainforest-canopy": Object.freeze({
    path: "modules/gAudioBundle-2/src/Costa%20Rica%20Jungle%20And%20Rainforest/Rainforest_Costa_Rica_Waking_Up_Bird_Calls_Faint_Insect_Bed_1_Spaced_Ab_Cmc6.ogg",
    radius: 140,
    volume: 0.16,
    walls: false,
    easing: true,
    repeat: true
  }),
  "jungle-insects": Object.freeze({
    path: "modules/gAudioBundle-2/src/Costa%20Rica%20Jungle%20And%20Rainforest/Jungle_Costa_Rica_Morning_Insect_Bed_Distant_Bird_Calls_Spaced_Ab_Cmc6.ogg",
    radius: 90,
    volume: 0.15,
    walls: false,
    easing: true,
    repeat: true
  }),
  "gentle-stream": Object.freeze({
    path: "modules/gAudioBundle-3/src/Mountain%20Streams%20And%20Rivers%20Collection/Ms_And_R_029_Stream_Small.ogg",
    radius: 40,
    volume: 0.22,
    walls: false,
    easing: true,
    repeat: true
  }),
  "river-rapids": Object.freeze({
    path: "modules/gAudioBundle-3/src/Mountain%20Streams%20And%20Rivers%20Collection/Ms_And_R_058_River_Rapids.ogg",
    radius: 45,
    volume: 0.24,
    walls: false,
    easing: true,
    repeat: true
  }),
  "campfire": Object.freeze({
    path: "modules/gAudioBundle-1/src/Burning%20House%20Library/Burning_House_T4_Fire_Low_Intensity_With_Crackling_Mkh8060.ogg",
    radius: 28,
    volume: 0.24,
    walls: true,
    easing: true,
    repeat: true
  }),
  "smithy-forge": Object.freeze({
    path: "modules/gAudioBundle-3/src/Medieval%2C%20Smithy/Medieval_Smithy-24-Bellows-Fire_Oven_Accent.ogg",
    radius: 26,
    volume: 0.22,
    walls: true,
    easing: true,
    repeat: true
  }),
  "crystal-monolith": Object.freeze({
    path: "modules/gAudioBundle-2/src/Crystal%20Glasses%20Tones%20And%20Drones/Crystal_Glass_Huge_Tone_Rubbing_Musical_04.ogg",
    radius: 35,
    volume: 0.20,
    walls: true,
    easing: true,
    repeat: true
  }),
  "rain-thunder": Object.freeze({
    path: "modules/gAudioBundle-3/src/Rain%20And%20Thunder/Rath-Rain_And_Distant_Thunder_Loop_01.ogg",
    radius: 140,
    volume: 0.16,
    walls: false,
    easing: true,
    repeat: true
  })
});

export const SPATIAL_AUDIO_PRESET_IDS = Object.freeze(Object.keys(SPATIAL_AUDIO_PRESETS));

const MUSIC_BASE = "modules/tabletop-rpg-music/music/";

/**
 * Background music presets matching
 * `.agents/skills/create-star-system/references/music-playlist-catalog.md`.
 */
export const MUSIC_TRACK_PRESETS = Object.freeze({
  "wandering-stars": Object.freeze({ name: "Wandering Stars", path: `${MUSIC_BASE}WanderingStars.mp3`, volume: 0.14 }),
  "astral-sea": Object.freeze({ name: "Astral Sea", path: `${MUSIC_BASE}AstralSea.mp3`, volume: 0.14 }),
  "kingdom-of-stars": Object.freeze({ name: "Kingdom of Stars", path: `${MUSIC_BASE}KingdomofStars.mp3`, volume: 0.14 }),
  "voices-of-the-cosmos": Object.freeze({ name: "Voices of the Cosmos", path: `${MUSIC_BASE}VoicesoftheCosmos.mp3`, volume: 0.14 }),
  "orbit": Object.freeze({ name: "Orbit", path: `${MUSIC_BASE}Orbit.mp3`, volume: 0.14 }),
  "isolated-planet": Object.freeze({ name: "Isolated Planet", path: `${MUSIC_BASE}IsolatedPlanet.mp3`, volume: 0.14 }),
  "infinite-odyssey": Object.freeze({ name: "Infinite Odyssey", path: `${MUSIC_BASE}InfiniteOdyssey.mp3`, volume: 0.14 }),
  "galactic-slumber": Object.freeze({ name: "Galactic Slumber", path: `${MUSIC_BASE}GalacticSlumber.mp3`, volume: 0.14 }),
  "sacred-space": Object.freeze({ name: "Sacred Space Among Dreaming Spheres", path: `${MUSIC_BASE}SacredSpaceAmongDreamingSpheres.mp3`, volume: 0.14 }),
  "edge-of-the-void": Object.freeze({ name: "Edge of the Void", path: `${MUSIC_BASE}EdgeoftheVoid.mp3`, volume: 0.14 }),
  "astral-danger": Object.freeze({ name: "Astral Danger", path: `${MUSIC_BASE}AstralDanger.mp3`, volume: 0.15 }),
  "beyond-the-void": Object.freeze({ name: "Beyond the Void", path: `${MUSIC_BASE}BeyondtheVoid.mp3`, volume: 0.15 }),
  "dark-spaces": Object.freeze({ name: "Dark Spaces", path: `${MUSIC_BASE}DarkSpaces.mp3`, volume: 0.15 }),
  "shattered-void": Object.freeze({ name: "The Shattered Void", path: `${MUSIC_BASE}TheShatteredVoid.mp3`, volume: 0.15 }),
  "desert-planet": Object.freeze({ name: "Desert Planet", path: `${MUSIC_BASE}DesertPlanet.mp3`, volume: 0.15 }),
  "mystic-sands": Object.freeze({ name: "Mystic Sands", path: `${MUSIC_BASE}MysticSands.mp3`, volume: 0.15 }),
  "eternal-desert": Object.freeze({ name: "Eternal Desert", path: `${MUSIC_BASE}EternalDesert.mp3`, volume: 0.15 }),
  "frontier": Object.freeze({ name: "The Frontier", path: `${MUSIC_BASE}TheFrontier.mp3`, volume: 0.15 }),
  "neon-detective": Object.freeze({ name: "Neon Detective", path: `${MUSIC_BASE}NeonDetective.mp3`, volume: 0.15 }),
  "merchant-of-shadows": Object.freeze({ name: "Merchant of Shadows", path: `${MUSIC_BASE}MerchantofShadows.mp3`, volume: 0.15 }),
  "outlaw": Object.freeze({ name: "Outlaw", path: `${MUSIC_BASE}Outlaw.mp3`, volume: 0.15 }),
  "dingy-tavern": Object.freeze({ name: "Dingy Tavern", path: `${MUSIC_BASE}DingyTavern.mp3`, volume: 0.15 }),
  "spirits-of-the-jungle": Object.freeze({ name: "Spirits of the Jungle", path: `${MUSIC_BASE}SpiritsoftheJungle.mp3`, volume: 0.15 }),
  "treetop-sanctuary": Object.freeze({ name: "Treetop Sanctuary", path: `${MUSIC_BASE}TreetopSanctuary.mp3`, volume: 0.15 }),
  "song-of-the-elves": Object.freeze({ name: "Song of the Elves", path: `${MUSIC_BASE}SongoftheElves.mp3`, volume: 0.15 }),
  "alien-jungle": Object.freeze({ name: "Alien Jungle", path: `${MUSIC_BASE}AlienJungle.mp3`, volume: 0.15 }),
  "dockside": Object.freeze({ name: "Dockside", path: `${MUSIC_BASE}Dockside.mp3`, volume: 0.15 }),
  "city-intrigue": Object.freeze({ name: "City Intrigue", path: `${MUSIC_BASE}CityIntrigue.mp3`, volume: 0.15 }),
  "cyberpunk-war": Object.freeze({ name: "Cyberpunk War", path: `${MUSIC_BASE}CyberpunkWar.mp3`, volume: 0.15 }),
  "binary-waves": Object.freeze({ name: "Binary Waves", path: `${MUSIC_BASE}BinaryWaves.mp3`, volume: 0.15 }),
  "elven-ruins": Object.freeze({ name: "Elven Ruins", path: `${MUSIC_BASE}ElvenRuins.mp3`, volume: 0.14 }),
  "arcane-resonance": Object.freeze({ name: "Arcane Resonance", path: `${MUSIC_BASE}ArcaneResonance.mp3`, volume: 0.14 }),
  "forgotten-gods": Object.freeze({ name: "Forgotten Gods", path: `${MUSIC_BASE}ForgottenGods.mp3`, volume: 0.14 }),
  "above-the-ruins": Object.freeze({ name: "Above the Ruins", path: `${MUSIC_BASE}AbovetheRuins.mp3`, volume: 0.14 }),
  "cold-lands": Object.freeze({ name: "Cold Lands", path: `${MUSIC_BASE}ColdLands.mp3`, volume: 0.14 }),
  "shivering-expanse": Object.freeze({ name: "Shivering Expanse", path: `${MUSIC_BASE}ShiveringExpanse.mp3`, volume: 0.14 }),
  "winter-dreams": Object.freeze({ name: "Winter Dreams", path: `${MUSIC_BASE}WinterDreams.mp3`, volume: 0.14 }),
  "fire-and-ash": Object.freeze({ name: "Fire and Ash", path: `${MUSIC_BASE}FireandAsh.mp3`, volume: 0.15 }),
  "resonant-foundry": Object.freeze({ name: "The Resonant Foundry", path: `${MUSIC_BASE}TheResonantFoundry.mp3`, volume: 0.15 }),
  "battle-forge": Object.freeze({ name: "Battle Forge", path: `${MUSIC_BASE}BattleForge.mp3`, volume: 0.15 }),
  "spelljammer": Object.freeze({ name: "Spelljammer", path: `${MUSIC_BASE}Spelljammer.mp3`, volume: 0.18 }),
  "astral-dreadnought": Object.freeze({ name: "Astral Dreadnought", path: `${MUSIC_BASE}AstralDreadnought.mp3`, volume: 0.18 }),
  "galactic-valor": Object.freeze({ name: "Galactic Valor", path: `${MUSIC_BASE}GalacticValor.mp3`, volume: 0.18 }),
  "red-shift": Object.freeze({ name: "Red Shift", path: `${MUSIC_BASE}RedShift.mp3`, volume: 0.18 }),
  "datasphere-duel": Object.freeze({ name: "Datasphere Duel", path: `${MUSIC_BASE}DatasphereDuel.mp3`, volume: 0.18 }),
  "arcane-velocity": Object.freeze({ name: "Arcane Velocity", path: `${MUSIC_BASE}ArcaneVelocity.mp3`, volume: 0.18 }),
  "the-countdown": Object.freeze({ name: "The Countdown", path: `${MUSIC_BASE}TheCountdown.mp3`, volume: 0.18 }),
  "nemesis": Object.freeze({ name: "Nemesis", path: `${MUSIC_BASE}Nemesis.mp3`, volume: 0.18 })
});

export const MUSIC_TRACK_PRESET_IDS = Object.freeze(Object.keys(MUSIC_TRACK_PRESETS));

const MUSIC_LOOKUP = (() => {
  const map = new Map();
  for (const [id, spec] of Object.entries(MUSIC_TRACK_PRESETS)) {
    const file = spec.path.slice(MUSIC_BASE.length);
    const stem = file.replace(/\.mp3$/i, "");
    map.set(id.toLowerCase(), spec);
    map.set(spec.name.toLowerCase(), spec);
    map.set(file.toLowerCase(), spec);
    map.set(stem.toLowerCase(), spec);
    map.set(spec.path.toLowerCase(), spec);
  }
  return map;
})();

export function resolveSpatialAudioPreset(id) {
  if (typeof id !== "string") return null;
  const key = id.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SPATIAL_AUDIO_PRESETS, key)
    ? SPATIAL_AUDIO_PRESETS[key]
    : null;
}

export function resolveMusicPreset(idOrName) {
  if (typeof idOrName !== "string") return null;
  const key = idOrName.trim().toLowerCase();
  if (!key) return null;
  return MUSIC_LOOKUP.get(key) ?? null;
}

/**
 * Tier-based Foundry scene defaults matching `.agents/skills/dnd-battle-maps/scripts/prepare-map.ps1`.
 */
export const TIER_SCENE_DEFAULTS = Object.freeze({
  S: Object.freeze({
    longEdgePx: 2000,
    sceneScale: 1.0,
    gridType: 1,
    gridDistance: 5,
    gridUnits: "ft",
    tokenVision: true,
    fogExploration: true,
    globalLight: false
  }),
  M: Object.freeze({
    longEdgePx: 2048,
    sceneScale: 1.5625,
    gridType: 1,
    gridDistance: 5,
    gridUnits: "ft",
    tokenVision: true,
    fogExploration: true,
    globalLight: true
  }),
  L: Object.freeze({
    longEdgePx: 2560,
    sceneScale: 2.34375,
    gridType: 1,
    gridDistance: 5,
    gridUnits: "ft",
    tokenVision: true,
    fogExploration: true,
    globalLight: false
  }),
  XL: Object.freeze({
    longEdgePx: 3072,
    sceneScale: 4.5573,
    gridType: 1,
    gridDistance: 5,
    gridUnits: "ft",
    tokenVision: true,
    fogExploration: true,
    globalLight: true
  }),
  "SPACE-PLANET": Object.freeze({
    longEdgePx: 2560,
    sceneScale: 3.90625,
    gridType: 0,
    gridDistance: 500,
    gridUnits: "ft",
    tokenVision: false,
    fogExploration: false,
    globalLight: true
  }),
  "SPACE-SYSTEM": Object.freeze({
    longEdgePx: 3072,
    sceneScale: 3.90625,
    gridType: 0,
    gridDistance: 1,
    gridUnits: "AU",
    tokenVision: false,
    fogExploration: false,
    globalLight: true
  }),
  "SPACE-SECTOR": Object.freeze({
    longEdgePx: 3072,
    sceneScale: 1.0,
    gridType: 0,
    gridDistance: 10,
    gridUnits: "LY",
    tokenVision: false,
    fogExploration: false,
    globalLight: true
  })
});

/**
 * Walk upward from startDir until a directory containing both `mcp-server` and `.agents` is found.
 */
export function findRepoRoot(startDir = process.cwd()) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(cur, "mcp-server")) &&
      (fs.existsSync(path.join(cur, ".agents")) || fs.existsSync(path.join(cur, "foundry-module")))
    ) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
}

/**
 * Parses spatial-audio-catalog.md and music-playlist-catalog.md into validated path Sets.
 */
export function loadAudioCatalogs(repoRoot = findRepoRoot()) {
  const spatialPaths = new Set();
  const musicPaths = new Set();
  const warnings = [];

  const refsDir = path.join(repoRoot, ".agents", "skills", "create-star-system", "references");
  const spatialFile = path.join(refsDir, "spatial-audio-catalog.md");
  const musicFile = path.join(refsDir, "music-playlist-catalog.md");

  if (fs.existsSync(spatialFile)) {
    const content = fs.readFileSync(spatialFile, "utf8");
    const re = /`(modules\/gAudioBundle-[^`]+\.ogg)`/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      spatialPaths.add(m[1].trim());
    }
  } else {
    warnings.push(`Spatial audio catalog not found at ${spatialFile}; skipping catalog lookup.`);
  }

  if (fs.existsSync(musicFile)) {
    const content = fs.readFileSync(musicFile, "utf8");
    const fullPathRe = /`(modules\/tabletop-rpg-music\/music\/[^`]+\.mp3)`/g;
    let m;
    while ((m = fullPathRe.exec(content)) !== null) {
      musicPaths.add(m[1].trim());
    }
    const bareFileRe = /`([A-Za-z0-9_-]+\.mp3)`/g;
    while ((m = bareFileRe.exec(content)) !== null) {
      musicPaths.add(`modules/tabletop-rpg-music/music/${m[1].trim()}`);
    }
  } else {
    warnings.push(`Music playlist catalog not found at ${musicFile}; skipping catalog lookup.`);
  }

  return { spatialPaths, musicPaths, warnings };
}

/**
 * Reads campaign-notes/compendium-index.json (if present, stripping UTF-8 BOM) into lookup structures.
 */
export function loadCompendiumIndex(repoRoot = findRepoRoot()) {
  const indexPath = path.join(repoRoot, "campaign-notes", "compendium-index.json");
  const byUuid = new Map();
  const byName = new Map();
  const indexedPacks = new Set();
  if (!fs.existsSync(indexPath)) {
    return { exists: false, indexPath, byUuid, byName, indexedPacks, data: null };
  }
  try {
    const raw = fs.readFileSync(indexPath, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw);
    for (const [packId, entries] of Object.entries(data?.packs ?? {})) {
      if (!Array.isArray(entries)) continue;
      indexedPacks.add(packId);
      for (const e of entries) {
        if (!e?.uuid) continue;
        const enriched = { ...e, packId };
        byUuid.set(e.uuid, enriched);
        if (typeof e.name === "string" && e.name.trim()) {
          const nk = e.name.trim().toLowerCase();
          if (!byName.has(nk)) byName.set(nk, []);
          byName.get(nk).push(enriched);
        }
      }
    }
    return { exists: true, indexPath, byUuid, byName, indexedPacks, data };
  } catch {
    return { exists: false, indexPath, byUuid, byName, indexedPacks, data: null };
  }
}

const WORLD_PACK_PRIORITY = new Set([
  "world.darkmatter-generated",
  "world.darkmatter-generated-loot",
  "world.darkmatter-ship-interiors"
]);

/**
 * Resolves a compendium document by exact case-insensitive name with optional packHint / docType filters.
 * Prefers world.darkmatter-generated* packs over locked official packs when multiple packs share a name.
 */
export function resolveCompendiumByName(compIndex, name, { packHint = "", docType = "" } = {}) {
  if (!compIndex?.exists) {
    return { ok: false, noIndex: true };
  }
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return { ok: false, notFound: true };

  let matches = [...(compIndex.byName?.get(key) ?? [])];
  if (docType) {
    const needle = `.${docType}.`;
    matches = matches.filter((m) => String(m.uuid ?? "").includes(needle));
  }
  if (packHint) {
    const ph = String(packHint).trim().toLowerCase();
    matches = matches.filter((m) => String(m.packId ?? "").toLowerCase().includes(ph));
  }
  if (matches.length === 0) {
    return { ok: false, notFound: true };
  }
  if (matches.length === 1) {
    return { ok: true, entry: matches[0] };
  }

  const preferred = matches.filter((m) => WORLD_PACK_PRIORITY.has(m.packId));
  if (preferred.length === 1) {
    return { ok: true, entry: preferred[0] };
  }
  const pool = preferred.length > 0 ? preferred : matches;
  return { ok: false, ambiguous: pool };
}
