/**
 * Declarative blueprint normalizer and pre-flight linter for:
 *   - system-spec.json (kind: "star-system")
 *   - ship-spec.json   (kind: "ship-interior")
 *
 * Enforces shared conventions (Option A <=4-level folder cap, normalized 0..1 coords,
 * no stacked tokens, zero-dark-pocket light check, preset/weather/audio catalog checks,
 * symbolic @REF / $ref integrity, link-graph reachability, local asset integrity, and
 * sector.json tie-in checks).
 */
import fs from "node:fs";
import path from "node:path";
import { getImageDimensions } from "../../../dist/image-utils.js";
import {
  findRepoRoot,
  LIGHT_PRESET_SPECS,
  LIGHT_PRESETS,
  loadAudioCatalogs,
  NOTE_PRESETS,
  TRANSIT_MODES,
  WALL_TYPES,
  WEATHER_EFFECTS
} from "./catalogs.mjs";
import {
  collectSpecRefRegistry,
  extractDollarRef,
  extractRefs,
  REF_KINDS
} from "./refs.mjs";
import { slugify, toPosixPath } from "./manifest.mjs";

const VALID_KINDS = new Set(["star-system", "ship-interior"]);
const VALID_ROLES = new Set(["system", "orbit", "surface", "interior", "ship-deck", "station"]);
const VALID_TIERS = new Set(["SPACE-SYSTEM", "SPACE-PLANET", "S", "M", "L", "XL"]);
const VALID_ACTOR_MODES = new Set(["import", "custom"]);
const VALID_LOOT_MODES = new Set(["existing", "upsert"]);
const VALID_FOLDER_TYPES = new Set(["Scene", "Actor", "JournalEntry", "Item", "RollTable", "Macro"]);
const KEBAB_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_FOLDER_DEPTH = 4;
const MIN_TOKEN_SPACING = 0.03;

function folderDepth(p) {
  return String(p ?? "")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean).length;
}

function isFiniteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function checkNormCoord(v, label, errors) {
  if (!isFiniteNum(v)) {
    errors.push(`${label}: expected finite number, got ${JSON.stringify(v)}.`);
    return;
  }
  if (v < 0 || v > 1) {
    errors.push(`${label}: normalized coordinate ${v} is out of range [0, 1].`);
  }
}

function checkZone(zone, label, errors) {
  if (!zone || typeof zone !== "object") {
    errors.push(`${label}: zone object is required.`);
    return;
  }
  const mode = zone.coordMode ?? "normalized";
  if (mode !== "normalized") return;

  const type = zone.type ?? "rectangle";
  if (type === "polygon") {
    if (!Array.isArray(zone.points) || zone.points.length < 3) {
      errors.push(`${label}: polygon zone requires at least 3 points.`);
      return;
    }
    zone.points.forEach((pt, idx) => {
      checkNormCoord(pt?.x, `${label}.points[${idx}].x`, errors);
      checkNormCoord(pt?.y, `${label}.points[${idx}].y`, errors);
    });
    return;
  }
  checkNormCoord(zone.x, `${label}.x`, errors);
  checkNormCoord(zone.y, `${label}.y`, errors);
  if (type === "ellipse") {
    if (zone.radiusX !== undefined) checkNormCoord(zone.radiusX, `${label}.radiusX`, errors);
    if (zone.radiusY !== undefined) checkNormCoord(zone.radiusY, `${label}.radiusY`, errors);
  } else {
    if (zone.width !== undefined) checkNormCoord(zone.width, `${label}.width`, errors);
    if (zone.height !== undefined) checkNormCoord(zone.height, `${label}.height`, errors);
  }
}

function countWallSegments(scene) {
  let total = Array.isArray(scene.walls) ? scene.walls.length : 0;
  for (const pl of scene.polylines ?? []) {
    const pts = pl?.points?.length ?? 0;
    if (pts >= 2) {
      total += pts - 1;
      if (pl.closed && pts >= 3) total += 1;
    }
  }
  return total;
}

/**
 * Returns a normalized copy of rawSpec with deterministic defaults applied.
 * Does not mutate rawSpec.
 */
