/**
 * Canonical preset definitions (imported straight from foundry-module/scripts/formatters.mjs
 * so there is zero drift) plus runtime catalog parser for spatial audio & music Markdown tables.
 */
import fs from "node:fs";
import path from "node:path";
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
  return path.resolve(startDir);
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