export function normalizeBlueprint(rawSpec) {
  const raw = rawSpec && typeof rawSpec === "object" ? rawSpec : {};
  const kind = raw.kind || "star-system";
  const name = raw.name || "";
  const slug = raw.slug || (name ? slugify(name) : "");
  const batch = raw.batch || (kind === "ship-interior" ? `ship-${slug}` : `system-${slug}`);
  const source = raw.source || (kind === "ship-interior" ? "ship-interior" : "create-star-system");

  const ship = raw.ship
    ? {
        ...raw.ship,
        manufacturer: raw.ship.manufacturer || "Miscellaneous",
        manufacturerSlug: raw.ship.manufacturerSlug || slugify(raw.ship.manufacturer || "miscellaneous"),
        state: raw.ship.state || "active",
        ensureCompendium: raw.ship.ensureCompendium !== false
      }
    : null;

  const sector = raw.sector ? { ...raw.sector } : null;

  const rootFolder =
    raw.rootFolder ||
    (kind === "ship-interior"
      ? `Ship Interiors/${ship?.manufacturer || "Miscellaneous"}/${name}`
      : `Generated Systems/${sector?.sectorName || "Uncharted Frontier"}/${name}`);

  const baseUploadSubdir =
    kind === "ship-interior"
      ? `ship-interiors/${ship?.manufacturerSlug || "miscellaneous"}/${slug}`
      : `systems/${slug}`;

  const defaultMapUploadDir = `assets/foundry-mayo-mcp/maps/${baseUploadSubdir}`;
  const defaultPortraitUploadDir = `assets/foundry-mayo-mcp/portraits/${baseUploadSubdir}`;
  const defaultTokenUploadDir = `assets/foundry-mayo-mcp/tokens/${baseUploadSubdir}`;

  const scenes = (Array.isArray(raw.scenes) ? raw.scenes : []).map((s, idx) => ({
    ...s,
    planet: s.planet ?? "",
    folderPath: s.folderPath || rootFolder,
    uploadDir: toPosixPath(s.uploadDir || defaultMapUploadDir),
    reviewFilename: s.reviewFilename || `${String(idx).padStart(2, "0")}_${s.key || `scene-${idx}`}.md`,
    gridSize: s.gridSize ?? 100,
    padding: s.padding ?? 0.25,
    navigation: s.navigation ?? false,
    weather: s.weather ?? "",
    notesDefaultGlobal: s.notesDefaultGlobal ?? false,
    notesJournalName: s.notesJournalName || `${s.name} — Map Notes`,
    notesJournalFolderPath: s.notesJournalFolderPath || s.folderPath || rootFolder,
    polylines: Array.isArray(s.polylines) ? s.polylines : [],
    walls: Array.isArray(s.walls) ? s.walls : [],
    lights: Array.isArray(s.lights) ? s.lights : [],
    tokens: Array.isArray(s.tokens) ? s.tokens : [],
    notes: Array.isArray(s.notes) ? s.notes : [],
    sounds: Array.isArray(s.sounds) ? s.sounds : [],
    updates: s.updates && typeof s.updates === "object" ? s.updates : {}
  }));

  const actors = (Array.isArray(raw.actors) ? raw.actors : []).map((a) => ({
    ...a,
    type: a.type || "npc",
    folderPath: a.folderPath || rootFolder,
    reuseExistingInWorld: a.reuseExistingInWorld !== false,
    uploadPortraitDir: toPosixPath(a.uploadPortraitDir || defaultPortraitUploadDir),
    uploadTokenDir: toPosixPath(a.uploadTokenDir || defaultTokenUploadDir),
    compendiumItemUuids: Array.isArray(a.compendiumItemUuids) ? a.compendiumItemUuids : [],
    actions: Array.isArray(a.actions) ? a.actions : [],
    items: Array.isArray(a.items) ? a.items : []
  }));

  const loot = (Array.isArray(raw.loot) ? raw.loot : []).map((item) => ({
    ...item,
    packId: item.packId || "world.darkmatter-generated-loot",
    overwrite: item.overwrite !== false
  }));

  const journals = (Array.isArray(raw.journals) ? raw.journals : []).map((j) => ({
    ...j,
    folderPath: j.folderPath || rootFolder,
    gmOnly: j.gmOnly !== false,
    pages: Array.isArray(j.pages) ? j.pages : []
  }));

  const rollTables = (Array.isArray(raw.rollTables) ? raw.rollTables : []).map((rt) => ({
    ...rt,
    folderPath: rt.folderPath || rootFolder,
    gmOnly: rt.gmOnly !== false,
    results: Array.isArray(rt.results) ? rt.results : []
  }));

  const playlist = raw.playlist
    ? {
        ...raw.playlist,
        folderPath: raw.playlist.folderPath || rootFolder,
        fade: raw.playlist.fade ?? 1500,
        sounds: Array.isArray(raw.playlist.sounds) ? raw.playlist.sounds : []
      }
    : null;

  const links = (Array.isArray(raw.links) ? raw.links : []).map((l) => ({
    ...l,
    transitMode: l.transitMode || "standard",
    bidirectional: l.bidirectional !== false,
    choice: l.choice !== false,
    color: l.color || "#38bdf8",
    visibility: l.visibility ?? 1
  }));

  const folders = Array.isArray(raw.folders) ? raw.folders : [];

  return {
    ...raw,
    schemaVersion: raw.schemaVersion ?? 1,
    kind,
    name,
    slug,
    batch,
    source,
    preset: raw.preset ?? "Standard",
    partyLevel: raw.partyLevel ?? 3,
    starClass: raw.starClass ?? "",
    rootFolder,
    sector,
    ship,
    folders,
    loot,
    actors,
    scenes,
    links,
    journals,
    playlist,
    rollTables
  };
}

/**
 * Validates a blueprint and returns { ok, errors, warnings, stats, normalized }.
 */
export function validateBlueprint(rawSpec, options = {}) {
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : findRepoRoot();
  const skipFiles = Boolean(options.skipFiles);
  const allowCustomAudio = Boolean(options.allowCustomAudio);
  const strict = Boolean(options.strict);

  const errors = [];
  const warnings = [];
  const spec = normalizeBlueprint(rawSpec);

  // 1. Top-level checks
  if (spec.schemaVersion !== 1) {
    errors.push(`schemaVersion must be 1 (got ${JSON.stringify(spec.schemaVersion)}).`);
  }
  if (!VALID_KINDS.has(spec.kind)) {
    errors.push(`kind must be "star-system" or "ship-interior" (got ${JSON.stringify(spec.kind)}).`);
  }
  if (!spec.name || typeof spec.name !== "string" || !spec.name.trim()) {
    errors.push(`name is required and must be a non-empty string.`);
  }
  if (!spec.slug || !KEBAB_REGEX.test(spec.slug)) {
    errors.push(`slug "${spec.slug}" must be lowercase kebab-case (a-z, 0-9, hyphens).`);
  }
  if (spec.scenes.length === 0) {
    errors.push(`scenes must contain at least 1 scene.`);
  }
  if (!spec.plotSpine?.summary && !(spec.plotSpine?.bullets?.length > 0)) {
    warnings.push(`plotSpine is empty; Gate 2 README.md will omit the system/ship narrative spine.`);
  }

  // 2. Duplicate key detection per namespace
  const checkUniqueKeys = (arr, label) => {
    const seen = new Set();
    for (const [i, item] of arr.entries()) {
      if (!item?.key || typeof item.key !== "string") {
        errors.push(`${label}[${i}]: missing required string "key".`);
      } else if (seen.has(item.key)) {
        errors.push(`${label}: duplicate key "${item.key}".`);
      } else {
        seen.add(item.key);
      }
    }
    return seen;
  };

  const sceneKeys = checkUniqueKeys(spec.scenes, "scenes");
  const actorKeys = checkUniqueKeys(spec.actors, "actors");
  const lootKeys = checkUniqueKeys(spec.loot, "loot");
  checkUniqueKeys(spec.journals, "journals");
  checkUniqueKeys(spec.rollTables, "rollTables");

  const refRegistry = collectSpecRefRegistry(spec);

  // 3. Option A folder depth cap (<= 4 levels)
  const checkFolder = (folderPath, label) => {
    if (!folderPath) return;
    const depth = folderDepth(folderPath);
    if (depth > MAX_FOLDER_DEPTH) {
      errors.push(
        `${label}: folder path "${folderPath}" has depth ${depth}, exceeding Foundry's max depth of ${MAX_FOLDER_DEPTH}.`
      );
    }
  };

  checkFolder(spec.rootFolder, "rootFolder");
  for (const [i, f] of spec.folders.entries()) {
    checkFolder(f?.path, `folders[${i}].path`);
    for (const t of f?.types ?? []) {
      if (!VALID_FOLDER_TYPES.has(t)) {
        errors.push(`folders[${i}].types: unsupported folder type "${t}" (Playlist folders are auto-created by playlists.manage).`);
      }
    }
  }
  for (const s of spec.scenes) {
    checkFolder(s.folderPath, `scene "${s.key}".folderPath`);
    checkFolder(s.notesJournalFolderPath, `scene "${s.key}".notesJournalFolderPath`);
  }
  for (const a of spec.actors) {
    checkFolder(a.folderPath, `actor "${a.key}".folderPath`);
    if (a.archive?.folderPath) checkFolder(a.archive.folderPath, `actor "${a.key}".archive.folderPath`);
  }
  for (const item of spec.loot) {
    if (item.folderPath) checkFolder(item.folderPath, `loot "${item.key}".folderPath`);
  }
  for (const j of spec.journals) checkFolder(j.folderPath, `journal "${j.key}".folderPath`);
  for (const rt of spec.rollTables) checkFolder(rt.folderPath, `rollTable "${rt.key}".folderPath`);
  if (spec.playlist) checkFolder(spec.playlist.folderPath, `playlist.folderPath`);

  // Helper: validate inline @REF[...] tokens
  const checkInlineRefs = (text, label) => {
    for (const ref of extractRefs(text)) {
      if (!REF_KINDS.includes(ref.kind)) {
        errors.push(`${label}: unknown @REF kind "${ref.kind}" in "${ref.raw}". Valid: ${REF_KINDS.join(", ")}.`);
      } else if (!refRegistry[ref.kind].has(ref.key)) {
        errors.push(`${label}: dangling reference "${ref.raw}" (no ${ref.kind} with key "${ref.key}").`);
      }
    }
  };

  // Helper: validate "$kind.key" tokens
  const checkDollarRef = (val, label) => {
    const parsed = extractDollarRef(val);
    if (!parsed) return;
    if (!REF_KINDS.includes(parsed.kind)) {
      errors.push(`${label}: unknown $ref kind "${parsed.kind}" in "${val}".`);
    } else if (!refRegistry[parsed.kind].has(parsed.key)) {
      errors.push(`${label}: dangling $ref "${val}" (no ${parsed.kind} with key "${parsed.key}").`);
    }
  };

  // Helper: local file existence & image dimensions
  const imageDimsCache = new Map();
  const checkImageFile = (relPath, label) => {
    if (skipFiles || !relPath) return null;
    const abs = path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
    if (!fs.existsSync(abs)) {
      errors.push(`${label}: file not found "${toPosixPath(relPath)}".`);
      return null;
    }
    if (imageDimsCache.has(abs)) return imageDimsCache.get(abs);
    const buf = fs.readFileSync(abs);
    const dims = getImageDimensions(buf);
    if (!dims) {
      errors.push(`${label}: unreadable/unsupported image file "${toPosixPath(relPath)}".`);
      return null;
    }
    imageDimsCache.set(abs, dims);
    return dims;
  };

  // 4. Load audio catalogs
  const catalogs = loadAudioCatalogs(repoRoot);
  warnings.push(...catalogs.warnings);
  const playlistTrackNames = new Set(
    (spec.playlist?.sounds ?? []).map((s) => s?.name).filter(Boolean)
  );

  // 5. Ship exterior check
  if (spec.ship?.exteriorTokenPath) {
    checkImageFile(spec.ship.exteriorTokenPath, "ship.exteriorTokenPath");
  }

  // 6. Loot validation
  for (const item of spec.loot) {
    if (!item.name) errors.push(`loot "${item.key}": name is required.`);
    if (!VALID_LOOT_MODES.has(item.mode)) {
      errors.push(`loot "${item.key}": mode must be "existing" or "upsert" (got "${item.mode}").`);
    }
    if (item.mode === "existing" && !item.uuid) {
      errors.push(`loot "${item.key}": mode "existing" requires "uuid".`);
    }
    if (item.description) checkInlineRefs(item.description, `loot "${item.key}".description`);
  }

  // 7. Actors validation
  for (const actor of spec.actors) {
    if (!actor.name) errors.push(`actor "${actor.key}": name is required.`);
    if (!VALID_ACTOR_MODES.has(actor.mode)) {
      errors.push(`actor "${actor.key}": mode must be "import" or "custom" (got "${actor.mode}").`);
    }
    if (actor.mode === "import" && !actor.uuid) {
      errors.push(`actor "${actor.key}": mode "import" requires "uuid".`);
    }
    if (actor.mode === "custom") {
      if (actor.portraitLocalPath) {
        checkImageFile(actor.portraitLocalPath, `actor "${actor.key}".portraitLocalPath`);
      }
      if (actor.tokenLocalPath) {
        checkImageFile(actor.tokenLocalPath, `actor "${actor.key}".tokenLocalPath`);
      }
    }
    for (const [i, u] of actor.compendiumItemUuids.entries()) {
      checkDollarRef(u, `actor "${actor.key}".compendiumItemUuids[${i}]`);
    }
    if (actor.shorthand?.biography) {
      checkInlineRefs(actor.shorthand.biography, `actor "${actor.key}".shorthand.biography`);
    }
    for (const [i, act] of actor.actions.entries()) {
      if (act?.description) {
        checkInlineRefs(act.description, `actor "${actor.key}".actions[${i}].description`);
      }
    }
  }

  // 8. Playlist validation
  if (spec.playlist) {
    if (!spec.playlist.name) errors.push(`playlist.name is required.`);
    for (const [i, tr] of spec.playlist.sounds.entries()) {
      if (!tr?.path) {
        errors.push(`playlist.sounds[${i}]: path is required.`);
        continue;
      }
      if (!allowCustomAudio && !tr.customPath && catalogs.musicPaths.size > 0 && !catalogs.musicPaths.has(tr.path)) {
        errors.push(
          `playlist.sounds[${i}]: music path "${tr.path}" not found in music-playlist-catalog.md (set customPath: true to override).`
        );
      }
      if (isFiniteNum(tr.volume) && (tr.volume < 0.05 || tr.volume > 0.22)) {
        warnings.push(
          `playlist.sounds[${i}] ("${tr.name || tr.path}"): volume ${tr.volume} outside recommended range 0.12–0.18.`
        );
      }
    }
  }

  // 9. Scenes validation
  let totalWalls = 0;
  let totalLights = 0;
  let totalTokens = 0;
  let totalNotes = 0;
  let totalSounds = 0;

  for (const scene of spec.scenes) {
    const slabel = `scene "${scene.key}"`;
    if (!scene.name) errors.push(`${slabel}: name is required.`);
    if (scene.role && !VALID_ROLES.has(scene.role)) {
      errors.push(`${slabel}: invalid role "${scene.role}". Valid: ${[...VALID_ROLES].join(", ")}.`);
    }
    if (scene.tier && !VALID_TIERS.has(scene.tier)) {
      errors.push(`${slabel}: invalid tier "${scene.tier}". Valid: ${[...VALID_TIERS].join(", ")}.`);
    }
    if (!WEATHER_EFFECTS.includes(scene.weather ?? "")) {
      errors.push(`${slabel}: invalid weather "${scene.weather}". Valid: ${WEATHER_EFFECTS.map((w) => w || '""').join(", ")}.`);
    }

    const imgDims = scene.localMapPath ? checkImageFile(scene.localMapPath, `${slabel}.localMapPath`) : null;
    if (!scene.localMapPath) {
      errors.push(`${slabel}: localMapPath is required.`);
    }

    // Start area coords
    if (scene.startArea) {
      checkNormCoord(scene.startArea.x, `${slabel}.startArea.x`, errors);
      checkNormCoord(scene.startArea.y, `${slabel}.startArea.y`, errors);
    }

    // Polylines & walls
    for (const [i, pl] of scene.polylines.entries()) {
      const wType = pl.type ?? "wall";
      if (!WALL_TYPES.includes(wType)) {
        errors.push(`${slabel}.polylines[${i}]: invalid wall preset "${wType}". Valid: ${WALL_TYPES.join(", ")}.`);
      }
      if (!Array.isArray(pl.points) || pl.points.length < 2) {
        errors.push(`${slabel}.polylines[${i}]: requires at least 2 [x, y] points.`);
        continue;
      }
      if ((pl.coordMode ?? "normalized") === "normalized") {
        pl.points.forEach((pt, pi) => {
          checkNormCoord(pt?.[0], `${slabel}.polylines[${i}].points[${pi}][0]`, errors);
          checkNormCoord(pt?.[1], `${slabel}.polylines[${i}].points[${pi}][1]`, errors);
        });
      }
    }
    for (const [i, w] of scene.walls.entries()) {
      if ((w.coordMode ?? "normalized") === "normalized") {
        if (w.x1 !== undefined) checkNormCoord(w.x1, `${slabel}.walls[${i}].x1`, errors);
        if (w.y1 !== undefined) checkNormCoord(w.y1, `${slabel}.walls[${i}].y1`, errors);
        if (w.x2 !== undefined) checkNormCoord(w.x2, `${slabel}.walls[${i}].x2`, errors);
        if (w.y2 !== undefined) checkNormCoord(w.y2, `${slabel}.walls[${i}].y2`, errors);
      }
    }
    totalWalls += countWallSegments(scene);

    // Lights
    const normLights = [];
    const sceneW = scene.sceneDims?.width ?? imgDims?.width ?? 3200;
    const gridDist = scene.gridDistance || 5;
    const gridSize = scene.gridSize || 100;

    for (const [i, l] of scene.lights.entries()) {
      if (l.preset !== undefined && !LIGHT_PRESETS.includes(l.preset)) {
        errors.push(`${slabel}.lights[${i}]: invalid light preset "${l.preset}". Valid: ${LIGHT_PRESETS.join(", ")}.`);
      }
      const mode = l.coordMode ?? "normalized";
      if (mode === "normalized") {
        checkNormCoord(l.x, `${slabel}.lights[${i}].x`, errors);
        checkNormCoord(l.y, `${slabel}.lights[${i}].y`, errors);
      }
      const base = l.preset && LIGHT_PRESET_SPECS[l.preset] ? LIGHT_PRESET_SPECS[l.preset] : { dim: 30, bright: 15 };
      const dimFt = isFiniteNum(l.dim) ? l.dim : base.dim;
      const dimNorm = mode === "normalized" ? (dimFt / gridDist) * gridSize / sceneW : 0;
      if (mode === "normalized" && isFiniteNum(l.x) && isFiniteNum(l.y)) {
        normLights.push({ x: l.x, y: l.y, dimNorm });
      }
    }
    totalLights += scene.lights.length;

    // Tokens
    const normTokens = [];
    for (const [i, t] of scene.tokens.entries()) {
      if (t.actorKey) {
        if (!actorKeys.has(t.actorKey)) {
          errors.push(`${slabel}.tokens[${i}]: unknown actorKey "${t.actorKey}".`);
        }
      } else if (!t.actorId && !t.actorName) {
        errors.push(`${slabel}.tokens[${i}]: requires actorKey, actorId, or actorName.`);
      }
      const mode = t.coordMode ?? "normalized";
      if (mode === "normalized") {
        checkNormCoord(t.x, `${slabel}.tokens[${i}].x`, errors);
        checkNormCoord(t.y, `${slabel}.tokens[${i}].y`, errors);
        if (isFiniteNum(t.x) && isFiniteNum(t.y)) {
          normTokens.push({ idx: i, name: t.name || t.actorKey || t.actorName || `token[${i}]`, x: t.x, y: t.y, hidden: Boolean(t.hidden), allowOverlap: Boolean(t.allowOverlap) });
        }
      }
    }
    totalTokens += scene.tokens.length;

    // Pairwise stacked-token check (< 0.03)
    for (let i = 0; i < normTokens.length; i++) {
      for (let j = i + 1; j < normTokens.length; j++) {
        const a = normTokens[i];
        const b = normTokens[j];
        if (a.allowOverlap || b.allowOverlap) continue;
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist < MIN_TOKEN_SPACING) {
          errors.push(
            `${slabel}: stacked tokens "${a.name}" (${a.x}, ${a.y}) and "${b.name}" (${b.x}, ${b.y}) are only ${dist.toFixed(3)} apart (< ${MIN_TOKEN_SPACING}). Set allowOverlap: true if intentional.`
          );
        }
      }
    }

    // Notes
    let hasStartNote = false;
    const startNotes = [];
    for (const [i, n] of scene.notes.entries()) {
      if (n.preset !== undefined && !NOTE_PRESETS.includes(n.preset)) {
        errors.push(`${slabel}.notes[${i}]: invalid note preset "${n.preset}". Valid: ${NOTE_PRESETS.join(", ")}.`);
      }
      if (n.preset === "start") {
        hasStartNote = true;
        if ((n.coordMode ?? "normalized") === "normalized" && isFiniteNum(n.x) && isFiniteNum(n.y)) {
          startNotes.push({ x: n.x, y: n.y, label: n.label || "start" });
        }
      }
      if ((n.coordMode ?? "normalized") === "normalized") {
        checkNormCoord(n.x, `${slabel}.notes[${i}].x`, errors);
        checkNormCoord(n.y, `${slabel}.notes[${i}].y`, errors);
      }
      if (n.description) checkInlineRefs(n.description, `${slabel}.notes[${i}].description`);
    }
    totalNotes += scene.notes.length;

    if (!hasStartNote && ["surface", "interior", "ship-deck"].includes(scene.role)) {
      warnings.push(`${slabel}: no "start" preset GM note found on ${scene.role} map.`);
    }

    // Zero-dark-pocket light check when globalLight === false
    if (scene.globalLight === false) {
      if (scene.lights.length === 0) {
        errors.push(`${slabel}: globalLight is false but scene has 0 lights (zero-dark-pocket violation).`);
      } else {
        const isLit = (x, y) => normLights.some((l) => Math.hypot(x - l.x, y - l.y) <= l.dimNorm);
        const startTargets = [...startNotes];
        if (scene.startArea && isFiniteNum(scene.startArea.x) && isFiniteNum(scene.startArea.y) && startTargets.length === 0) {
          startTargets.push({ x: scene.startArea.x, y: scene.startArea.y, label: scene.startArea.label || "startArea" });
        }
        for (const st of startTargets) {
          if (!isLit(st.x, st.y)) {
            errors.push(
              `${slabel}: start point "${st.label}" (${st.x}, ${st.y}) is outside every light's dim radius while globalLight is false.`
            );
          }
        }
        for (const tok of normTokens) {
          if (!tok.hidden && !isLit(tok.x, tok.y)) {
            warnings.push(
              `${slabel}: visible token "${tok.name}" (${tok.x}, ${tok.y}) is outside every light's dim radius while globalLight is false.`
            );
          }
        }
      }
    }

    // Spatial AmbientSounds
    for (const [i, snd] of scene.sounds.entries()) {
      if (!snd?.path) {
        errors.push(`${slabel}.sounds[${i}]: path is required.`);
        continue;
      }
      if (!allowCustomAudio && !snd.customPath && catalogs.spatialPaths.size > 0 && !catalogs.spatialPaths.has(snd.path)) {
        errors.push(
          `${slabel}.sounds[${i}]: audio path "${snd.path}" not found in spatial-audio-catalog.md (set customPath: true to override).`
        );
      }
      if ((snd.coordMode ?? "normalized") === "normalized") {
        checkNormCoord(snd.x, `${slabel}.sounds[${i}].x`, errors);
        checkNormCoord(snd.y, `${slabel}.sounds[${i}].y`, errors);
      }
      if (isFiniteNum(snd.volume) && snd.volume > 0.32) {
        warnings.push(`${slabel}.sounds[${i}]: volume ${snd.volume} exceeds recommended max 0.32 for spatial audio.`);
      }
    }
    totalSounds += scene.sounds.length;

    // musicTrack check
    if (scene.musicTrack) {
      if (!spec.playlist) {
        errors.push(`${slabel}: musicTrack "${scene.musicTrack}" set, but spec.playlist is missing.`);
      } else if (!playlistTrackNames.has(scene.musicTrack)) {
        errors.push(`${slabel}: musicTrack "${scene.musicTrack}" does not match any sound name in playlist.sounds.`);
      }
    }
  }

  // 10. Journals & RollTables validation
  for (const j of spec.journals) {
    if (!j.name) errors.push(`journal "${j.key}": name is required.`);
    for (const [i, pg] of j.pages.entries()) {
      if (!pg?.name) errors.push(`journal "${j.key}".pages[${i}]: name is required.`);
      if (pg?.content) checkInlineRefs(pg.content, `journal "${j.key}".pages[${i}].content`);
    }
  }

  for (const rt of spec.rollTables) {
    if (!rt.name) errors.push(`rollTable "${rt.key}": name is required.`);
    if (rt.description) checkInlineRefs(rt.description, `rollTable "${rt.key}".description`);
    for (const [i, r] of rt.results.entries()) {
      if (r?.text) checkInlineRefs(r.text, `rollTable "${rt.key}".results[${i}].text`);
      if (r?.description) checkInlineRefs(r.description, `rollTable "${rt.key}".results[${i}].description`);
      if (r?.documentUuid) checkDollarRef(r.documentUuid, `rollTable "${rt.key}".results[${i}].documentUuid`);
    }
  }

  // 11. Traversal links & reachability check
  const adj = new Map([...sceneKeys].map((k) => [k, new Set()]));
  const externallyLinked = new Set();

  for (const [i, l] of spec.links.entries()) {
    const label = `links[${i}]`;
    if (!TRANSIT_MODES.includes(l.transitMode)) {
      errors.push(`${label}: invalid transitMode "${l.transitMode}". Valid: ${TRANSIT_MODES.join(", ")}.`);
    }
    const hasFromKey = Boolean(l.fromSceneKey);
    const hasFromId = Boolean(l.fromSceneId);
    const hasToKey = Boolean(l.toSceneKey);
    const hasToId = Boolean(l.toSceneId);

    if (!hasFromKey && !hasFromId) errors.push(`${label}: requires fromSceneKey or fromSceneId.`);
    if (!hasToKey && !hasToId) errors.push(`${label}: requires toSceneKey or toSceneId.`);
    if (hasFromKey && !sceneKeys.has(l.fromSceneKey)) errors.push(`${label}: unknown fromSceneKey "${l.fromSceneKey}".`);
    if (hasToKey && !sceneKeys.has(l.toSceneKey)) errors.push(`${label}: unknown toSceneKey "${l.toSceneKey}".`);

    checkZone(l.fromZone, `${label}.fromZone`, errors);
    checkZone(l.toZone, `${label}.toZone`, errors);

    if (hasFromKey && hasToKey && sceneKeys.has(l.fromSceneKey) && sceneKeys.has(l.toSceneKey)) {
      adj.get(l.fromSceneKey).add(l.toSceneKey);
      adj.get(l.toSceneKey).add(l.fromSceneKey);
    } else {
      if (hasFromKey && sceneKeys.has(l.fromSceneKey)) externallyLinked.add(l.fromSceneKey);
      if (hasToKey && sceneKeys.has(l.toSceneKey)) externallyLinked.add(l.toSceneKey);
    }
  }

  if (spec.scenes.length > 1) {
    const entryScene =
      spec.scenes.find((s) => s.role === "system") ??
      spec.scenes.find((s) => s.deckNumber === 1) ??
      spec.scenes[0];
    const visited = new Set([entryScene.key]);
    const queue = [entryScene.key];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    for (const s of spec.scenes) {
      if (!visited.has(s.key) && !s.standalone && !externallyLinked.has(s.key)) {
        errors.push(
          `scene "${s.key}" is unreachable from entry scene "${entryScene.key}" in links[] (add a link or set standalone: true).`
        );
      }
    }
  }

  // 12. Sector tie-in check
  if (spec.sector?.sectorSlug) {
    const sectorJsonPath = path.join(repoRoot, "campaign-notes", "sectors", spec.sector.sectorSlug, "sector.json");
    if (!fs.existsSync(sectorJsonPath)) {
      errors.push(`sector.sectorSlug "${spec.sector.sectorSlug}": sector.json not found at ${toPosixPath(sectorJsonPath)}.`);
    } else {
      try {
        const sectorData = JSON.parse(fs.readFileSync(sectorJsonPath, "utf8"));
        const starIds = new Set((sectorData.stars ?? []).map((st) => st.id));
        if (spec.sector.newStar) {
          const ns = spec.sector.newStar;
          if (!ns.id || !ns.name || !isFiniteNum(ns.x) || !isFiniteNum(ns.y)) {
            errors.push(`sector.newStar requires id, name, x, and y.`);
          } else {
            checkNormCoord(ns.x, "sector.newStar.x", errors);
            checkNormCoord(ns.y, "sector.newStar.y", errors);
          }
        } else if (spec.sector.starId) {
          if (!starIds.has(spec.sector.starId)) {
            errors.push(`sector.starId "${spec.sector.starId}" not found in ${spec.sector.sectorSlug}/sector.json.`);
          }
        } else {
          errors.push(`sector requires either starId or newStar.`);
        }
      } catch (err) {
        errors.push(`Failed to parse sector.json for "${spec.sector.sectorSlug}": ${err.message}`);
      }
    }
    if (spec.sector.sectorLink) {
      const sl = spec.sector.sectorLink;
      if (!sl.toSceneKey || !sceneKeys.has(sl.toSceneKey)) {
        errors.push(`sector.sectorLink.toSceneKey "${sl.toSceneKey}" does not match any scene key.`);
      }
      if (sl.toZone) checkZone(sl.toZone, "sector.sectorLink.toZone", errors);
    }
  }

  const ok = errors.length === 0 && (!strict || warnings.length === 0);

  return {
    ok,
    errors,
    warnings,
    stats: {
      kind: spec.kind,
      slug: spec.slug,
      scenes: spec.scenes.length,
      actors: spec.actors.length,
      loot: spec.loot.length,
      journals: spec.journals.length,
      rollTables: spec.rollTables.length,
      links: spec.links.length,
      walls: totalWalls,
      lights: totalLights,
      tokens: totalTokens,
      notes: totalNotes,
      sounds: totalSounds
    },
    normalized: spec
  };
}
